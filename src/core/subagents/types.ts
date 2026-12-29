import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TokenUsage } from "./events.ts";
import type { Harness } from "./harness/registry.ts";
import type { OutageKind } from "./harness/types.ts";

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
  /** What the child works for, written on its recording's `session.start`. */
  subject?: SpawnSubject;
  /** Built-in tool allowlist; an empty list disables tools. */
  tools?: readonly string[];
  /** Web search and fetch besides `tools`, where the harness has them. */
  web?: boolean;
  /**
   * Run the child without the user's own setup. A pi child never loads
   * discovered extensions either way, except the built-in one that supplies
   * its model's provider: one would open a main recording of its own.
   */
  noExtensions?: boolean;
  /** Trust the selected snapshot for this child only. */
  approve?: boolean;
  /** The harness the child runs on; pi when unset. */
  harness?: Harness;
  model?: string;
  /**
   * The provider `model` is one of, where `model` is pi's `provider/id`: the
   * child looks the id up among that provider's models alone, so no other
   * provider gets the run, whatever else offers a model of that id.
   */
  provider?: string;
  thinking?: ThinkingLevel;
  /**
   * The child runs `model` or fails (`harness/exact.ts`): a launch that names
   * none, or on pi no `provider`, fails before it starts, and one whose reply
   * another model wrote is stopped without an answer. For an agent a user
   * named a model for. One without a shell and without a tool that edits has
   * its grants and no other tool, no skill, no hook of the project's; one
   * that writes has what any agent that writes has.
   */
  exact?: boolean;
  /** An extension of Orca's that a pi child loads, by its file; its tools are in `tools`. */
  extension?: string;
  /**
   * Where every shell the child starts writes its pid (`agentShells`), for a
   * spawner that decides itself what becomes of what they leave running.
   * Without it, that ends with the child.
   */
  shells?: string;
  /**
   * The spawner tells the user itself when the child fails, so a session's
   * failure watch leaves this one to it.
   */
  reportsFailure?: boolean;
  /**
   * The child is the spawning session's alone: no spawn or execution scope
   * that the call happens to run in owns it. A tool call can run in the
   * context of whatever began its turn, a build's step included.
   */
  unowned?: boolean;
}

/** The objective a child works for, with the attempt and phase when it has them. */
export interface SpawnSubject {
  objective?: string;
  attempt?: string;
  phase?: string;
}

/** Outcome of a spawn, as resolved by `SubagentHandle.wait()`. */
export interface SubagentResult {
  status: "completed" | "failed" | "aborted";
  output: string;
  exitCode: number | null;
  errorMessage?: string;
  /** The final reply ended at the most its model may write: `output` is not all of it. */
  cut?: true;
  /**
   * Set on a `failed` run that the network or the provider failed, as its
   * harness knows it: the same run may pass later.
   */
  outage?: OutageKind;
  /** Set on `aborted`: the run's owner killed it, which is a cancellation. */
  abortReason?: "owner";
  /** The tokens the run used, whatever its outcome; absent when unreported. */
  usage?: TokenUsage;
}

/** Caller handle returned by `spawnAgent`. */
export interface SubagentHandle {
  /** The session's id: what a journal stores to refer to its recording. */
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
      outage?: OutageKind;
      abortReason?: "owner";
      usage?: TokenUsage;
    };

/** Caller handle returned by a schema'd `spawnAgent`. */
export interface StructuredSubagentHandle<V> {
  /** The session's id: what a journal stores to refer to its recording. */
  id: string;
  /** The session's JSONL recording. */
  sessionFile: string;
  wait(): Promise<StructuredSubagentResult<V>>;
  kill(): void;
}

/**
 * How one turn of a session ended. `usage` is the session's so far, never
 * the turn's alone. A turn that did not complete ended its session, but for
 * an `outage`, which leaves a session whose harness is still up to go on.
 */
export type SessionTurnResult<V> = StructuredSubagentResult<V> & {
  /**
   * The harness compacted its context during the turn: what the session
   * was told before may now be a summary of it.
   */
  compacted: boolean;
};

/**
 * Caller handle returned by `openAgentSession`: one child that takes its
 * prompts one turn at a time, every answer checked against the one schema
 * the session was opened with.
 */
export interface SubagentSession<V> {
  /** The session's id: what a journal stores to refer to its recording. */
  id: string;
  /** The session's JSONL recording, which holds every turn. */
  sessionFile: string;
  /**
   * The session is over: closed, killed, ended by a turn that failed, or
   * its harness died between two turns. No turn can follow; whoever goes
   * on opens another session.
   */
  readonly ended: boolean;
  /**
   * Runs one turn. Turns do not overlap: one sent while another runs, or
   * after the session ended, comes back `failed`. A turn that fails or is
   * aborted ends the session, but for one that met an `outage`: its
   * conversation, prompt included, takes the next turn. Rejects only when the session's process
   * group could not be ended (`ManualRecovery`): something may still be
   * writing, and nothing may be launched beside it.
   */
  send(prompt: string): Promise<SessionTurnResult<V>>;
  /**
   * Ends the session in order and resolves once its processes are gone.
   * A turn still running is aborted. Rejects only as `send` does.
   */
  close(): Promise<void>;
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
  /** The child's default cwd. */
  cwd: string;
  /**
   * The directory every recording of the repository goes to, resolved by the
   * session layer: never inside a checkout. The child's `<id>.jsonl` is
   * created there.
   */
  logRoot: string;
  /** The spawning session's own recording, which the child names as its parent. */
  recording?: string;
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
