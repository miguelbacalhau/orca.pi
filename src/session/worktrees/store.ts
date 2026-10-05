import type { Exec } from "../../core/execution/api.ts";
import { defineStore, readonly } from "../../core/state/api.ts";
import {
  clearDefaultWorktree,
  locateRepo,
  type RepoLocation,
  readSnapshot,
  setDefaultWorktree,
  type WorktreeSnapshot,
} from "../../core/worktree/api.ts";

/**
 * The writable store behind `worktrees`. Only this module writes it, through
 * `refreshWorktrees`; its own tests seed it directly.
 */
export const store = defineStore<WorktreeSnapshot | undefined>(undefined);

/**
 * The read model of the bare-repo worktree layout the session runs in, or
 * undefined outside one. Git is the source of truth: the wiring fills this
 * from git inside `session_start`, and whoever mutates the layout calls
 * `refreshWorktrees` afterwards, so a subscriber re-renders on change but
 * never treats the store as the home of a fact. A worktree switch re-imports
 * the extension, which recreates the store at its initial value; the new
 * instance's `session_start` fills it again.
 */
export const worktrees = readonly(store);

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
  store.set(snapshot);
  return snapshot;
}

/**
 * Makes the worktree named `name` the layout's default, or leaves it with
 * none when `name` is undefined, then refreshes the store. Throws outside a
 * bare-repo layout.
 */
export async function setDefault(
  exec: Exec,
  cwd: string,
  name: string | undefined,
): Promise<WorktreeSnapshot | undefined> {
  const location = await locateRepo(exec, cwd);
  if (location.kind === "none") throw new Error(location.reason);
  await (name === undefined
    ? clearDefaultWorktree(exec, location.commonDir)
    : setDefaultWorktree(exec, location.commonDir, name));
  return refreshWorktrees(exec, cwd, location);
}
