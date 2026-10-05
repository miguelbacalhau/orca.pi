import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  announce,
  type NoticeLevel,
  type NoticeSource,
} from "../../core/notice/api.ts";
import { GIT_COLOR } from "../../core/theme/api.ts";
import type { WorktreeEntry } from "../../core/worktree/api.ts";

/**
 * The git voice: the `modeGit` key its themes define, else pi's string
 * color, orange in its built-in themes (`GIT_COLOR`). It lives in the session layer, below
 * the git mode, because worktrees, pull requests, and Orca's run worktrees
 * all speak as git in the chat and none of them can reach a mode.
 */
export const GIT: NoticeSource = {
  name: "git",
  color: GIT_COLOR,
};

/** The entry type of `/worktree` and `/commit` outcomes in the transcript. */
export const WORKTREE_NOTICE = "worktree:notice";

/** Records a lasting worktree or commit outcome in the transcript. */
export function worktreeNotice(
  pi: ExtensionAPI,
  text: string,
  level: NoticeLevel = "info",
): void {
  announce(pi, WORKTREE_NOTICE, text, level);
}

/** Records that `entry` was added, in the one wording every caller shares. */
export function announceWorktreeAdded(
  pi: ExtensionAPI,
  entry: Pick<WorktreeEntry, "name" | "branch">,
): void {
  worktreeNotice(
    pi,
    `Added ${entry.name} on ${entry.branch ?? "detached HEAD"}`,
    "success",
  );
}
