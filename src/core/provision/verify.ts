import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type Exec,
  type ExecutionScope,
  groupDrain,
} from "../execution/api.ts";
import { integrationGit, scratchName } from "../worktree/api.ts";
import { placeSecrets, type SecretResult } from "./secrets.ts";
import {
  CHECK_PROBES,
  type EnvelopeOptions,
  resolveTrunk,
  runEnvelope,
  SETUP_TIMEOUT_MS,
  TAIL_BYTES,
} from "./setup.ts";

/** What one verification proved, produced by this code rather than reported by an agent. */
export interface Verification {
  /** The candidate's exit status; 124 when it hit the cap. */
  rc: number;
  /** The check's exit status; undefined when there was none or the candidate failed. */
  checkRc: number | undefined;
  /** Whether the tree was still clean afterwards: no untracked output, tracked bytes unchanged. */
  clean: boolean;
  /** Paths `git status` reported afterwards, when it was not clean. */
  dirty: string[];
  /** The candidate's wall clock; the check's time is deliberately not in it. */
  seconds: number;
  /** The last 4 KB of both runs' output. */
  tail: string;
  /** Whether the throwaway worktree is gone. */
  removed: boolean;
  worktree: string;
  secrets: SecretResult[];
  /** The rev the worktree was created at. */
  trunk: string;
  /** One proof per probe in `VerifyOptions.checks`; empty when the candidate failed. */
  checks: CheckProof[];
}

/** A repository check to prove in the provisioned throwaway worktree. */
export interface CheckProbe {
  id: string;
  /** A shell command, run as `bash -c <run>` with stdin closed. */
  run: string;
  /** Its wall-clock cap. */
  timeoutMs: number;
  /**
   * The repository paths it says it reads. Once it is proven it runs a
   * second time, on those and the `CHECK_PROBES` alone (`CheckProof.inputs`).
   */
  paths?: readonly string[];
}

/** What one check did in the provisioned throwaway worktree. */
export interface CheckProof {
  id: string;
  /** The exit status; 124 when it hit its cap. */
  rc: number;
  timedOut: boolean;
  seconds: number;
  /** Whether it left `git status` and the tracked bytes as it found them. */
  clean: boolean;
  /** Status lines it added, plus `(tracked bytes changed)` when it rewrote tracked content. */
  dirty: string[];
  /** The last 4 KB of its output. */
  tail: string;
  /**
   * Its second run, with every tracked file outside its inputs removed.
   * Absent when the probe named no paths or the check itself is not proven.
   */
  inputs?: { rc: number; timedOut: boolean; seconds: number; tail: string };
}

/** Whether a check is proven: green at the trunk, within its cap, the tree left clean. */
export function proven(proof: CheckProof): boolean {
  return proof.rc === 0 && !proof.timedOut && proof.clean;
}

/**
 * Whether a check's paths are proven: it is proven, and green within its cap
 * on its inputs alone too. False for a check that ran no second time.
 */
export function pathsProven(proof: CheckProof): boolean {
  return (
    proven(proof) &&
    proof.inputs !== undefined &&
    proof.inputs.rc === 0 &&
    !proof.inputs.timedOut
  );
}

export interface VerifyOptions {
  /** The repo's own build or typecheck command, run with bash after a successful candidate. */
  check?: string | null;
  /**
   * Checks proven one by one after a successful candidate (and its `check`),
   * each judged on its own: a check that dirties the tree is reset before
   * the next one runs, so it never blames its successors.
   */
  checks?: readonly CheckProbe[];
  /**
   * Awaited once the candidate succeeded, before `check` and `checks` run; what
   * it returns owns their processes, and `end` is called when the last of them
   * ended. No cap counts the wait.
   */
  turn?: () => Promise<{ scope: ExecutionScope; end(): Promise<void> }>;
  trunk?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Whether a verification is the evidence an install needs. */
export function verified(result: Verification): boolean {
  return (
    result.rc === 0 &&
    (result.checkRc === undefined || result.checkRc === 0) &&
    result.clean
  );
}

/**
 * Proves `candidate` the way a real arrival would run it: a detached
 * throwaway worktree `<root>/orca..doctor-<id>` at the trunk tip, secrets
 * placed, the candidate run with `ORCA_ARRIVAL=created` under the
 * envelope, then `check`, then an assertion that the tree is still clean
 * (`git status --porcelain --untracked-files=all` empty and tracked bytes
 * unchanged), so a script that rewrites a lockfile or leaves untracked
 * output fails here instead of breaking integration later. After a
 * successful candidate each of `checks` runs in the same provisioned tree,
 * stdin closed under its own cap, and is judged on its exit status, its
 * cap, and whether it left the tree as it found it. Once all are judged,
 * each proven check that names `paths` runs once more with every tracked
 * file outside its inputs removed (`setAside`), from a tree that is made
 * the commit again first. The worktree is removed on failure too.
 */
export async function verifySetup(
  exec: Exec,
  root: string,
  candidate: string,
  options: VerifyOptions = {},
): Promise<Verification> {
  const rev = await resolveTrunk(exec, root, options.trunk);
  if (rev === undefined)
    throw new Error("the repository has no commit to verify at");
  const worktree = path.join(
    root,
    scratchName(`doctor-${randomUUID().slice(0, 8)}`),
  );
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "orca-setup-"));
  const git = integrationGit(exec, root);
  const cap = options.timeoutMs ?? SETUP_TIMEOUT_MS;
  const environment = {
    ORCA_WORKTREE: worktree,
    ORCA_REPO_ROOT: root,
    ORCA_ARRIVAL: "created",
  };
  try {
    const commit = await git.resolve(rev);
    await git.createWorktree({ path: worktree, detach: true, commit });
    let result: Omit<Verification, "removed">;
    let turn:
      | Awaited<ReturnType<NonNullable<VerifyOptions["turn"]>>>
      | undefined;
    const onSpawn: EnvelopeOptions["onSpawn"] = ({ pid, kill, exited }) =>
      turn?.scope.registerChild({ kill, drain: groupDrain(pid, exited) });
    try {
      const secrets = await placeSecrets(exec, root, worktree);
      const bytes = await git.trackedDigest(worktree);
      // The candidate lives outside the worktree, so it is not untracked output.
      const script = path.join(scratch, "candidate");
      fs.writeFileSync(script, candidate);
      const run = await runEnvelope([script], {
        cwd: worktree,
        env: environment,
        timeoutMs: cap,
        signal: options.signal,
      });
      if (run.rc === 0 && (options.check || options.checks?.length))
        turn = await options.turn?.();
      let checkRc: number | undefined;
      let tail = run.tail;
      if (options.check && run.rc === 0) {
        const check = await runEnvelope(["-c", options.check], {
          cwd: worktree,
          env: environment,
          timeoutMs: cap,
          signal: options.signal,
          onSpawn,
        });
        checkRc = check.rc;
        tail = `${tail}${check.tail}`.slice(-TAIL_BYTES);
      }
      const porcelain = async () => {
        const status = await git.run(
          ["status", "--porcelain", "--untracked-files=all"],
          worktree,
        );
        return status === "" ? [] : status.split("\n");
      };
      /**
       * Makes the worktree the commit again, whatever a run left of it, and
       * says whether it is: `HEAD`, the index and the tracked bytes as they
       * were when it was created. By a detached checkout, never a reset: a
       * check may have left `HEAD` on a branch, which a reset would move.
       * Ignored files stay as they are.
       */
      const atCommit = async (): Promise<boolean> => {
        try {
          // Without the repository's hooks: a `post-checkout` may wait for
          // anything, and nothing caps this git.
          await git.run(
            [
              "-c",
              "core.hooksPath=/dev/null",
              "checkout",
              "-q",
              "--detach",
              "-f",
              commit,
            ],
            worktree,
          );
          await git.run(["clean", "-fdq"], worktree);
          return (
            (await git.run(["rev-parse", "HEAD"], worktree)) === commit &&
            (await git.trackedDigest(worktree)) === bytes
          );
        } catch {
          return false;
        }
      };
      const dirty = await porcelain();
      const unchanged = (await git.trackedDigest(worktree)) === bytes;
      const checks: CheckProof[] = [];
      if (run.rc === 0)
        for (const probe of options.checks ?? []) {
          const before = await porcelain();
          const digest = await git.trackedDigest(worktree);
          const ran = await runEnvelope(["-c", probe.run], {
            cwd: worktree,
            env: environment,
            timeoutMs: probe.timeoutMs,
            signal: options.signal,
            onSpawn,
          });
          const added = (await porcelain()).filter(
            (line) => !before.includes(line),
          );
          const rewrote = (await git.trackedDigest(worktree)) !== digest;
          const clean = added.length === 0 && !rewrote;
          checks.push({
            id: probe.id,
            rc: ran.rc,
            timedOut: ran.timedOut,
            seconds: ran.seconds,
            clean,
            dirty: rewrote ? [...added, "(tracked bytes changed)"] : added,
            tail: ran.tail,
          });
          // Put back what it touched, ignored outputs aside, for the next one.
          if (!clean) {
            await git.run(["reset", "--hard", "-q"], worktree);
            await git.run(["clean", "-fdq"], worktree);
          }
        }
      // The second runs come after every ordinary proof, so that what one
      // does to the dependencies, the outputs or the secrets reaches none.
      if (run.rc === 0)
        for (const [index, probe] of (options.checks ?? []).entries()) {
          const proof = checks[index];
          if (!probe.paths?.length || !proven(proof)) continue;
          // No proof from a tree that is not the commit, or that keeps a
          // tracked file outside the inputs. An abort that made either fail
          // is an abort, not a missing proof.
          const ready =
            (await atCommit()) && (await setAside(exec, worktree, probe.paths));
          options.signal?.throwIfAborted();
          if (!ready) continue;
          const again = await runEnvelope(["-c", probe.run], {
            cwd: worktree,
            env: environment,
            timeoutMs: probe.timeoutMs,
            signal: options.signal,
            onSpawn,
          });
          proof.inputs = {
            rc: again.rc,
            timedOut: again.timedOut,
            seconds: again.seconds,
            tail: again.tail,
          };
        }
      result = {
        rc: run.rc,
        checkRc,
        clean: dirty.length === 0 && unchanged,
        dirty: unchanged ? dirty : [...dirty, "(tracked bytes changed)"],
        seconds: run.seconds,
        tail,
        worktree,
        secrets,
        trunk: rev,
        checks,
      };
    } finally {
      try {
        await turn?.end();
      } finally {
        await removeThrowaway(git, worktree);
      }
    }
    return { ...result, removed: !fs.existsSync(worktree) };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Removes from `worktree`, which is at its commit, every tracked file outside
 * the inputs of a check that reads `paths`: those and the `CHECK_PROBES`,
 * files or directories with all they hold. What git does not track stays:
 * installed dependencies, build outputs, the secrets' symlinks.
 *
 * A check that is green in such a tree does not read the removed files to
 * pass. That is evidence for its paths, not proof: a file that the check only
 * lists or counts, or one whose absence makes a test skip itself, is missed
 * without a failure, and so is one that an ignored output of an earlier run
 * (a cache) stands in for.
 *
 * False when the proof cannot be had, with nothing said to be proven: git's
 * list of the tracked files is empty, cut off or not as expected, it holds
 * none of a declared path, or a file outside the inputs cannot be removed (a
 * submodule, one under a link that leads out of the worktree). A kept file
 * outside the inputs must never end in a proven result.
 */
async function setAside(
  exec: Exec,
  worktree: string,
  paths: readonly string[],
): Promise<boolean> {
  // Asked directly: the flags of a listing that was cut off are needed, and
  // every byte of it.
  const listing = await exec.exec("git", ["ls-files", "--stage", "-z"], {
    cwd: worktree,
  });
  if (
    listing.code !== 0 ||
    listing.killed ||
    listing.truncated ||
    !listing.stdout.endsWith("\0")
  )
    return false;
  const tracked: string[] = [];
  let removable = true;
  for (const entry of listing.stdout.slice(0, -1).split("\0")) {
    const match = /^(\d{6}) [0-9a-f]{40,64} 0\t([\s\S]+)$/.exec(entry);
    // A name that is no UTF-8 reads as another's: U+FFFD stands for any byte.
    if (match === null || match[2].includes("\uFFFD")) return false;
    tracked.push(match[2]);
    if (match[1] === "160000") removable = false;
  }
  const under = (file: string, input: string) =>
    file === input || file.startsWith(`${input}/`);
  if (!paths.every((input) => tracked.some((file) => under(file, input))))
    return false;
  const outside = tracked.filter(
    (file) => ![...CHECK_PROBES, ...paths].some((input) => under(file, input)),
  );
  try {
    // Never through a link that leads out of the worktree: all are looked
    // at before the first file goes.
    const top = fs.realpathSync(worktree);
    const directories = new Set(
      outside.map((file) => path.dirname(path.join(worktree, file))),
    );
    for (const directory of directories)
      if (
        !`${fs.realpathSync(directory)}${path.sep}`.startsWith(top + path.sep)
      )
        removable = false;
    if (!removable) return false;
    for (const file of outside) {
      fs.rmSync(path.join(worktree, file));
      // A directory left empty would still be there for the check to find.
      for (
        let parent = path.dirname(path.join(worktree, file));
        parent !== worktree;
        parent = path.dirname(parent)
      ) {
        try {
          fs.rmdirSync(parent);
        } catch {
          break;
        }
      }
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * `git worktree remove`, forced past the lock an interrupted `worktree add`
 * leaves, then by hand and a prune when that did not converge.
 */
async function removeThrowaway(
  git: ReturnType<typeof integrationGit>,
  worktree: string,
): Promise<void> {
  await git.removeWorktree(worktree, { force: "locked" }).catch(() => {});
  if (fs.existsSync(worktree)) {
    fs.rmSync(worktree, { recursive: true, force: true });
    await git.pruneWorktrees().catch(() => {});
  }
}
