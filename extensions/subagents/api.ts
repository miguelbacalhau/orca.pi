import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runSubagent } from "./runner.ts";
import type { AgentDefinition, SpawnOptions, SubagentHandle } from "./types.ts";

export type {
  AgentDefinition,
  AgentMetadata,
  SpawnOptions,
  SubagentHandle,
  SubagentResult,
  ThinkingLevel,
} from "./types.ts";

/**
 * Spawns a child pi process running `definition` on `opts.prompt` and returns a
 * handle to it.
 *
 * Model and thinking level resolve `opts` → `definition` → the parent session,
 * and are omitted entirely (letting the child use its own defaults) when no
 * source supplies them. The child runs in `opts.cwd`, but its output file and
 * sidecar always land under the spawning session's `.pi/subagents/`, so one
 * project directory stays the single record of what ran.
 *
 * Works in every mode: it never touches `ctx.ui` and has no mode guard.
 */
export function spawnAgent(
  ctx: ExtensionContext,
  definition: AgentDefinition,
  opts: SpawnOptions,
): SubagentHandle {
  return runSubagent({
    definition,
    opts,
    parentCwd: ctx.cwd,
    parentModel: ctx.model
      ? `${ctx.model.provider}/${ctx.model.id}`
      : undefined,
    parentThinking: ctx.thinkingLevel,
  });
}
