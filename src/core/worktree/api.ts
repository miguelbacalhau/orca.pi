import * as path from "node:path";
import type { Exec } from "../execution/api.ts";
import { defineStore } from "../state/api.ts";
import {
  addWorktree as gitAddWorktree,
  commit as gitCommit,
  deleteBranch as gitDeleteBranch,
  isDirty as gitIsDirty,
  removeWorktree as gitRemoveWorktree,
  locateRepo,
  merge,
  readSnapshot,
} from "./git.ts";
import { removeSessionDir } from "./session.ts";
import type {
  CommitOptions,
  CommitResult,
  MergeResult,
  RepoLocation,
  WorktreeEntry,
  WorktreeSnapshot,
} from "./types.ts";

export { GIT } from "./notice.ts";
export { sessionDirFor } from "./session.ts";
export type { SwitchOutcome } from "./switch.ts";
export { switchToWorktree } from "./switch.ts";
export type {
  CommitOptions,
  CommitResult,
  MergeResult,
  RepoLocation,
  WorktreeEntry,
  WorktreeSnapshot,
} from "./types.ts";

/**
 * The read model of the bare-repo worktree layout the session runs in, or
 * undefined outside one. Git is the source of truth: the wiring populates
 * this from git inside `session_start` and `refreshWorktrees` rebuilds it
 * after every mutation, so a subscriber re-renders on change but never
 * treats the store as the home of a fact. A worktree switch re-imports the
 * extension, which recreates the store at its initial value; the new
 * instance's `session_start` fills it again.
 */
export const worktrees = defineStore<WorktreeSnapshot | undefined>(undefined);

/**
 * Rebuilds the store from git for the repository `cwd` is in and returns the
 * new value. `location` skips the detection step when the caller already
 * has it.
 */
export async function refreshWorktrees(
  exec: Exec,
  cwd: string,
  location?: RepoLocation,
): Promise<WorktreeSnapshot | undefined> {
  const snapshot = await readSnapshot(
    exec,
    cwd,
    location ?? (await locateRepo(exec, cwd)),
  );
  worktrees.set(snapshot);
  return snapshot;
}

/**
 * The entry `ref` names: a worktree directory name, a branch, or a path.
 * Names win over branches, so `main` is the `main` checkout even when another
 * checkout is on a branch called `main`.
 */
export function resolveWorktree(
  snapshot: WorktreeSnapshot,
  ref: string,
): WorktreeEntry | undefined {
  const byName = snapshot.entries.find((entry) => entry.name === ref);
  if (byName !== undefined) return byName;
  const byBranch = snapshot.entries.find((entry) => entry.branch === ref);
  if (byBranch !== undefined) return byBranch;
  const resolved = path.resolve(snapshot.root, ref);
  return snapshot.entries.find(
    (entry) => path.resolve(entry.path) === resolved,
  );
}

/** The current snapshot, or a throw naming what to run first. */
function currentSnapshot(): WorktreeSnapshot {
  const snapshot = worktrees.get();
  if (snapshot === undefined) {
    throw new Error(
      "no worktree snapshot: the session is not in a bare-repo worktree layout, or refreshWorktrees has not run",
    );
  }
  return snapshot;
}

/** The entry `ref` names in `snapshot`, or a throw naming the unknown ref. */
function requireWorktree(
  snapshot: WorktreeSnapshot,
  ref: string,
): WorktreeEntry {
  const entry = resolveWorktree(snapshot, ref);
  if (entry === undefined) {
    throw new Error(`unknown worktree "${ref}"`);
  }
  return entry;
}

/** Where the store refresh after a mutation runs git from. */
function refreshCwd(snapshot: WorktreeSnapshot): string {
  return snapshot.active ?? snapshot.commonDir;
}

/**
 * Adds a checkout for `branch` under the layout's root, named after the
 * branch with `/` replaced by `-`, and returns its entry. An existing branch
 * is checked out as is (so `from` is rejected for it); a new one is created
 * from `from` when given and from the bare repo's HEAD otherwise. Refreshes
 * the store afterwards, so the new checkout is resolvable by name at once.
 */
export async function addWorktree(
  exec: Exec,
  branch: string,
  from?: string,
): Promise<WorktreeEntry> {
  const snapshot = currentSnapshot();
  try {
    return await gitAddWorktree(exec, snapshot, branch, from);
  } finally {
    await refreshWorktrees(exec, refreshCwd(snapshot));
  }
}

/**
 * Removes the checkout `ref` names with `git worktree remove` and deletes
 * the sessions pi stored for it. A dirty checkout is refused unless
 * `opts.force`, as git does. The active worktree and the default worktree
 * are refused outright: the session runs in the first and falls back to the
 * second. Refreshes the store afterwards.
 */
export async function removeWorktree(
  exec: Exec,
  ref: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  const snapshot = currentSnapshot();
  const entry = requireWorktree(snapshot, ref);
  if (entry.path === snapshot.active) {
    throw new Error(`cannot remove "${entry.name}": it is the active worktree`);
  }
  if (entry.path === snapshot.default) {
    throw new Error(
      `cannot remove "${entry.name}": it is the default worktree; set another default first`,
    );
  }
  try {
    await gitRemoveWorktree(exec, snapshot.commonDir, entry.path, opts);
    removeSessionDir(entry.path);
  } finally {
    await refreshWorktrees(exec, refreshCwd(snapshot));
  }
}

/**
 * `git branch -d <branch>` in the repository: refuses an unmerged branch,
 * as git does. Refreshes the store afterwards.
 */
export async function deleteBranch(exec: Exec, branch: string): Promise<void> {
  const snapshot = currentSnapshot();
  try {
    await gitDeleteBranch(exec, snapshot.commonDir, branch);
  } finally {
    await refreshWorktrees(exec, refreshCwd(snapshot));
  }
}

/** Whether the checkout `ref` names has uncommitted or untracked changes. */
export async function isDirty(exec: Exec, ref: string): Promise<boolean> {
  const entry = requireWorktree(currentSnapshot(), ref);
  return gitIsDirty(exec, entry.path);
}

/**
 * Merges the branch checked out in worktree `source` into worktree `into`
 * (the default worktree when omitted) with `git merge --no-ff`, run inside
 * the target checkout. On conflict the merge stays in progress there so the
 * agent can resolve it; the result carries the conflicted paths. Refreshes
 * the store afterwards.
 */
export async function mergeWorktree(
  exec: Exec,
  source: string,
  into?: string,
): Promise<MergeResult> {
  const snapshot = currentSnapshot();
  const from = requireWorktree(snapshot, source);
  if (from.branch === undefined) {
    throw new Error(`worktree "${from.name}" is detached; nothing to merge`);
  }
  const targetRef = into ?? snapshot.default;
  if (targetRef === undefined) {
    throw new Error("no target given and no default worktree is set");
  }
  const target = requireWorktree(snapshot, targetRef);
  if (target.path === from.path) {
    throw new Error(`cannot merge "${from.name}" into itself`);
  }
  try {
    return await merge(exec, target.path, from.branch);
  } finally {
    await refreshWorktrees(exec, refreshCwd(snapshot));
  }
}

/**
 * Commits in the checkout at `cwd`: `git add -A` first when `opts.all`, then
 * `git commit -m`. Refreshes the store when the session is in a layout.
 */
export async function commit(
  exec: Exec,
  cwd: string,
  message: string,
  opts: CommitOptions = {},
): Promise<CommitResult> {
  const snapshot = worktrees.get();
  try {
    return await gitCommit(exec, cwd, message, opts);
  } finally {
    if (snapshot !== undefined) {
      await refreshWorktrees(exec, refreshCwd(snapshot));
    }
  }
}

export { reserveUnoccupiedTarget, targetReserved } from "./access.ts";
export {
  clearDefaultWorktree,
  locateRepo,
  setDefaultWorktree,
} from "./git.ts";
export type {
  CheckoutInspection,
  CheckoutReport,
  CloneResult,
  ConversionResult,
  Leftovers,
} from "./init.ts";
export {
  cleanupConversion,
  cloneBare,
  cloneTarget,
  convertToBare,
  inspectCheckout,
  leftovers,
  repositoryNameFromUrl,
} from "./init.ts";
export { integrationGit } from "./integration-git.ts";
