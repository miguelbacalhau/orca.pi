import type { Static, TSchema } from "typebox";
import { openSubagentSession, runSubagent } from "./runner.ts";
import type {
  AgentDefinition,
  SpawnOptions,
  SpawnParent,
  StructuredSubagentHandle,
  SubagentHandle,
  SubagentSession,
} from "./types.ts";

export { liveActivity } from "./activity.ts";
export type {
  MainSession,
  SessionEvent,
  SessionRecord,
  TokenUsage,
} from "./events.ts";
export {
  type ClaudeDeps,
  type ClaudeQuery,
  type ClaudeSdk,
  type ClaudeSpawnOptions,
  ClaudeUnavailable,
  prepareClaude,
  spawnClaude,
  thinkingOptions as claudeThinking,
} from "./harness/claude.ts";
export {
  projectSkillPaths,
  worktreeDirectories,
} from "./harness/claude-project.ts";
export {
  createProcessHost,
  type HostSystem,
  hostSystem,
  LaunchCancelled,
  type OwnedHost,
} from "./harness/host.ts";
export { createJsonlReader } from "./harness/jsonl.ts";
export { piOutage } from "./harness/outage.ts";
export { findOnPath } from "./harness/path.ts";
export {
  DEFAULT_HARNESS,
  type Harness,
  harnessAdapter,
  harnesses,
  isHarness,
} from "./harness/registry.ts";
export type {
  Availability,
  HarnessAdapter,
} from "./harness/types.ts";
export {
  acknowledgeLiveAgent,
  dismissLiveAgent,
  type LiveAgent,
  type LiveListener,
  liveAgent,
  liveAgents,
  pruneLiveAgents,
  retainLiveAgent,
  SETTLED_KEPT,
  seeLiveAgent,
  subscribeLiveAgents,
} from "./live.ts";
export {
  type LogRootInput,
  repositoryName,
  repositoryPlace,
  resolveLogRoot,
} from "./log-root.ts";
export {
  type MainRecording,
  type MainRecordingStart,
  openMainRecording,
} from "./main.ts";
export {
  type FollowedRecording,
  followRecording,
  listRecordings,
  type RecordedActivity,
  type RecordingSummary,
  type ReplayedSession,
  readRecording,
  readRecordings,
  recordingFile,
  recordingsSignature,
  replayRecording,
} from "./recording.ts";
export { withSpawnScope } from "./scope.ts";
export {
  capText,
  type ToolResult,
  type Transcript,
  type TranscriptEntry,
} from "./transcript.ts";
export type {
  AgentDefinition,
  SessionTurnResult,
  SpawnAttribution,
  SpawnOptions,
  SpawnParent,
  SpawnScope,
  SpawnSubject,
  StructuredSubagentHandle,
  StructuredSubagentResult,
  SubagentHandle,
  SubagentResult,
  SubagentSession,
  ThinkingLevel,
} from "./types.ts";
export {
  addUsage,
  emptyUsage,
  formatCount,
  formatUsage,
  sumUsage,
  type UsageSummary,
  validUsage,
} from "./usage.ts";
export {
  createTranscriptView,
  type OwnEntry,
  type ToolRenderers,
  type TranscriptSource,
  type TranscriptView,
  type TranscriptViewOptions,
} from "./view.ts";

/**
 * Spawns a child running `definition` on `opts.prompt` and returns a handle
 * to it. The child runs on `opts.harness`, one of the adapters registered
 * under `harness/` (`harnesses`), and on pi when none is named. Every
 * harness goes through the same runner and process host: the handle is
 * returned before the child starts, a `kill()` before that keeps it from
 * ever starting, and the result settles only once the child's whole process
 * group is gone.
 *
 * Model and thinking level resolve `opts` → `definition` → `parent`, and are
 * omitted entirely (letting the child use its own defaults) when no source
 * supplies them. Only a pi child inherits the parent's model. The child runs
 * in `opts.cwd`, but its recording, one `<id>.jsonl` of normalized events,
 * goes to `parent.logRoot`, the one directory every session of the
 * repository records into, and names `parent.recording` as its parent. A
 * journal refers to it by the handle's `id`. `parent` is plain data — a
 * session hands over its own with `session/agents`' `spawnOptions(ctx)` — so
 * this works in every mode and needs no UI.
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
  parent: SpawnParent,
  definition: AgentDefinition,
  opts: SpawnOptions & { outputSchema: T },
): StructuredSubagentHandle<Static<T>>;
export function spawnAgent(
  parent: SpawnParent,
  definition: AgentDefinition,
  opts: SpawnOptions & { outputSchema?: undefined },
): SubagentHandle;
export function spawnAgent(
  parent: SpawnParent,
  definition: AgentDefinition,
  opts: SpawnOptions & { outputSchema?: TSchema },
): SubagentHandle | StructuredSubagentHandle<unknown> {
  const base = {
    definition,
    opts,
    parentCwd: parent.cwd,
    logRoot: parent.logRoot,
    parentRecording: parent.recording,
    parentModel: parent.model,
    parentThinking: parent.thinking,
    sessionId: parent.sessionId,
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

/**
 * Opens a child running `definition` that takes its prompts one turn at a
 * time: `send(prompt)` runs a turn and resolves with its answer, validated
 * against `opts.outputSchema`, the one schema the session has for all its
 * turns; `close()` ends it. Everything else is `spawnAgent`'s: the harness,
 * model and thinking level resolve the same way, the session is one
 * `LiveAgent`, and it is journaled once, through the spawn scope, when it
 * opens.
 *
 * One recording holds the whole session: a `session.input` per turn, and
 * `session.end` only once the session is closed or killed, or a turn failed.
 * A turn that fails ends the session; whoever wants to go on opens another.
 * One that met an `outage` does not, unless its harness is gone too.
 *
 * The session belongs to the execution scope it is opened in, which kills it
 * when cancelled and closes it when drained. Open it in the scope that lives
 * as long as the session should: a step's scope ends with the step.
 */
export function openAgentSession<T extends TSchema>(
  parent: SpawnParent,
  definition: AgentDefinition,
  opts: Omit<SpawnOptions, "prompt"> & { outputSchema: T },
): SubagentSession<Static<T>> {
  const { outputSchema, ...rest } = opts;
  return openSubagentSession({
    definition,
    opts: rest,
    parentCwd: parent.cwd,
    logRoot: parent.logRoot,
    parentRecording: parent.recording,
    parentModel: parent.model,
    parentThinking: parent.thinking,
    sessionId: parent.sessionId,
    outputSchema,
  });
}
