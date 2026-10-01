import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  announce,
  type NoticeLevel,
  type NoticeSource,
} from "../notice/api.ts";

/**
 * The git mode's voice: the `modeGit` key its themes define, else pi's
 * string color, orange in its built-in themes. It lives here, below the mode, because core cannot reach a mode
 * and worktrees and pull requests both speak as git in the chat.
 */
export const GIT: NoticeSource = {
  name: "git",
  color: { key: "modeGit", fallback: "syntaxString" },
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
