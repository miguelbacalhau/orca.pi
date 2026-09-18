import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Whatever runs git for this module. `pi.exec` satisfies it structurally, so
 * production code hands over the `ExtensionAPI` itself and tests hand over a
 * stub built on `node:child_process`; the module never spawns a process of
 * its own.
 */
export type Exec = Pick<ExtensionAPI, "exec">;

/** One line of `git worktree list --porcelain`, the bare entry excluded. */
export interface WorktreeEntry {
  /** Absolute path of the checkout, as git reports it. */
  path: string;
  /** Directory basename of `path`: the name every command addresses it by. */
  name: string;
  /** Commit the checkout is at. */
  head: string;
  /** Short branch name, or undefined when the checkout is detached. */
  branch: string | undefined;
  locked: boolean;
  /** The reason recorded with the lock, when git printed one. */
  lockedReason: string | undefined;
}

/** Where the current cwd sits relative to a bare-repo worktree layout. */
export type RepoLocation =
  | {
      /** Inside a checkout that shares a bare repository. */
      kind: "worktree";
      commonDir: string;
      root: string;
      /** Toplevel of the checkout the cwd is in. */
      toplevel: string;
    }
  | {
      /** At the directory holding the bare repository (the `.git` pointer file). */
      kind: "root";
      commonDir: string;
      root: string;
    }
  | {
      /** Not in a bare-repo layout: an ordinary repository, or no repository. */
      kind: "none";
      reason: string;
      /** Inside a conventional checkout that `/worktree init` could convert. */
      convertible: boolean;
    };

/** The read model: everything the UI and the orchestration primitives render or resolve against. */
export interface WorktreeSnapshot {
  /** Parent of the common dir, where worktrees live. */
  root: string;
  /** The bare repository directory: the repo's identity. */
  commonDir: string;
  /** Path of the worktree the session runs in, when it runs in one. */
  active: string | undefined;
  /** Path of the default worktree, when `orca.defaultWorktree` names a registered one. */
  default: string | undefined;
  entries: WorktreeEntry[];
}

/** Outcome of `mergeWorktree`; a conflict leaves the merge in progress in the target checkout. */
export type MergeResult =
  | { status: "merged"; sha: string }
  | { status: "up-to-date" }
  | { status: "conflict"; conflicts: string[] };

export interface CommitOptions {
  /** Stage every change (`git add -A`) before committing. */
  all?: boolean;
}

export interface CommitResult {
  sha: string;
}
