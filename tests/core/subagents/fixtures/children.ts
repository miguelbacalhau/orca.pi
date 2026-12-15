/**
 * Children for the suites of modules that only consume `core/subagents`:
 * they reach the writer and the runner's stand-in adapter through here, and
 * the module itself through its `api.ts`.
 */

import type { TSchema } from "typebox";
import type {
  AgentDefinition,
  SpawnOptions,
  SpawnParent,
  SubagentResult,
  TokenUsage,
} from "../../../../src/core/subagents/api.ts";
import type { SessionStart } from "../../../../src/core/subagents/events.ts";
import {
  createRecording,
  type RecordingWriter,
} from "../../../../src/core/subagents/recording.ts";
import { runSubagent } from "../../../../src/core/subagents/runner.ts";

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
