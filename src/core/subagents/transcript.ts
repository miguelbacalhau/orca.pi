import type {
  ContentBlock,
  HarnessEvent,
  MessageEvent,
  SessionInput,
  StopReason,
  TextBlock,
  TokenUsage,
  ToolCallBlock,
  ToolResultEvent,
} from "./events.ts";

export type { TokenUsage } from "./events.ts";

/**
 * An in-memory transcript of one session's normalized events (`events.ts`),
 * live or replayed from its recording: the prompt, each assistant reply, and
 * one entry per tool call carrying its arguments and result. It is a pure
 * reducer with no TUI dependency; `view.ts` maps it onto pi's components.
 *
 * Every entry carries a `rev` that moves on each change to it, and the
 * transcript's `rev` is the newest of them, so a renderer that coalesces
 * frames can replay exactly the entries that moved since it last looked.
 */
export interface EntryBase {
  id: number;
  rev: number;
}

/** A tool's result as the chat components take it; images never kept. */
export interface ToolResult {
  content: TextBlock[];
  details?: unknown;
  isError: boolean;
  /** How long the call took, when that is known. */
  durationMs?: number;
}

export type TranscriptEntry = EntryBase &
  (
    | {
        kind: "user";
        /** Capped; `bytes` and `lines` describe the original. */
        text: string;
        bytes: number;
        lines: number;
      }
    | { kind: "assistant"; message: AssistantReply; streaming: boolean }
    | {
        kind: "tool";
        callId: string;
        name: string;
        args: unknown;
        argsComplete: boolean;
        started: boolean;
        result?: ToolResult;
        /** The result is a streaming partial, not the final one. */
        partial: boolean;
        /** Why the call never finished, when the agent ended first. */
        interrupted?: string;
      }
    | { kind: "notice"; level: "stderr" | "error" | "info"; text: string }
  );

/** An assistant reply as retained: its blocks and how it ended. */
export interface AssistantReply {
  content: ContentBlock[];
  stopReason?: StopReason;
  error?: string;
  model?: string;
}

export type UserEntry = Extract<TranscriptEntry, { kind: "user" }>;
export type AssistantEntry = Extract<TranscriptEntry, { kind: "assistant" }>;
export type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;
export type NoticeEntry = Extract<TranscriptEntry, { kind: "notice" }>;

export interface Transcript {
  readonly entries: readonly TranscriptEntry[];
  /** The newest entry `rev`; a cheap "anything changed?" check. */
  readonly rev: number;
  /**
   * Settled assistant totals plus the streaming message's latest, until the
   * session ends with the harness's own totals, which then replace them.
   */
  readonly usage: TokenUsage;
  /** Whether any count was ever reported; false leaves `usage` at zero. */
  readonly usageReported: boolean;
  /** Retained payload estimate, in UTF-16 code units, for the budget. */
  readonly bytes: number;
}

/** How a run ended, as the runner settles it. */
export interface TranscriptOutcome {
  status: "completed" | "failed" | "aborted";
  errorMessage?: string;
  /** Authoritative final totals, when the harness or the recording has them. */
  tokens?: TokenUsage;
}

export interface TranscriptReducer {
  readonly transcript: Transcript;
  /**
   * Applies one normalized event, or a turn's `session.input`; false when
   * it changed nothing.
   */
  apply(event: HarnessEvent | SessionInput): boolean;
  /** Records stderr lines, or an error the run survived, as a notice. */
  notice(level: "stderr" | "error" | "info", lines: readonly string[]): void;
  /**
   * What is unfinished right now, as records: the reply still streaming and
   * each tool's last partial result. A recording that takes them before
   * `session.end` replays to what `finalize` leaves here.
   */
  unfinished(): (MessageEvent | ToolResultEvent)[];
  /**
   * Closes the transcript for good: nothing streams, pending tools are
   * interrupted, and the final error, if any, becomes a notice. A killed
   * child need not have emitted its closing events, so every terminal path
   * of the runner calls this.
   */
  finalize(outcome: TranscriptOutcome): void;
}

/** Each text block kept in a tool result or partial. */
export const TEXT_CAP = 32 * 1024;
/** A user prompt's retained text. */
export const PROMPT_CAP = 32 * 1024;
/** Tool-call arguments, as JSON. */
export const ARGS_CAP = 16 * 1024;
/** `details` of a tool without a whitelist. */
export const DETAILS_CAP = 4 * 1024;
/** Notice lines kept across the whole transcript. */
export const NOTICE_LINES = 200;
/** Past this, the oldest settled tool results are stubbed. */
export const TRANSCRIPT_BUDGET = 4 * 1024 * 1024;

/** Built-ins whose `details` is only truncation bookkeeping worth keeping. */
const TRUNCATING_TOOLS = new Set(["bash", "read", "grep", "find", "ls"]);

/** Tools whose output matters most at its end. */
const TAIL_TOOLS = new Set(["bash"]);

const EMPTY_USAGE: TokenUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

function kb(size: number): string {
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

/** `text` within `cap`, cut at its head or tail with a marker saying so. */
export function capText(text: string, cap: number, keep: "head" | "tail") {
  if (text.length <= cap) return text;
  const marker = `[truncated, ${kb(text.length)} total]`;
  // The marker counts against the cap, so a capped text is within it and
  // capping it again, as a replay of a snapshot does, changes nothing.
  const room = Math.max(0, cap - marker.length - 3);
  return keep === "head"
    ? `${text.slice(0, room)}\n… ${marker}`
    : `… ${marker}\n${text.slice(text.length - room)}`;
}

function jsonLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Every string in `value` longer than `limit`, cut to it. */
function clipStrings(value: unknown, limit: number): unknown {
  if (typeof value === "string")
    return value.length > limit
      ? `${value.slice(0, limit)}… [truncated]`
      : value;
  if (Array.isArray(value))
    return value.map((item) => clipStrings(item, limit));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        clipStrings(item, limit),
      ]),
    );
  }
  return value;
}

/**
 * Arguments within `ARGS_CAP` of JSON. Long strings are shortened first, so
 * short fields a renderer keys on (`path`, `command`) survive; arguments
 * that still do not fit are replaced by a note of their size.
 */
export function capArgs(args: unknown): unknown {
  const size = jsonLength(args);
  if (size <= ARGS_CAP) return args;
  for (const limit of [4096, 1024, 256]) {
    const clipped = clipStrings(args, limit);
    if (jsonLength(clipped) <= ARGS_CAP) return clipped;
  }
  return { "[arguments dropped]": kb(size) };
}

/** The `details` worth keeping for `tool`; undefined drops them. */
export function capDetails(tool: string, details: unknown): unknown {
  if (typeof details !== "object" || details === null) return undefined;
  const record = details as Record<string, unknown>;
  if (tool === "edit") {
    const kept: Record<string, unknown> = {};
    if (typeof record.diff === "string")
      kept.diff = capText(record.diff, TEXT_CAP, "head");
    if (typeof record.firstChangedLine === "number")
      kept.firstChangedLine = record.firstChangedLine;
    return kept;
  }
  if (TRUNCATING_TOOLS.has(tool)) {
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key === "truncation" && typeof value === "object" && value) {
        // The truncated output is already the result's text; keep the flags.
        const { content: _content, ...flags } = value as Record<
          string,
          unknown
        >;
        kept.truncation = flags;
      } else if (typeof value !== "object" || value === null) {
        kept[key] = value;
      }
    }
    return kept;
  }
  return jsonLength(details) <= DETAILS_CAP ? details : undefined;
}

/** A result as retained: text blocks capped, images dropped, details whitelisted. */
export function capResult(
  tool: string,
  result: unknown,
  isError: boolean,
): ToolResult {
  const { content, details } =
    typeof result === "object" && result !== null
      ? (result as { content?: unknown; details?: unknown })
      : {};
  const keep = TAIL_TOOLS.has(tool) ? "tail" : "head";
  const text: TextBlock[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        text.push({
          type: "text",
          text: capText((block as TextBlock).text, TEXT_CAP, keep),
        });
      }
    }
  }
  const kept = capDetails(tool, details);
  return kept === undefined
    ? { content: text, isError }
    : { content: text, details: kept, isError };
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

function entrySize(entry: TranscriptEntry): number {
  switch (entry.kind) {
    case "user":
    case "notice":
      return entry.text.length;
    case "assistant":
      return entry.message.content.reduce((sum, block) => {
        if (block.type === "text") return sum + block.text.length;
        if (block.type === "thinking") return sum + block.thinking.length;
        return sum + jsonLength(block.arguments);
      }, 0);
    case "tool": {
      let size = jsonLength(entry.args);
      if (entry.result !== undefined) {
        for (const block of entry.result.content) size += block.text.length;
        if (entry.result.details !== undefined)
          size += jsonLength(entry.result.details);
      }
      return size;
    }
  }
}

/**
 * The reducer for one session. `id` names its recording, which a result
 * dropped for the budget points at.
 */
export function createTranscript(options: { id: string }): TranscriptReducer {
  const entries: TranscriptEntry[] = [];
  const sizes = new Map<number, number>();
  const tools = new Map<string, ToolEntry>();
  /** The arguments object each entry last took, so an unchanged one is skipped. */
  const seenArgs = new Map<string, unknown>();
  let nextId = 1;
  let rev = 0;
  let bytes = 0;
  let settledUsage = EMPTY_USAGE;
  let streamingUsage = EMPTY_USAGE;
  let streaming: AssistantEntry | undefined;
  let finalUsage: TokenUsage | undefined;
  let reported = false;
  let noticeLines = 0;
  let finalized = false;

  const transcript = {
    entries,
    get rev() {
      return rev;
    },
    get usage() {
      return finalUsage ?? addUsage(settledUsage, streamingUsage);
    },
    get usageReported() {
      return reported;
    },
    get bytes() {
      return bytes;
    },
  } satisfies Transcript;

  function touch(entry: TranscriptEntry): void {
    entry.rev = ++rev;
    const size = entrySize(entry);
    bytes += size - (sizes.get(entry.id) ?? 0);
    sizes.set(entry.id, size);
  }

  function push<E extends TranscriptEntry>(entry: Omit<E, "id" | "rev">): E {
    const full = { ...entry, id: nextId++, rev: 0 } as E;
    entries.push(full);
    touch(full);
    return full;
  }

  /** Stubs the oldest settled results until the transcript fits its budget. */
  function enforceBudget(): void {
    if (bytes <= TRANSCRIPT_BUDGET) return;
    for (const entry of entries) {
      if (bytes <= TRANSCRIPT_BUDGET) return;
      if (entry.kind !== "tool" || entry.result === undefined) continue;
      if (entry.partial) continue;
      const stub = `[payload dropped — see ${options.id}.jsonl]`;
      if (entry.result.content[0]?.text === stub) continue;
      entry.result = {
        content: [{ type: "text", text: stub }],
        isError: entry.result.isError,
      };
      touch(entry);
    }
  }

  function toolEntry(call: ToolCallBlock): ToolEntry {
    let entry = tools.get(call.id);
    if (entry === undefined) {
      entry = push<ToolEntry>({
        kind: "tool",
        callId: call.id,
        name: call.name,
        args: capArgs(call.arguments ?? {}),
        argsComplete: false,
        started: false,
        partial: false,
      });
      tools.set(call.id, entry);
    }
    return entry;
  }

  /** Every tool call in `message` has its entry, arguments current. */
  function syncToolCalls(message: AssistantReply): void {
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const entry = toolEntry(block);
      if (entry.argsComplete || seenArgs.get(block.id) === block.arguments)
        continue;
      seenArgs.set(block.id, block.arguments);
      entry.args = capArgs(block.arguments ?? {});
      touch(entry);
    }
  }

  /** The counts an event carries, noted as reported. */
  function counted(tokens: TokenUsage | undefined): TokenUsage {
    if (tokens === undefined) return EMPTY_USAGE;
    reported = true;
    return tokens;
  }

  /**
   * A new entry's position: before the reply still streaming and the tool
   * entries it opened, so the transcript reads in the order its recording
   * is written, where a reply lands whole only once it has ended.
   */
  function beforeStreaming<E extends TranscriptEntry>(
    entry: Omit<E, "id" | "rev">,
  ): E {
    const at = streaming === undefined ? -1 : entries.indexOf(streaming);
    if (at < 0) return push<E>(entry);
    const full = { ...entry, id: nextId++, rev: 0 } as E;
    entries.splice(at, 0, full);
    touch(full);
    return full;
  }

  function openAssistant(
    event: Extract<HarnessEvent, { type: "message.start" }>,
  ): void {
    closeStreaming();
    streaming = push<AssistantEntry>({
      kind: "assistant",
      message: {
        // A copy: deltas replace its blocks, and the event is not ours.
        content: [...event.content],
        ...(event.model === undefined ? {} : { model: event.model }),
      },
      streaming: true,
    });
    streamingUsage = counted(event.tokens);
    syncToolCalls(streaming.message);
  }

  function closeStreaming(): void {
    if (streaming === undefined) return;
    streaming.streaming = false;
    touch(streaming);
    streaming = undefined;
    settledUsage = addUsage(settledUsage, streamingUsage);
    streamingUsage = EMPTY_USAGE;
  }

  function endAssistant(event: MessageEvent): void {
    const message: AssistantReply = {
      content: event.content,
      ...(event.stopReason === undefined
        ? {}
        : { stopReason: event.stopReason }),
      ...(event.error === undefined ? {} : { error: event.error }),
      ...(event.model === undefined ? {} : { model: event.model }),
    };
    const entry =
      streaming ??
      push<AssistantEntry>({ kind: "assistant", message, streaming: true });
    entry.message = message;
    entry.streaming = false;
    touch(entry);
    streaming = undefined;
    streamingUsage = EMPTY_USAGE;
    settledUsage = addUsage(settledUsage, counted(event.tokens));
    syncToolCalls(message);
    const failed =
      message.stopReason === "error" || message.stopReason === "aborted";
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const tool = tools.get(block.id);
      if (tool === undefined) continue;
      if (failed) {
        // As pi's chat does: a call the reply never finished carries the
        // reply's error as its result.
        if (tool.result === undefined || tool.partial) {
          tool.result = {
            content: [
              {
                type: "text",
                text: message.error || `Request ${message.stopReason}`,
              },
            ],
            isError: true,
          };
          tool.partial = false;
          touch(tool);
        }
      } else if (!tool.argsComplete) {
        tool.args = capArgs(block.arguments ?? {});
        tool.argsComplete = true;
        touch(tool);
      }
    }
  }

  function applyDelta(
    event: Extract<HarnessEvent, { type: "message.delta" }>,
  ): boolean {
    const entry = streaming;
    if (entry === undefined || event.index < 0) return false;
    // A block past the end would leave a hole before it.
    if (event.index > entry.message.content.length) return false;
    if (event.tokens !== undefined) streamingUsage = counted(event.tokens);
    entry.message.content[event.index] = event.block;
    touch(entry);
    syncToolCalls(entry.message);
    return true;
  }

  function userEntry(text: string): void {
    push<UserEntry>({
      kind: "user",
      text: capText(text, PROMPT_CAP, "head"),
      bytes: Buffer.byteLength(text, "utf8"),
      lines: text === "" ? 0 : text.split("\n").length,
    });
  }

  function interruptPending(reason: string): void {
    for (const tool of tools.values()) {
      if (tool.interrupted !== undefined) continue;
      if (tool.result !== undefined && !tool.partial) continue;
      tool.interrupted = reason;
      // Started or not, it is over: a replay cannot tell the two apart.
      tool.started = true;
      touch(tool);
    }
  }

  function notice(
    level: "stderr" | "error" | "info",
    lines: readonly string[],
  ): void {
    if (lines.length === 0) return;
    const at = streaming === undefined ? -1 : entries.indexOf(streaming);
    const last = at < 0 ? entries.at(-1) : entries[at - 1];
    if (level === "stderr" && last?.kind === "notice" && last.level === level) {
      last.text = `${last.text}\n${lines.join("\n")}`;
      touch(last);
    } else {
      beforeStreaming<NoticeEntry>({
        kind: "notice",
        level,
        text: lines.join("\n"),
      });
    }
    noticeLines += lines.length;
    // Oldest notice lines go first, whichever entry holds them.
    for (const entry of entries) {
      if (noticeLines <= NOTICE_LINES) break;
      if (entry.kind !== "notice" || entry.text === "") continue;
      const held = entry.text.split("\n");
      const drop = Math.min(held.length, noticeLines - NOTICE_LINES);
      entry.text = held.slice(drop).join("\n");
      noticeLines -= drop;
      touch(entry);
    }
  }

  function apply(event: HarnessEvent | SessionInput): boolean {
    if (finalized) return false;
    switch (event.type) {
      case "session.input":
        closeStreaming();
        userEntry(event.prompt);
        break;
      case "message.start":
        openAssistant(event);
        break;
      case "message.delta":
        if (!applyDelta(event)) return false;
        break;
      case "message": {
        if (event.role === "assistant" && event.partial) {
          // What had streamed when the session was settled: opened and
          // closed at once, never ended.
          openAssistant({
            type: "message.start",
            content: event.content,
            ...(event.model === undefined ? {} : { model: event.model }),
          });
          closeStreaming();
          break;
        }
        if (event.role === "assistant") {
          endAssistant(event);
          break;
        }
        closeStreaming();
        userEntry(
          event.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n"),
        );
        break;
      }
      case "tool.start": {
        const entry = toolEntry({
          type: "toolCall",
          id: event.callId,
          name: event.name,
          arguments: event.args,
        });
        entry.started = true;
        touch(entry);
        break;
      }
      case "tool.update":
      case "tool.result": {
        const entry = tools.get(event.callId);
        if (entry === undefined) return false;
        const final = event.type === "tool.result" && !event.partial;
        entry.result = capResult(
          entry.name,
          event,
          final ? event.isError : false,
        );
        entry.partial = !final;
        entry.started = true;
        touch(entry);
        break;
      }
      case "notice":
        if (event.tokens !== undefined)
          settledUsage = addUsage(settledUsage, counted(event.tokens));
        if (event.lines.length === 0) return event.tokens !== undefined;
        notice(event.level, event.lines);
        break;
      default:
        // `session.init`, and anything newer than this reducer.
        return false;
    }
    enforceBudget();
    return true;
  }

  return {
    transcript,
    apply,
    notice(level, lines) {
      if (finalized) return;
      notice(level, lines);
      enforceBudget();
    },
    unfinished() {
      if (finalized) return [];
      const events: (MessageEvent | ToolResultEvent)[] = [];
      if (streaming !== undefined)
        events.push({
          type: "message",
          role: "assistant",
          partial: true,
          content: [...streaming.message.content],
          ...(streaming.message.model === undefined
            ? {}
            : { model: streaming.message.model }),
        });
      for (const tool of tools.values()) {
        if (tool.result === undefined || !tool.partial) continue;
        events.push({
          type: "tool.result",
          callId: tool.callId,
          name: tool.name,
          content: tool.result.content,
          ...(tool.result.details === undefined
            ? {}
            : { details: tool.result.details }),
          isError: false,
          partial: true,
        });
      }
      return events;
    },
    finalize(outcome) {
      if (finalized) return;
      closeStreaming();
      interruptPending("agent exited");
      if (outcome.errorMessage !== undefined)
        notice("error", [outcome.errorMessage]);
      if (outcome.tokens !== undefined) {
        finalUsage = outcome.tokens;
        reported = true;
      }
      finalized = true;
      enforceBudget();
    },
  };
}
