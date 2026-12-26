import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { endCallsWithSession } from "../agents/api.ts";
import { spawnTool } from "./agent.ts";

/**
 * Session module of the orca.pi extension: an agent for the session's
 * model, on a model the user can name. It registers `spawn_agent` in every
 * session that loads the extension, the hub's, an objective's and a plain
 * Pi's alike; a subagent, which loads no extension, never gets it, so no
 * agent starts another. An agent still running when the session ends or the
 * process quits is stopped with it, and none starts after that.
 */
export default function spawnExtension(pi: ExtensionAPI): void {
  const { tool, calls } = spawnTool(pi);
  pi.registerTool(tool);
  endCallsWithSession(pi, calls);
}
