/**
 * The contract between the runner and a harness adapter. The runner owns the
 * lifecycle (recording, registration, cancellation, settlement); an adapter
 * only translates one request into a launch on the `ProcessHost` it is
 * handed, reports what the harness streams, and returns what it answered.
 */
import type { TSchema } from "typebox";
import type { HarnessEvent, TokenUsage } from "../events.ts";
import type { ThinkingLevel } from "../types.ts";
import type { ProcessHost } from "./host.ts";

/** One launch, with every choice already resolved by the runner. */
export interface HarnessRequest {
  prompt: string;
  /** The agent definition's instructions; may be blank. */
  systemPrompt: string;
  /** The absolute target worktree, the same one the host is bound to. */
  cwd: string;
  /** Omitted when no source names one: the harness uses its own default. */
  model?: string;
  thinking?: ThinkingLevel;
  /** Built-in tool grants; an empty list means none, absent means unrestricted. */
  tools?: readonly string[];
  /**
   * Run without the user's own setup. A pi child never loads discovered
   * extensions, whatever this says.
   */
  isolated: boolean;
  /** Trust the target worktree for this launch only. */
  approve: boolean;
  /** When set, the answer must be a value conforming to it. */
  schema?: TSchema;
}

export interface HarnessContext {
  /** Every process of the launch starts here, never through a spawn of the adapter's own. */
  host: ProcessHost;
  /**
   * Aborts when the owner cancels: the adapter asks its harness to stop
   * gracefully. The runner terminates the process group regardless.
   */
  signal: AbortSignal;
  /** Reports one normalized event of the session (`../events.ts`). */
  emit(event: HarnessEvent): void;
}

/** A schema request's answer before validation: the value, or why none parsed. */
export type StructuredAnswer = { value: unknown } | { error: string };

/** What the harness answered. A thrown error is a launch that failed instead. */
export interface HarnessOutcome {
  /** Whether the harness itself ended cleanly, by its exit status or protocol. */
  ok: boolean;
  /** The final assistant text, or `""`. */
  output: string;
  /**
   * The harness's own report of a failed run, most often its final reply's
   * error. A failure whatever `ok` says.
   */
  error?: string;
  exitCode: number | null;
  /**
   * The harness's own final totals, when it reports them: they replace the
   * counts summed off the stream.
   */
  tokens?: TokenUsage;
  /** Set for a schema request that ended cleanly; the runner validates it. */
  structured?: StructuredAnswer;
}

export type Availability = { ok: true } | { ok: false; reason: string };

export interface HarnessAdapter {
  /**
   * The models a configuration may pin on this harness. Absent when the
   * spawning session's own model registry lists them, as pi's does.
   */
  models?: readonly string[];
  /**
   * The model a row that pins none runs on. Absent when only the session
   * can say (pi) or the harness has no default a contract could name: such
   * a row then needs an explicit model.
   */
  defaultModel?: string;
  /**
   * The thinking levels the harness accepts. A child inherits the spawning
   * session's level only when it is one of these.
   */
  thinking: readonly ThinkingLevel[];
  /**
   * Whether the harness can be launched at all: its executable, version and
   * packages. Never a login or credential check: the harness owns those.
   */
  available(env: NodeJS.ProcessEnv): Promise<Availability>;
  run(
    request: HarnessRequest,
    context: HarnessContext,
  ): Promise<HarnessOutcome>;
}

export type { HarnessEvent } from "../events.ts";
