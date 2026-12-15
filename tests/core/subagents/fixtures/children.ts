/**
 * Children for the suites of modules that only consume `core/subagents`:
 * they reach the writer and the runner's stand-in adapter through here, and
 * the module itself through its `api.ts`.
 */

import type { Static, TSchema } from "typebox";
import type {
  AgentDefinition,
  SpawnOptions,
  SpawnParent,
  SubagentResult,
  SubagentSession,
  TokenUsage,
} from "../../../../src/core/subagents/api.ts";
import type { SessionStart } from "../../../../src/core/subagents/events.ts";
import {
  type HostSystem,
  injectedSystem,
} from "../../../../src/core/subagents/harness/host.ts";
import {
  createRecording,
  type RecordingWriter,
} from "../../../../src/core/subagents/recording.ts";
import {
  openSubagentSession,
  runSubagent,
  type SpawnFn,
} from "../../../../src/core/subagents/runner.ts";

/** A child's recording under `logRoot`, open until the caller ends it. */
export function recordChild(
  logRoot: string,
  start: Partial<Omit<SessionStart, "type" | "id">> & { agent: string },
): RecordingWriter {
  return createRecording(logRoot, {
    harness: "pi",
    description: "",
    cwd: "/",
    ...start,
  });
}

/** What a scripted child answers, once `until` settles. */
export interface Scripted {
  /** The structured answer of a schema'd spawn. */
  value?: unknown;
  output?: string;
  tokens?: TokenUsage;
  /** The child stays running until this settles. */
  until?: Promise<unknown>;
}

export interface ScriptedHandle {
  id: string;
  sessionFile: string;
  wait(): Promise<SubagentResult & { value?: unknown }>;
}

/**
 * `spawnAgent` with the process stood in for: the same reading of the parent
 * the api does, on an adapter that answers what `script` says. Everything
 * else — the recording, its parent and subject, the spawn scope, the live
 * agent — is the runner's own.
 */
export function spawnScripted(
  parent: SpawnParent,
  definition: AgentDefinition,
  opts: SpawnOptions & { outputSchema?: TSchema },
  script: Scripted = {},
): ScriptedHandle {
  const { outputSchema, ...rest } = opts;
  const config = {
    definition,
    opts: rest,
    parentCwd: parent.cwd,
    logRoot: parent.logRoot,
    parentRecording: parent.recording,
    parentModel: parent.model,
    parentThinking: parent.thinking,
    sessionId: parent.sessionId,
  };
  const deps = {
    adapter: {
      available: async () => ({ ok: true }) as const,
      thinking: [],
      run: async () => {
        await script.until;
        return {
          ok: true,
          output:
            script.output ??
            (script.value === undefined ? "" : JSON.stringify(script.value)),
          exitCode: 0,
          ...(script.tokens === undefined ? {} : { tokens: script.tokens }),
          ...(outputSchema === undefined
            ? {}
            : { structured: { value: script.value } }),
        };
      },
    },
  };
  return outputSchema === undefined
    ? runSubagent(config, deps)
    : runSubagent({ ...config, outputSchema }, deps);
}

/**
 * What stands in for a scripted session's processes: a spawn alone, or the
 * whole operating-system side, for a suite that also decides whether a
 * process group goes.
 */
export type ScriptedProcesses = SpawnFn | HostSystem;

/**
 * `openAgentSession` with the process stood in for: the same reading of the
 * parent the api does, on the registered adapter of the session's harness,
 * whose child is whatever `processes` makes up (`rpc.ts` scripts a pi one).
 * The recording, the turns and the lifecycle are the runner's own.
 */
export function openScripted<T extends TSchema>(
  parent: SpawnParent,
  definition: AgentDefinition,
  opts: Omit<SpawnOptions, "prompt"> & { outputSchema: T },
  processes: ScriptedProcesses,
): SubagentSession<Static<T>> {
  const { outputSchema, ...rest } = opts;
  return openSubagentSession(
    {
      definition,
      opts: rest,
      parentCwd: parent.cwd,
      logRoot: parent.logRoot,
      parentRecording: parent.recording,
      parentModel: parent.model,
      parentThinking: parent.thinking,
      sessionId: parent.sessionId,
      outputSchema,
    },
    typeof processes === "function"
      ? { spawn: processes }
      : { system: processes },
  );
}

/**
 * A system around `spawn` whose process groups never go: every wait for
 * one fails with `error`, as when a child survived its SIGKILL.
 */
export function stuckSystem(spawn: SpawnFn, error: Error): HostSystem {
  return {
    ...injectedSystem(spawn),
    stopped: async () => {
      throw error;
    },
  };
}
