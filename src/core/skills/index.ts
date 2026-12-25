import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { followCalls } from "../shell/api.ts";
import { worktreeDirectories } from "../subagents/api.ts";
import { claudeSkills } from "./discover.ts";
import { chipSkillBlocks, readsFile, skillReadRenderers } from "./render.ts";

/**
 * Claude Code's skills under pi, which looks only in `.pi/skills` and
 * `.agents/skills`: those of `~/.claude/skills/` and of `.claude/skills/` in
 * every directory from the worktree's top level down to the session's. Pi
 * lists them in the system prompt and as `/skill:name`, as its own. A
 * project's are left out while the user does not trust it, as pi leaves out
 * its own kind.
 *
 * Skills also draw here: loaded by the model or by `/skill:name`, they wear
 * the SKILL chip. So does every other `read`, whose renderer this wraps
 * anyway: the files a reply read are one READ row.
 */
export default function skillsExtension(pi: ExtensionAPI): void {
  // A reply's reads of files are one row, as its shell commands are.
  const reads = followCalls(pi, { counts: readsFile });
  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    // One that draws only a part of its row keeps Pi's own for the other.
    return toolName === "read" && base?.renderCall && base.renderResult
      ? skillReadRenderers(base, reads)
      : base;
  });

  pi.on("resources_discover", (event, ctx) => {
    if (ctx.mode === "tui") chipSkillBlocks(ctx.ui.theme);
    const dirs = ctx.isProjectTrusted() ? worktreeDirectories(event.cwd) : [];
    return { skillPaths: claudeSkills(homedir(), dirs) };
  });
}
