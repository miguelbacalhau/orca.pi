import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { endCallsWithSession } from "../agents/api.ts";
import { type SpawnDeps, spawnTool } from "./agent.ts";
import { registerSpawnedAnswer } from "./render.ts";

/**
 * Session module of the orca.pi extension: agents for the session's model,
 * on any task and on a model the user can name. It registers `spawn_agent`
 * and `spawned_agents` in every session that loads the extension, the hub's,
 * an objective's and a plain Pi's alike; a subagent never gets them, so no
 * agent starts another. An agent still running when the session ends or the
 * process quits is stopped with it, and none starts after that.
 */
export default function spawnExtension(
  pi: ExtensionAPI,
  overrides: Partial<SpawnDeps> = {},
): void {
  const { tool, list, calls } = spawnTool(pi, overrides);
  pi.registerTool(tool);
  pi.registerTool(list);
  registerSpawnedAnswer(pi);
  endCallsWithSession(pi, calls);
}
