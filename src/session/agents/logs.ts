import * as os from "node:os";
import type { Exec } from "../../core/execution/api.ts";
import { defineStore, readonly } from "../../core/state/api.ts";
import { resolveLogRoot } from "../../core/subagents/api.ts";
import { gitDirectories } from "../../core/worktree/api.ts";

/** Where this session's recordings go, and which of them is its own. */
export interface SessionLogs {
  /**
   * The log root: `<git-common-dir>/orca/logs`, shared by every worktree of
   * the repository, or a directory under `~/.orca/logs` outside Git and
   * when a checkout could stage the common directory.
   */
  root: string;
  /** The id of this session instance's own recording, while it has one. */
  recording?: string;
}

/**
 * The writable store behind `logs`. Only this module writes it, through
 * `refreshLogRoot` and the wiring's main recording; its own tests seed it.
 */
export const store = defineStore<SessionLogs | undefined>(undefined);

/**
 * The session's log root, or undefined before `session_start` filled it.
 * Git is the source of truth: the wiring resolves it there, and
 * `/worktree init` refreshes it once it has moved the common directory.
 */
export const logs = readonly(store);

/** The session's log root, or undefined before `session_start` filled it. */
export function logRoot(): string | undefined {
  return store.get()?.root;
}

/**
 * Resolves the log root for the repository `cwd` is in, from git, and
 * returns it. Whoever moves the Git common directory calls this afterwards:
 * a recording already open keeps its descriptor and moved with the
 * directory, and every later one is created at the new place. Throws, and
 * leaves the session without a log root, when no place outside every
 * checkout can be found.
 */
export async function refreshLogRoot(exec: Exec, cwd: string): Promise<string> {
  let located: Awaited<ReturnType<typeof gitDirectories>>;
  try {
    located = await gitDirectories(exec, cwd);
  } catch {
    // No git to ask: the session records as it does outside a repository.
    located = undefined;
  }
  let root: string;
  try {
    root = resolveLogRoot({ cwd, home: os.homedir(), ...located });
  } catch (error) {
    store.set(undefined);
    throw error;
  }
  const recording = store.get()?.recording;
  store.set({ root, ...(recording === undefined ? {} : { recording }) });
  return root;
}

/**
 * The session's log root, resolved now when `session_start` has not filled
 * it: an extension load graph that holds a command but not this module's
 * wiring (a demo loading one session module on its own) fills the read
 * model on first use instead.
 */
export async function ensureLogRoot(exec: Exec, cwd: string): Promise<string> {
  return store.get()?.root ?? (await refreshLogRoot(exec, cwd));
}

/** Names, or forgets, this session instance's own recording. Wiring only. */
export function setMainRecording(id: string | undefined): void {
  const current = store.get();
  if (current === undefined) return;
  store.set({
    root: current.root,
    ...(id === undefined ? {} : { recording: id }),
  });
}
