import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { runSubagent } from "./runner.ts";
import type {
  AgentDefinition,
  SpawnOptions,
  StructuredSubagentHandle,
  SubagentHandle,
} from "./types.ts";

export {
  dismissLiveAgent,
  type LiveAgent,
  type LiveListener,
  liveAgent,
  liveAgents,
  pruneLiveAgents,
  retainLiveAgent,
  subscribeLiveAgents,
} from "./live.ts";
export {
  currentExecutionScope,
  withExecutionScope,
  withSpawnScope,
} from "./scope.ts";
export { listAgents } from "./store.ts";
export type {
  TokenUsage,
  Transcript,
  TranscriptEntry,
} from "./transcript.ts";
export type {
  AgentDefinition,
  AgentMetadata,
  SpawnAttribution,
  SpawnOptions,
  SpawnScope,
  StructuredSubagentHandle,
  StructuredSubagentResult,
  SubagentHandle,
  SubagentResult,
  ThinkingLevel,
} from "./types.ts";
export {
  addUsage,
  emptyUsage,
  sumUsage,
  type UsageSummary,
  validUsage,
} from "./usage.ts";
export {
  createTranscriptView,
  type TranscriptView,
  type TranscriptViewOptions,
} from "./view.ts";

/** The spawning session's id; a context without a session manager has none. */
function sessionIdOf(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager?.getSessionId();
  } catch {
    return undefined;
  }
}

/**
 * Spawns a child pi process running `definition` on `opts.prompt` and returns a
 * handle to it.
 *
 * Model and thinking level resolve `opts` → `definition` → the parent session,
 * and are omitted entirely (letting the child use its own defaults) when no
 * source supplies them. The child runs in `opts.cwd`, but its output file and
 * sidecar default to the spawning session's `.pi/subagents/`. `storageRoot`
 * supplies an independent transcript directory.
 *
 * Works in every mode: it never touches `ctx.ui` and has no mode guard.
 *
 * Every spawn is also a `LiveAgent` of the spawning session, with a live
 * transcript of the child's stream, for as long as `live.ts` retains it.
 *
 * With `opts.outputSchema`, the child is instructed to answer in JSON conforming
 * to that schema and the handle is typed accordingly: the awaited result is a
 * union whose `completed` branch carries the parsed, statically typed `value`,
 * while output that does not parse and validate comes back as `failed` with the
 * detail in `errorMessage` and the raw text still on `output`.
 */
export function spawnAgent<T extends TSchema>(
  ctx: ExtensionContext,
  definition: AgentDefinition,
  opts: SpawnOptions & { outputSchema: T },
): StructuredSubagentHandle<Static<T>>;
export function spawnAgent(
  ctx: ExtensionContext,
  definition: AgentDefinition,
  opts: SpawnOptions & { outputSchema?: undefined },
): SubagentHandle;
export function spawnAgent(
  ctx: ExtensionContext,
  definition: AgentDefinition,
  opts: SpawnOptions & { outputSchema?: TSchema },
): SubagentHandle | StructuredSubagentHandle<unknown> {
  const base = {
    definition,
    opts,
    parentCwd: ctx.cwd,
    parentModel: ctx.model
      ? `${ctx.model.provider}/${ctx.model.id}`
      : undefined,
    parentThinking: ctx.thinkingLevel,
    sessionId: sessionIdOf(ctx),
  };
  // Read the schema exactly once: `opts` is caller-supplied, so an accessor that
  // answers differently on a second read must not be able to return a structured
  // handle over a runner that got no schema (and so would never validate).
  const outputSchema = opts.outputSchema;
  // Each branch matches one runner overload, so the static promise is delegated
  // rather than re-asserted: api.ts holds no casts.
  return outputSchema !== undefined
    ? runSubagent({ ...base, outputSchema })
    : runSubagent(base);
}
