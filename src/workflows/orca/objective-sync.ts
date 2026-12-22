import * as fs from "node:fs";
import * as path from "node:path";
import {
  acquireOwnership,
  type CheckEvidence,
  type Exec,
  ExecutionScope,
  executeCheck,
  type Ownership,
  OwnershipUnavailable,
  scopedExec,
} from "../../core/execution/api.ts";
import { errorMessage, type NoticeLevel } from "../../core/notice/api.ts";
import {
  provisionWarning,
  provisionWorktree,
} from "../../core/provision/api.ts";
import { DURABLE_ARGS, integrationGit } from "../../core/worktree/api.ts";
import { endTurn, takeCheckSlot } from "./check-slot.ts";
import { readChecks, toCommand } from "./checks.ts";
import type { Command } from "./contracts.ts";
import { few } from "./documents.ts";
import {
  type Objective,
  redLine,
  type SyncRed,
  syncLine,
} from "./objective.ts";
import { executorRefusal } from "./objective-owner.ts";
import { type SnapshotAgent, withSnapshot } from "./objective-research.ts";
import { sweepSpikes } from "./objective-spike.ts";
import {
  executorLock,
  journal,
  loadRecords,
  markSync,
  objectiveDir,
  readableRecords,
  recordSync,
} from "./objective-store.ts";
import { lockPresent, type Repository, writeJson } from "./store.ts";

/**
 * `/obj sync`: merges the objective's base, as its ref is in this repository
 * now, into the objective's branch, between phases, and runs the phase checks
 * on the result. A merge commit, so that every phase commit stays what it was:
 * nothing is rebased, fetched or pushed, and the base is only read.
 *
 * It holds the executor lock, as a build does. The merge is announced in the
 * journal before it is made and recorded after, so whatever comes next knows
 * of one that was cut short: a build refuses, and the next sync settles it.
 */

/** What came of a sync, for the user. */
export interface Synced {
  said: string;
  level: NoticeLevel;
}
export interface SyncRun extends SnapshotAgent {
  /** What it does now, as it goes. */
  tell?(said: string): void;
}

const sha7 = (commit: string) => commit.slice(0, 7);
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** The syncs of one session, by objective: one each, that can be stopped. */
export class SyncRunner {
  private readonly running = new Map<string, ExecutionScope>();

  /** Ends the sync of objective `key`, or without one every sync that runs here, at its next step. */
  stop(key?: string): boolean {
    const ends = [...this.running].filter(
      ([running]) => key === undefined || running === key,
    );
    for (const [, scope] of ends) scope.cancel();
    return ends.length > 0;
  }

  /** Syncs objective `key`. The caller owns it. Throws why it is refused. */
  async run(run: SyncRun, key: string): Promise<Synced> {
    const { repo } = run;
    const { objective } = readableRecords(repo, key);
    let lock: Ownership;
    try {
      lock = acquireOwnership(executorLock(repo, key));
    } catch (error) {
      if (error instanceof OwnershipUnavailable)
        throw new Error(
          executorRefusal(
            repo,
            key,
            `A build of ${objective.title} is running: sync once it has stopped`,
          ),
        );
      throw error;
    }
    const scope = new ExecutionScope(run.signal);
    run.scopes.add(scope);
    this.running.set(key, scope);
    try {
      markSync(repo, key);
      // An operation of the scope: a session that ends waits for it.
      return await scope.run("sync", () => sync(run, key, scope));
    } finally {
      this.running.delete(key);
      run.scopes.delete(scope);
      lock.release();
    }
  }
}

async function sync(
  given: SyncRun,
  key: string,
  scope: ExecutionScope,
): Promise<Synced> {
  const { repo } = given;
  const { signal } = scope;
  // Git, whose hooks may run the suite, ends with this Pi and before the turn
  // does. A stop ends the checks alone: git leaves half a tree when it is killed.
  const turn = new ExecutionScope();
  const checking = turn.fork();
  signal.addEventListener("abort", () => checking.cancel(), { once: true });
  const exec: Exec = { exec: scopedExec(turn) };
  const run = { ...given, exec };
  let release = () => {};
  try {
    const found = await inspect(exec, repo, key);
    if ("said" in found) return found;
    const checks = phaseChecks(repo);
    // Said at once, and not once it has its turn.
    const early = found.merge && (await inTheWay(exec, found));
    if (early) return early;
    try {
      release = await takeCheckSlot(repo, key, signal, (whose) =>
        run.tell?.(`The sync waits for the checks of ${whose}`),
      );
    } catch (error) {
      if (!signal.aborted) throw error;
      return { said: "Sync stopped: nothing was merged", level: "info" };
    }
    // The wait may have been long: the base, or the branch, may have moved.
    const now = await inspect(exec, repo, key);
    if ("said" in now) return now;
    if (signal.aborted)
      return { said: "Sync stopped: nothing was merged", level: "info" };
    return await act(run, key, now, checks, checking);
  } finally {
    await endTurn(turn, () => release());
  }
}

/** The repository's phase checks, or why there are none to run. */
function phaseChecks(repo: Repository): Command[] {
  const read = readChecks(repo.root);
  const checks =
    read.state === "valid"
      ? read.file.checks.filter((check) => check.gate === "phase")
      : [];
  if (!checks.length)
    throw new Error(
      `${read.state === "invalid" ? `.orca/checks.json is invalid (${read.reason})` : "No phase check in .orca/checks.json"}: a sync has nothing to prove the merge with. Run /orca doctor`,
    );
  return checks.map(toCommand);
}

/** What there is to do: a merge of `commit`, or, without one, only its checks. */
interface Due {
  objective: Objective;
  tip: string;
  commit: string;
  merge: boolean;
}

const isAncestor = async (
  exec: Exec,
  cwd: string,
  ancestor: string,
  of: string,
): Promise<boolean> => {
  const { code, stderr } = await exec.exec(
    "git",
    ["merge-base", "--is-ancestor", ancestor, of],
    { cwd },
  );
  if (code > 1) throw new Error(`Cannot compare commits: ${stderr.trim()}`);
  return code === 0;
};

/**
 * Settles what an earlier sync left and says what this one has to do, or what
 * the user is told when that is nothing. Throws what stands in the way. Under
 * the executor lock.
 */
async function inspect(
  exec: Exec,
  repo: Repository,
  key: string,
): Promise<Due | Synced> {
  const records = readableRecords(repo, key);
  const { objective, plan } = records;
  const { title, branch, worktree: cwd } = objective;
  const { ref } = objective.base;
  const name = path.basename(cwd);
  if (objective.archive) throw new Error(`${title} is archived`);
  const active = plan?.phases.find((p) => p.state === "active");
  if (active)
    throw new Error(
      `${active.id} is under way, and its work is in the worktree: /obj loop goes on with it, and a sync comes between phases`,
    );
  if (lockPresent(path.join(objectiveDir(repo, key), "planning-owner")))
    throw new Error(`A planning pass for ${title} is running`);
  await sweepSpikes(exec, repo, key, "refuse");
  if (!fs.existsSync(cwd))
    throw new Error(`The worktree ${name} is missing; /obj open re-adds it`);
  const git = integrationGit(exec, cwd);
  if (!(await isOn(exec, cwd, branch)))
    throw new Error(`The worktree ${name} is not on ${branch}`);
  await dropLeftover(exec, cwd, records.sync?.open);
  const changed = await changes(exec, cwd);
  if (changed.length)
    throw new Error(
      `${name} has uncommitted changes (${few(changed, 5)}): ${records.sync?.open ? "a sync that was cut short may have left them. Look at them, then discard them there with git reset --hard and git clean, not with a commit, and sync again" : "commit or discard them first"}`,
    );
  const tip = await git.resolve("HEAD");
  // Where `/obj new` resolved it: HEAD, for one, is another in each worktree.
  const common = integrationGit(exec, repo.commonDir);
  const commit = await common.resolve(ref).catch(() => {
    throw new Error(`The base ${ref} names no commit any more`);
  });
  const full = ["rev-parse", "--symbolic-full-name", "--end-of-options", ref];
  if ((await common.run(full)).split("\n").includes(`refs/heads/${branch}`))
    throw new Error(
      `The base ${ref} is ${branch} itself now: there is nothing to sync it with`,
    );
  let { sync } = records;
  if (sync?.open) {
    if (await isAncestor(exec, cwd, sync.open.commit, tip)) {
      // The finished phases are in it.
      if (!(await isAncestor(exec, cwd, sync.open.tip, tip)))
        throw new Error(
          `${branch} has the base but no longer ${sha7(sync.open.tip)}, its tip before the last sync: put that back in ${name} (git reset --hard ${sync.open.tip}), then sync again`,
        );
      recordSync(repo, key, { tip, commit: sync.open.commit });
    } else journal(repo, key, "sync-undone", {});
    ({ sync } = loadRecords(repo, key));
  }
  const base = loadRecords(repo, key).objective.base.commit;
  const due = { objective, tip, commit };
  const at = `${ref} (${sha7(commit)})`;
  if (
    plan?.phases.every((p) => p.state === "done") &&
    tip !== base &&
    (await isAncestor(exec, cwd, tip, commit))
  )
    return {
      said: `${title} has landed: ${at} has all of ${branch}. Nothing was changed`,
      level: "info",
    };
  if (!(await isAncestor(exec, cwd, commit, tip)))
    return { ...due, merge: true };
  // Merged by hand, or by a sync that was cut short. A base that went back
  // to an older commit moves nothing.
  if (base !== commit && !(await isAncestor(exec, cwd, commit, base))) {
    // Announced like any other: its checks are due whenever this is cut short.
    journal(repo, key, "syncing", { tip, commit });
    recordSync(repo, key, { tip, commit });
    return { ...due, merge: false };
  }
  if (sync?.last && !sync.last.red) return { ...due, merge: false };
  const line = syncLine(sync, ref);
  return {
    said: `${title} is up to date with ${at}, as it is here: nothing was fetched or changed${line ? `\n${line}` : ""}`,
    level: line ? "warning" : "info",
  };
}

const isOn = async (exec: Exec, cwd: string, branch: string) =>
  (await integrationGit(exec, cwd)
    .run(["symbolic-ref", "-q", "HEAD"])
    .catch(() => "")) === `refs/heads/${branch}`;

/** The commit whose merge is under way in `cwd`, if one is. */
const mergeHead = (exec: Exec, cwd: string): Promise<string | undefined> =>
  integrationGit(exec, cwd)
    .run(["rev-parse", "-q", "--verify", "MERGE_HEAD"])
    .catch(() => undefined);

/** What git says is changed or untracked in `cwd`. */
async function changes(exec: Exec, cwd: string): Promise<string[]> {
  const { code, stdout, stderr } = await exec.exec(
    "git",
    ["status", "--porcelain", "--untracked-files=all"],
    { cwd },
  );
  if (code !== 0)
    throw new Error(
      `Cannot read the status of ${path.basename(cwd)}: ${stderr.trim()}`,
    );
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3));
}

/**
 * Drops a merge that was begun in `cwd` and not committed, when it is the
 * one announced as `open` and holds nothing but what git merged by itself: a
 * sync that died left it, and it is made again. Any other is somebody's.
 */
async function dropLeftover(
  exec: Exec,
  cwd: string,
  open: { tip: string; commit: string } | undefined,
): Promise<void> {
  const git = integrationGit(exec, cwd);
  const theirs = await mergeHead(exec, cwd);
  if (theirs === undefined) return;
  const index = await git.run(["write-tree"]).catch(() => undefined);
  const { tree } = await tryMerge(exec, cwd, "HEAD", theirs);
  // The second letter of a status is what the index does not have.
  const { stdout } = await exec.exec(
    "git",
    ["status", "--porcelain", "--untracked-files=all"],
    { cwd },
  );
  if (
    theirs !== open?.commit ||
    (await git.resolve("HEAD")) !== open.tip ||
    index === undefined ||
    index !== tree ||
    stdout.split("\n").some((line) => line !== "" && line[1] !== " ")
  )
    throw new Error(
      `A merge is under way in ${path.basename(cwd)}: finish it there with git commit, or drop it with git merge --abort. Then sync again`,
    );
  await git.run(["merge", "--abort"]);
}

/** Merges two commits in git's store alone: the tree, or the files in conflict. */
async function tryMerge(
  exec: Exec,
  cwd: string,
  ours: string,
  theirs: string,
): Promise<{ tree?: string; conflicts: string[] }> {
  const { code, stdout, stderr } = await exec.exec(
    "git",
    [
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "-z",
      ours,
      theirs,
    ],
    { cwd },
  );
  const [tree, ...files] = stdout.split("\0").filter(Boolean);
  if (code === 0) return { tree, conflicts: [] };
  if (code === 1 && files.length) return { conflicts: [...new Set(files)] };
  throw new Error(
    `Git cannot try the merge (it takes git 2.38 or later): ${stderr.trim()}`,
  );
}

/**
 * What keeps git from making the merge that is due: the answer to a conflict.
 * Throws when it would write over a file that git does not track, which git
 * does without a word to an ignored one, `--no-overwrite-ignore` or not.
 */
async function inTheWay(exec: Exec, due: Due): Promise<Synced | undefined> {
  const { tip, commit, objective } = due;
  const cwd = objective.worktree;
  const { tree, conflicts } = await tryMerge(exec, cwd, tip, commit);
  if (tree === undefined) return conflicted(due, conflicts);
  const git = integrationGit(exec, cwd);
  // Read raw: `git.run` trims, and a name may begin with a space.
  const added = await exec.exec(
    "git",
    [
      ...["diff-tree", "-r", "-z", "--name-only", "--no-renames"],
      ...["--diff-filter=A", tip, tree],
    ],
    { cwd },
  );
  if (added.code !== 0)
    throw new Error(`Cannot read the merge: ${added.stderr.trim()}`);
  const there = new Set<string>();
  for (const file of added.stdout.split("\0").filter(Boolean)) {
    // The file, a directory in its place, or a file in place of a directory.
    const parts = file.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const at = parts.slice(0, depth).join("/");
      const found = fs.lstatSync(path.join(cwd, at), { throwIfNoEntry: false });
      if (!found) break;
      if (depth < parts.length && found.isDirectory()) continue;
      there.add(at);
      break;
    }
  }
  if (!there.size) return undefined;
  // Without an exclude it lists the ignored too, and never what is tracked.
  const lost = (
    await git.run([
      ...["--literal-pathspecs", "ls-files", "--others", "-z", "--"],
      ...there,
    ])
  )
    .split("\0")
    .filter(Boolean);
  if (lost.length)
    throw new Error(
      `The merge would overwrite files in ${path.basename(cwd)} that git does not track: ${few(lost, 8)}. Move them away, then sync again. Nothing was changed`,
    );
  return undefined;
}

const conflicted = (
  { objective, commit }: Due,
  conflicts: readonly string[],
): Synced => {
  const { base, branch, worktree } = objective;
  return {
    said: `${base.ref} (${sha7(commit)}) conflicts with ${branch} in ${few(conflicts, 8)}. Nothing was changed\nMerge it yourself in ${worktree}: git merge ${commit.slice(0, 12)}, resolve, git commit. Then /obj sync records it and runs the checks`,
    level: "warning",
  };
};

async function act(
  run: SyncRun,
  key: string,
  due: Due,
  checks: readonly Command[],
  checking: ExecutionScope,
): Promise<Synced> {
  const { objective } = due;
  const { ref } = objective.base;
  let merged: string;
  let { tip } = due;
  if (due.merge) {
    const count = await integrationGit(run.exec, objective.worktree).run([
      "rev-list",
      "--count",
      `${tip}..${due.commit}`,
    ]);
    const made = await merge(run, key, due);
    if (typeof made !== "string") return made;
    tip = made;
    merged = `Merged ${plural(Number(count), "commit")} of ${ref} (${sha7(due.commit)}) into ${objective.branch} as ${sha7(tip)}. ${ref} is as it was here: nothing was fetched`;
  } else
    merged = `${ref} (${sha7(due.commit)}) was merged into ${objective.branch} already`;
  run.tell?.(`${merged}\nRunning the checks: ${few(checkIds(checks), 8)}`);
  const lines = [`Synced ${objective.title}`, merged];
  let level: NoticeLevel = "success";
  let red: SyncRed[];
  try {
    let left: string[];
    ({ red, left } = await check(run, key, { ...due, tip }, checks, checking));
    if (red.length) {
      level = "warning";
      lines.push(
        `${redLine(red, ref)}. The merge is kept: the next phase, or final acceptance, has to deal with it. Output in ${evidenceDir(run.repo, key, tip)}`,
      );
    } else lines.push(`Checks passed: ${few(checkIds(checks), 8)}`);
    if (left.length) {
      level = "warning";
      lines.push(
        `The checks left uncommitted changes (${few(left, 5)}): discard them before the next build`,
      );
    }
  } catch (error) {
    lines.push(
      checking.signal.aborted
        ? "Stopped before its checks were done; /obj sync runs them"
        : `Its checks could not run: ${errorMessage(error)}. /obj sync tries again`,
    );
    level = "warning";
  }
  const { plan, verification } = loadRecords(run.repo, key);
  if (verification.pending)
    lines.push("Final acceptance is pending again: /obj loop runs it");
  const blocked = plan?.phases.find((p) => p.state === "blocked");
  if (blocked)
    lines.push(
      `${blocked.id} is blocked, and was begun on the old base: /obj plan plans it again`,
    );
  return { said: lines.join("\n"), level };
}

const checkIds = (checks: readonly Command[]) => checks.map(({ id }) => id);

/** Makes the merge commit and returns it, or what the user is told instead. */
async function merge(
  { exec, repo }: SyncRun,
  key: string,
  due: Due,
): Promise<string | Synced> {
  const { objective, tip, commit } = due;
  const { base, branch, worktree: cwd } = objective;
  const refused = await inTheWay(exec, due);
  if (refused) return refused;
  const git = integrationGit(exec, cwd);
  // Trying it may have run a slow merge driver.
  if (!(await isOn(exec, cwd, branch)) || (await git.resolve("HEAD")) !== tip)
    throw new Error(
      `${path.basename(cwd)} was changed meanwhile: nothing was merged. Sync again once it is on ${branch}`,
    );
  journal(repo, key, "syncing", { tip, commit });
  const result = await exec.exec(
    "git",
    [
      ...DURABLE_ARGS,
      "merge",
      // Whatever the user's configuration makes of a merge.
      "--no-ff",
      "--commit",
      "--no-squash",
      "--no-edit",
      "-m",
      `Merge ${base.ref} (${sha7(commit)}) into ${branch}`,
      commit,
    ],
    { cwd },
  );
  const head = await git.resolve("HEAD");
  const begun = await mergeHead(exec, cwd);
  const on = await isOn(exec, cwd, branch);
  if (head !== tip || !on) {
    // A hook may have committed on top of it.
    if (
      on &&
      begun === undefined &&
      (await isAncestor(exec, cwd, tip, head)) &&
      (await isAncestor(exec, cwd, commit, head))
    ) {
      recordSync(repo, key, { tip: head, commit });
      return head;
    }
    throw new Error(
      `${path.basename(cwd)} was changed while git merged, and HEAD (${sha7(head)}) is not that merge: no sync is recorded. Look at it there, then sync again. ${result.stderr.trim().slice(-500)}`.trim(),
    );
  }
  // A hook refused it, or a merge driver found a conflict of its own.
  const own = (await git.run(["diff", "--name-only", "--diff-filter=U"]))
    .split("\n")
    .filter(Boolean);
  // Git ends with 1 when it began the merge and could not finish it, and
  // otherwise when it began none: one there is then may be somebody's.
  if (result.code === 1 && begun === commit)
    await git.run(["merge", "--abort"]).catch(() => undefined);
  else await dropLeftover(exec, cwd, { tip, commit });
  const left = await changes(exec, cwd);
  if (left.length)
    throw new Error(
      `The merge failed and could not be undone whole: ${few(left, 5)} in ${path.basename(cwd)}. ${result.stderr.trim().slice(-500)}`,
    );
  journal(repo, key, "sync-undone", {});
  if (own.length) return conflicted(due, own);
  throw new Error(
    `Git did not make the merge, and nothing was changed: ${(result.stderr.trim() || result.stdout.trim()).slice(-500)}`,
  );
}

const evidenceDir = (repo: Repository, key: string, tip: string) =>
  path.join(objectiveDir(repo, key), "sync", tip.slice(0, 12));

/**
 * Runs the phase checks on `tip`, and up to the last that failed on the base
 * alone too, and records which failed: one that is red there is not the
 * objective's. Whether it is the same failure is for final acceptance to judge.
 */
async function check(
  run: SyncRun,
  key: string,
  { objective, tip, commit }: Due,
  checks: readonly Command[],
  scope: ExecutionScope,
): Promise<{ red: SyncRed[]; left: string[] }> {
  const { repo } = run;
  const { signal } = scope;
  const exec = { exec: scopedExec(scope) };
  const cwd = objective.worktree;
  signal.throwIfAborted();
  const directory = evidenceDir(repo, key, tip);
  fs.mkdirSync(directory, { recursive: true });
  const all = async (
    where: string,
    commands: readonly Command[],
    /** Checks without which the later ones say nothing. */
    needed: readonly string[] = [],
  ) => {
    const evidence: CheckEvidence[] = [];
    for (const command of commands) {
      const result = await executeCheck(
        exec,
        where,
        command,
        fs.mkdtempSync(path.join(directory, `${command.id}-`)),
        signal,
        async () => {},
      );
      evidence.push(result);
      if (!result.ok && needed.includes(command.id)) break;
    }
    return evidence;
  };
  // The base may bring dependencies of its own.
  const warning = provisionWarning(
    await provisionWorktree(exec, repo.root, cwd, "reused", {
      secrets: true,
      signal,
      onSpawn: (child) =>
        scope.registerChild({ kill: child.kill, drain: () => child.exited }),
    }),
  );
  if (warning) run.tell?.(warning);
  const results = await all(cwd, checks);
  writeJson(path.join(directory, "checks.json"), results);
  if ((await integrationGit(run.exec, cwd).resolve("HEAD")) !== tip)
    throw new Error(`${objective.branch} moved while they ran`);
  const failed = checks.filter(
    ({ id }) => !results.find((result) => result.id === id)?.ok,
  );
  let alone: CheckEvidence[] | undefined;
  if (failed.length)
    try {
      run.tell?.(
        `${few(checkIds(failed), 8)} failed: checking ${objective.base.ref} alone`,
      );
      alone = await withSnapshot(
        { ...run, signal, rows: {} },
        key,
        commit,
        "sync",
        async (snapshot) => {
          // Without its setup it would fail for another reason.
          if (snapshot.provisioning) return undefined;
          // In their order, with those before, whose output one may need.
          const last = checks.lastIndexOf(failed[failed.length - 1]);
          return all(
            snapshot.cwd,
            checks.slice(0, last + 1),
            checkIds(checks.filter((check) => !failed.includes(check))),
          );
        },
      );
      if (alone) writeJson(path.join(directory, "base.json"), alone);
    } catch (error) {
      signal.throwIfAborted();
      run.tell?.(`The base alone could not be checked: ${errorMessage(error)}`);
    }
  const red = failed.map(({ id }): SyncRed => {
    const there = alone?.find((result) => result.id === id);
    return { check: id, ...(there ? { trunk: !there.ok } : {}) };
  });
  journal(repo, key, "sync-checked", {
    red,
    evidence: path.relative(objectiveDir(repo, key), directory),
  });
  return { red, left: await changes(run.exec, cwd) };
}
