import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { projectSkillPaths } from "../../core/subagents/api.ts";
import { endCallsWithSession } from "../agents/api.ts";
import { webResearch } from "../web/api.ts";

/** With one of these an agent does more than read. */
const WRITES = ["bash", "edit", "write"];

/**
 * The one extension of Orca's that an agent of `spawn_agent` on pi loads
 * (`-e`), since pi has no web tool: `web_research`, which its tool list grants
 * where `claude` is signed in, and the project's `.claude/skills`, where the
 * user's own stored decision trusts the project and the agent may do more than
 * read: a skill is the repository's way to have it do more than it was asked.
 * Nothing else of Orca's is for it, `spawn_agent` least of all: it starts no
 * agent of its own.
 */
export default function spawnedChild(pi: ExtensionAPI): void {
  const { tool, calls } = webResearch(pi);
  pi.registerTool(tool);
  endCallsWithSession(pi, calls);
  pi.on("resources_discover", (event, ctx) => ({
    skillPaths:
      ctx.isProjectTrusted() &&
      pi.getActiveTools().some((tool) => WRITES.includes(tool))
        ? projectSkillPaths(event.cwd)
        : [],
  }));
}
