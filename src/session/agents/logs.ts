import * as os from "node:os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Exec } from "../../core/execution/api.ts";
import { defineStore, readonly } from "../../core/state/api.ts";
import { repositoryPlace, resolveLogRoot } from "../../core/subagents/api.ts";
import { gitDirectories } from "../../core/worktree/api.ts";

/** Where this session's recordings go, and which of them is its own. */
export interface SessionLogs {
  /**
   * The log root: `<agent dir>/sessions/orca/<name>`, shared by every
   * worktree of the repository, or the repository's own place when the
   * agent directory is inside one of its checkouts.
   */
  root: string;
  /**
   * The repository's own place outside every checkout, which names it
   * wherever its recordings are: `<git-common-dir>/orca/logs`, or a
   * directory under `~/.orca/logs` outside Git and when a checkout could
   * stage the common directory. Absent when there is none.
   */
  place?: string;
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
 * `/git worktree init` refreshes it once it has moved the common directory,
 * and the repository's own place with it.
 */
export const logs = readonly(store);

/** The session's log root, or undefined before `session_start` filled it. */
export function logRoot(): string | undefined {
  return store.get()?.root;
}

/**
 * The repository's own place outside every checkout, by which whatever is
 * kept under the home is keyed. Undefined before `session_start` filled the
 * read model, and when the repository has no such place.
 */
export function repositoryKey(): string | undefined {
  return store.get()?.place;
}

/**
 * Resolves the log root for the repository `cwd` is in, from git, and
 * returns it. Whoever moves the Git common directory calls this afterwards:
 * the name of the log root moved with it, so the log root is the one it
 * was, but the repository's own place is another, and so is a log root
 * that is that place. Throws, and leaves the session without a log root,
 * when no place outside every checkout can be found.
 */
export async function refreshLogRoot(exec: Exec, cwd: string): Promise<string> {
  let located: Awaited<ReturnType<typeof gitDirectories>>;
  try {
    located = await gitDirectories(exec, cwd);
  } catch {
    // No git to ask: the session records as it does outside a repository.
    located = undefined;
  }
  const input = { cwd, home: os.homedir(), ...located };
  let root: string;
  try {
    root = resolveLogRoot({ ...input, agentDir: getAgentDir() });
  } catch (error) {
    store.set(undefined);
    throw error;
  }
  let place: string | undefined;
  try {
    place = repositoryPlace(input);
  } catch {
    // Every place of its own is inside a checkout: it has none.
    place = undefined;
  }
  const recording = store.get()?.recording;
  store.set({
    root,
    ...(place === undefined ? {} : { place }),
    ...(recording === undefined ? {} : { recording }),
  });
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
  const { recording: _, ...rest } = current;
  store.set({ ...rest, ...(id === undefined ? {} : { recording: id }) });
}
