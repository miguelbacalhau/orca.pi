/**
 * The normalized events of a session, whatever harness ran it. An adapter
 * translates its harness's stream into these; the live transcript reducer
 * applies them, and the ones a recording keeps are written to its JSONL
 * file and applied again on replay. Nothing here is a harness's raw event,
 * so nothing a harness says about money can reach a file through one.
 */
import type { SpawnAttribution, ThinkingLevel } from "./types.ts";

/** Token counts, and only those: no price is ever kept. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
}

export interface ToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  /** A JSON object, as the harness parsed it. */
  arguments: Record<string, unknown>;
}

export type ContentBlock = TextBlock | ThinkingBlock | ToolCallBlock;

/** Why a reply ended; `error` and `aborted` are failures. */
export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

/** A complete message. Kept. */
export interface MessageEvent {
  type: "message";
  role: "user" | "assistant";
  /**
   * The reply never ended: this is what had streamed when the session was
   * settled, written then so a replay shows what the live view showed.
   */
  partial?: true;
  /** Text, thinking and tool calls, in the order the reply gave them. */
  content: ContentBlock[];
  stopReason?: StopReason;
  /** What went wrong, when `stopReason` is a failure. */
  error?: string;
  model?: string;
  tokens?: TokenUsage;
}

/** A tool call's final result. Kept. */
export interface ToolResultEvent {
  type: "tool.result";
  callId: string;
  name: string;
  /** Text only: images are never kept. */
  content: TextBlock[];
  details?: unknown;
  isError: boolean;
  /**
   * The tool never finished: this is its last partial result, written when
   * the session was settled.
   */
  partial?: true;
}

/** What a harness says of a context compaction. */
export interface Compaction {
  trigger?: string;
  tokensBefore?: number;
  tokensAfter?: number;
}

/** A diagnostic, an error in full, or a context compaction. Kept. */
export interface NoticeEvent {
  type: "notice";
  level: "stderr" | "error" | "info";
  /** May be empty, for a notice that only reports `tokens`. */
  lines: readonly string[];
  compaction?: Compaction;
  /**
   * Tokens used outside any reply: summarizing for a compaction, a tool's
   * own model calls, usage the harness records on its own. Counted once.
   */
  tokens?: TokenUsage;
}

/** What the harness reports it resolved once it is up. Kept. */
export interface SessionInitEvent {
  type: "session.init";
  model?: string;
  executable?: string;
  version?: string;
  capabilities?: string[];
}

/** An assistant reply began streaming. Live only. */
export interface MessageStartEvent {
  type: "message.start";
  content: ContentBlock[];
  model?: string;
  tokens?: TokenUsage;
}

/**
 * One content block of the streaming reply as it now stands, whole: the
 * adapter accumulates the deltas, so the reducer only replaces. Live only.
 */
export interface MessageDeltaEvent {
  type: "message.delta";
  index: number;
  block: ContentBlock;
  /** The reply's latest cumulative counts, when the harness streams them. */
  tokens?: TokenUsage;
}

/** A tool began executing. Live only. */
export interface ToolStartEvent {
  type: "tool.start";
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

/** A tool's partial result. Live only. */
export interface ToolUpdateEvent {
  type: "tool.update";
  callId: string;
  content: TextBlock[];
  details?: unknown;
}

/** The events a recording keeps. */
export type PersistedEvent =
  | MessageEvent
  | ToolResultEvent
  | NoticeEvent
  | SessionInitEvent;

/** Everything an adapter reports while it runs. */
export type HarnessEvent =
  | PersistedEvent
  | MessageStartEvent
  | MessageDeltaEvent
  | ToolStartEvent
  | ToolUpdateEvent;

export function isPersisted(event: HarnessEvent): event is PersistedEvent {
  return (
    event.type === "message" ||
    event.type === "tool.result" ||
    event.type === "notice" ||
    event.type === "session.init"
  );
}

/** A recording's first record: who the session is. */
export interface SessionStart {
  type: "session.start";
  /** The recording's id. */
  id: string;
  /** The recording of the session that spawned this one. */
  parent?: string;
  harness: string;
  model?: string;
  thinking?: ThinkingLevel;
  /** The agent definition's name. */
  agent: string;
  description: string;
  cwd: string;
  /** The orchestrating run and phase, when a spawn scope claimed the spawn. */
  workflow?: SpawnAttribution;
  /** The objective the session worked for, its attempt and its phase. */
  objective?: string;
  attempt?: string;
  phase?: string;
  /**
   * Set on an interactive session's own recording: the pi session it is an
   * instance of, that session's file, and why the instance started. Several
   * recordings can name one pi session: each reload opens another.
   */
  session?: MainSession;
}

/** The pi session an interactive session's recording belongs to. */
export interface MainSession {
  id: string;
  file?: string;
  /** `startup`, `reload`, `new`, `resume` or `fork`. */
  reason: string;
}

/**
 * What one turn was given. A session of several turns has one of these per
 * turn: the first carries what holds for all of them (instructions, schema,
 * tools), the later ones their prompt.
 */
export interface SessionInput {
  type: "session.input";
  prompt: string;
  /** The instructions supplied on top of the harness's own. */
  instructions?: string;
  /**
   * The repository's instruction files the adapter supplied itself, by real
   * path, where the harness was kept from loading its own.
   */
  instructionFiles?: readonly string[];
  /** The JSON Schema every answer must conform to. */
  schema?: unknown;
  cwd: string;
  /** Built-in tool grants; absent means unrestricted. */
  tools?: readonly string[];
}

/** A recording's last record: how the session ended. */
export interface SessionEnd {
  type: "session.end";
  status: "completed" | "failed" | "aborted";
  exitCode: number | null;
  /** Set on `aborted`: the run's owner killed it. */
  abortReason?: "owner";
  /** Final totals; absent when the harness reported none. */
  tokens?: TokenUsage;
  /** How many turns a multi-turn session took; absent on a one-shot run. */
  turns?: number;
  /** Clipped; the whole error is the `notice` before this record. */
  error?: string;
}

/**
 * What a child used that none of its replies reported, in the shape that tools
 * which count tokens read (`countable` in `recording.ts`). Only the writer of a
 * recording makes one, right before `session.end`; it replays as nothing.
 */
export interface UsageRecord {
  type: "message";
  role: "usage";
}

/** What a recording line carries besides `seq` and `at`. */
export type SessionEvent =
  | SessionStart
  | SessionInput
  | PersistedEvent
  | UsageRecord
  | SessionEnd;

/** One line of a recording. */
export type SessionRecord = SessionEvent & {
  /** The line's position in its recording, from 0. */
  seq: number;
  /** ISO-8601, when the line was written. */
  at: string;
};

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** `value`'s four counts when each is an integer ≥ 0, and nothing else of it. */
export function tokensOf(value: unknown): TokenUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { input, output, cacheRead, cacheWrite } = value as Record<
    string,
    unknown
  >;
  if (!count(input) || !count(output)) return undefined;
  if (!count(cacheRead) || !count(cacheWrite)) return undefined;
  return { input, output, cacheRead, cacheWrite };
}
