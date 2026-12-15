import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TokenUsage } from "./events.ts";
import type { Harness } from "./harness/registry.ts";

/**
 * Thinking level accepted by a child pi process (`--thinking`), derived from the
 * public `ExtensionContext` so no deep import into pi's internals is needed.
 */
export type ThinkingLevel = NonNullable<ExtensionContext["thinkingLevel"]>;

/** A subagent, defined as a plain module-level object and imported by consumers. */
export interface AgentDefinition {
  name: string;
  description: string;
  systemPrompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  /** The agent's own tool allowlist, used when a spawn names none. */
  tools?: readonly string[];
  /** Whether the agent always runs without extensions, whatever a spawn asks. */
  noExtensions?: boolean;
}

/** Per-spawn parameters; `cwd` defaults to the spawning session's `ctx.cwd`. */
export interface SpawnOptions {
  prompt: string;
  cwd?: string;
  /** Explicit recording directory, independent of the child's working directory. */
  storageRoot?: string;
  /** Built-in tool allowlist; an empty list disables tools. */
  tools?: readonly string[];
  /**
   * Disable discovered extensions in isolated stage agents, except the
   * built-in one that supplies the child's model's provider.
   */
  noExtensions?: boolean;
  /** Trust the selected snapshot for this child only. */
  approve?: boolean;
  /** The harness the child runs on; pi when unset. */
  harness?: Harness;
  model?: string;
  thinking?: ThinkingLevel;
  /**
   * The spawner tells the user itself when the child fails, so a session's
   * failure watch leaves this one to it.
   */
  reportsFailure?: boolean;
}

/** Outcome of a spawn, as resolved by `SubagentHandle.wait()`. */
export interface SubagentResult {
  status: "completed" | "failed" | "aborted";
  output: string;
  exitCode: number | null;
  errorMessage?: string;
  /** Set on `aborted`: the run's owner killed it, which is a cancellation. */
  abortReason?: "owner";
  /** The tokens the run used, whatever its outcome; absent when unreported. */
  usage?: TokenUsage;
}

/** Caller handle returned by `spawnAgent`. */
export interface SubagentHandle {
  id: string;
  /** The session's JSONL recording. */
  sessionFile: string;
  wait(): Promise<SubagentResult>;
  kill(): void;
}

/**
 * Outcome of a schema'd spawn, as resolved by `StructuredSubagentHandle.wait()`.
 *
 * The union is discriminated on `status`: `value` exists only on the completed
 * branch and is required there, so narrowing yields the parsed value with no
 * assertion, and a failed result structurally cannot carry one.
 */
export type StructuredSubagentResult<V> =
  | {
      status: "completed";
      output: string;
      exitCode: number | null;
      errorMessage?: string;
      usage?: TokenUsage;
      value: V;
    }
  | {
      status: "failed" | "aborted";
      output: string;
      exitCode: number | null;
      errorMessage?: string;
      abortReason?: "owner";
      usage?: TokenUsage;
    };

/** Caller handle returned by a schema'd `spawnAgent`. */
export interface StructuredSubagentHandle<V> {
  id: string;
  /** The session's JSONL recording. */
  sessionFile: string;
  wait(): Promise<StructuredSubagentResult<V>>;
  kill(): void;
}

/** What a spawn scope stamps onto a recording: which run and phase it belongs to. */
export interface SpawnAttribution {
  runId: string;
  phase: string;
}

/**
 * What a spawn inherits from whoever spawns it: plain data, so a library can
 * spawn without a session. `session/agents`' `spawnOptions(ctx)` reads it off
 * a pi context.
 */
export interface SpawnParent {
  /** The child's default cwd, and where its recording is stored. */
  cwd: string;
  /** `provider/id`, used when neither the call nor the definition names one. */
  model?: string;
  /** Used when neither the call nor the definition sets one. */
  thinking?: ThinkingLevel;
  /** Recorded on the live agent, so the spawning session can find it again. */
  sessionId?: string;
}

/**
 * An orchestrating run's claim on every spawn made inside `withSpawnScope`.
 * `onSpawn` is called synchronously for each `spawnAgent` inside the scope,
 * right before the handle is returned to the caller, so the run can journal
 * the spawn and keep the handle for a later `kill()`.
 */
export interface SpawnScope extends SpawnAttribution {
  onSpawn(
    handle: SubagentHandle | StructuredSubagentHandle<unknown>,
    definition: AgentDefinition,
  ): void;
}
