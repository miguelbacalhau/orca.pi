import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSlashAlias, runCommand } from "../../core/modal/api.ts";
import { registerNotices } from "../../core/notice/api.ts";
import { GIT } from "../worktrees/api.ts";
import {
  PR_DESCRIPTION,
  PR_VERBS,
  prArgumentCompletions,
  runPrCommand,
} from "./commands.ts";
import { GITHUB_NOTICE } from "./notice.ts";
import { registerPrTool } from "./tool.ts";

/**
 * Session module of the orca.pi extension: the active worktree's pull request,
 * through `gh`. Registers `/pr`, the modal `:pr` alias, the git-voiced
 * notices `/pr` leaves in the transcript, and `pr_open`, by which a reply to
 * the draft `/pr create` put in the chat opens it, and deliberately
 * registers no `session_start` handler — every session replacement, a
 * worktree switch included, re-imports this module, and paying a `gh` round
 * trip per switch for a surface that may never be opened is the wrong
 * trade. The capability probe and the first fetch are lazy, and everything
 * here degrades silently when `gh`, auth, or a GitHub `origin` is missing.
 */
export default function githubExtension(pi: ExtensionAPI): void {
  pi.registerCommand("pr", {
    description: PR_DESCRIPTION,
    handler: (args, ctx) =>
      runCommand(ctx, (ctx) => runPrCommand(pi, ctx, args)),
    getArgumentCompletions: prArgumentCompletions,
  });
  registerSlashAlias(pi, {
    name: "pr",
    description:
      "Pull requests: :pr [show|comments|checks|web|refresh|create|ready] …",
    verbs: {
      names: PR_VERBS,
      // `:pr #123 show`: the number is an argument the verb follows — the
      // same test `leadingNumber` applies in commands.ts, without its shift.
      leadingArgument: (word) => /^#?\d+$/.test(word),
    },
  });
  registerNotices(pi, GITHUB_NOTICE, GIT);
  registerPrTool(pi);
}
