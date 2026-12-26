import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type Exec,
  type ExecutionScope,
  groupDrain,
} from "../execution/api.ts";
import { withoutCredentials } from "../notice/api.ts";
import { integrationGit, scratchName } from "../worktree/api.ts";
import { placeSecrets, type SecretResult } from "./secrets.ts";
import {
  type EnvelopeOptions,
  runEnvelope as envelope,
  resolveTrunk,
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
}

/** Whether a check is proven: green at the trunk, within its cap, the tree left clean. */
export function proven(proof: CheckProof): boolean {
  return proof.rc === 0 && !proof.timedOut && proof.clean;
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
 * cap, and whether it left the tree as it found it. The worktree is removed
 * on failure too.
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
    // What a script or a check printed goes to a model, a record and the
    // chat: an address in it loses its password here, where it is captured.
    const runEnvelope: typeof envelope = async (...args) => {
      const ran = await envelope(...args);
      return { ...ran, tail: withoutCredentials(ran.tail) };
    };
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
