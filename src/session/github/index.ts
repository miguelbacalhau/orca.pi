import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerNotices } from "../../core/notice/api.ts";
import { GIT } from "../worktrees/api.ts";
import { GITHUB_NOTICE } from "./notice.ts";
import { registerPrTool } from "./tool.ts";

/**
 * Session module of the orca.pi extension: the active worktree's pull request,
 * through `gh`. Registers the git-voiced notices `/git pr` leaves in the
 * transcript and the tools of `tool.ts`, and deliberately
 * registers no `session_start` handler — every session replacement, a
 * worktree switch included, re-imports this module, and paying a `gh` round
 * trip per switch for a surface that may never be opened is the wrong
 * trade. The capability probe and the first fetch are lazy, and everything
 * here degrades silently when `gh`, auth, or a GitHub `origin` is missing.
 * Its command, `/git pr`, is registered by `session/git`, which owns `/git`.
 */
export default function githubExtension(pi: ExtensionAPI): void {
  registerNotices(pi, GITHUB_NOTICE, GIT);
  registerPrTool(pi);
}
