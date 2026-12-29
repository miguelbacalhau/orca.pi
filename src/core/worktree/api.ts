/**
 * Bare-repository worktree layouts as a library: locating the layout,
 * reading its snapshot, and the git operations on its checkouts. Every
 * function takes what it reads as an argument — an `Exec`, a path, a
 * snapshot — and nothing here holds state, registers with pi, or touches a
 * session. The session's read model of the layout, `/git worktree`, `/git commit`,
 * and the git voice live in `session/worktrees`.
 *
 * `integrationGit` is the durable, serialized layer verified integration
 * builds on; the free functions are the interactive layer `/git worktree` uses.
 */
import * as path from "node:path";
import type { WorktreeEntry, WorktreeSnapshot } from "./types.ts";

export {
  assertCheckoutAllowed,
  reserveUnoccupiedTarget,
  targetReserved,
} from "./access.ts";
export {
  addWorktree,
  autoSwitchEnabled,
  clearDefaultWorktree,
  commit,
  commitIndex,
  type GitDirectories,
  gitDirectories,
  locateRepo,
  pending,
  pendingChanges,
  readSnapshot,
  removeWorktree,
  setDefaultWorktree,
  stageAll,
  stagedFiles,
  unpushedSubmodules,
} from "./git.ts";
export type {
  CheckoutInspection,
  CheckoutReport,
  CloneResult,
  ConversionResult,
  Leftovers,
} from "./init.ts";
export {
  cloneBare,
  cloneTarget,
  convertToBare,
  inspectCheckout,
  leftovers,
  unmatched,
} from "./init.ts";
export { integrationGit } from "./integration-git.ts";
export {
  checkoutState,
  moveWork,
  type SavedWork,
  saveWork,
  stagedRef,
  stateChanged,
  workOnto,
} from "./saved-work.ts";
export { isScratchName, scratchName } from "./scratch.ts";
export {
  endScratchProcesses,
  isScratch,
  removeScratch,
  scratchBusy,
  scratchIdentity,
  scratchProcesses,
  submoduleWork,
} from "./scratch-checkout.ts";
export type {
  CommitOptions,
  CommitResult,
  RepoLocation,
  WorktreeEntry,
  WorktreeSnapshot,
} from "./types.ts";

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

/**
 * The temporary checkout `ref` names exactly, by directory name or path:
 * one kept for inspection, or because its processes would not end, is still
 * the user's to enter or remove.
 */
export function resolveScratch(
  snapshot: WorktreeSnapshot,
  ref: string,
): WorktreeEntry | undefined {
  const resolved = path.resolve(snapshot.root, ref);
  return snapshot.scratch.find(
    (entry) => entry.name === ref || path.resolve(entry.path) === resolved,
  );
}
