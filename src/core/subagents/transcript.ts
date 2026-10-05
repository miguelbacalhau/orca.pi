import {
  type AssistantMessage,
  type JsonObject,
  parseStreamingJson,
  type TextContent,
  type ToolCall,
} from "@earendil-works/pi-ai";

/**
 * An in-memory transcript of one child's `--mode json` stream, shaped for
 * pi's own chat components: the assistant message as pi-ai models it, and
 * one entry per tool call carrying its arguments and result. It is a pure
 * reducer with no TUI dependency; `view.ts` maps it onto components.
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
  content: TextContent[];
  details?: unknown;
  isError: boolean;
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
    | { kind: "assistant"; message: AssistantMessage; streaming: boolean }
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
    | { kind: "notice"; level: "stderr" | "error"; text: string }
  );

export type UserEntry = Extract<TranscriptEntry, { kind: "user" }>;
export type AssistantEntry = Extract<TranscriptEntry, { kind: "assistant" }>;
export type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;
export type NoticeEntry = Extract<TranscriptEntry, { kind: "notice" }>;

/** Token counts and cost summed over the run's assistant messages. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** In the provider's currency units, from `usage.cost.total`; 0 when unpriced. */
  cost: number;
}

export interface Transcript {
  readonly entries: readonly TranscriptEntry[];
  /** The newest entry `rev`; a cheap "anything changed?" check. */
  readonly rev: number;
  /** Settled assistant totals plus the streaming message's latest. */
  readonly usage: TokenUsage;
  /** Retained payload estimate, in UTF-16 code units, for the budget. */
  readonly bytes: number;
}

/** How a run ended, as the runner settles it. */
export interface TranscriptOutcome {
  status: "completed" | "failed" | "aborted";
  errorMessage?: string;
}

export interface TranscriptReducer {
  readonly transcript: Transcript;
  /** Applies one parsed stdout event; false when it changed nothing. */
  apply(event: unknown): boolean;
  /** Records stderr lines, or an error the run survived, as a notice. */
  notice(level: "stderr" | "error", lines: readonly string[]): void;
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
  cost: 0,
};

function kb(size: number): string {
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

/** `text` within `cap`, cut at its head or tail with a marker saying so. */
export function capText(text: string, cap: number, keep: "head" | "tail") {
  if (text.length <= cap) return text;
  const marker = `[truncated, ${kb(text.length)} total]`;
  return keep === "head"
    ? `${text.slice(0, cap)}\n… ${marker}`
    : `… ${marker}\n${text.slice(text.length - cap)}`;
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
  const text: TextContent[] = [];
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
          text: capText((block as TextContent).text, TEXT_CAP, keep),
        });
      }
    }
  }
  const kept = capDetails(tool, details);
  return kept === undefined
    ? { content: text, isError }
    : { content: text, details: kept, isError };
}

/** The whole of a user message's text, however pi shaped its content. */
function userText(message: { content?: unknown }): string {
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is TextContent =>
        typeof block === "object" &&
        block !== null &&
        block.type === "text" &&
        typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A well-formed assistant message, or undefined for anything else. */
function asAssistant(message: unknown): AssistantMessage | undefined {
  if (!isObject(message) || message.role !== "assistant") return undefined;
  if (!Array.isArray(message.content)) return undefined;
  return message as unknown as AssistantMessage;
}

function usageOf(message: { usage?: unknown }): TokenUsage {
  const usage = message.usage;
  if (!isObject(usage)) return EMPTY_USAGE;
  const count = (key: string) =>
    typeof usage[key] === "number" ? (usage[key] as number) : 0;
  const cost = usage.cost;
  return {
    input: count("input"),
    output: count("output"),
    cacheRead: count("cacheRead"),
    cacheWrite: count("cacheWrite"),
    cost: isObject(cost) && typeof cost.total === "number" ? cost.total : 0,
  };
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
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
 * The reducer for one child. `id` names the agent's `.txt` transcript, which
 * a result dropped for the budget points at.
 */
export function createTranscript(options: { id: string }): TranscriptReducer {
  const entries: TranscriptEntry[] = [];
  const sizes = new Map<number, number>();
  const tools = new Map<string, ToolEntry>();
  /** Raw streamed JSON per tool call, re-parsed on every delta. */
  const rawArgs = new Map<string, string>();
  /** The arguments object each entry last took, so an unchanged one is skipped. */
  const seenArgs = new Map<string, unknown>();
  let nextId = 1;
  let rev = 0;
  let bytes = 0;
  let settledUsage = EMPTY_USAGE;
  let streamingUsage = EMPTY_USAGE;
  let streaming: AssistantEntry | undefined;
  let noticeLines = 0;
  let finalized = false;

  const transcript = {
    entries,
    get rev() {
      return rev;
    },
    get usage() {
      return addUsage(settledUsage, streamingUsage);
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
      const stub = `[payload dropped — see ${options.id}.txt]`;
      if (entry.result.content[0]?.text === stub) continue;
      entry.result = {
        content: [{ type: "text", text: stub }],
        isError: entry.result.isError,
      };
      touch(entry);
    }
  }

  function toolEntry(call: ToolCall): ToolEntry {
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
  function syncToolCalls(message: AssistantMessage): void {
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

  function openAssistant(message: AssistantMessage): void {
    closeStreaming();
    // A copy: deltas mutate it in place, and the event object is not ours.
    const copy: AssistantMessage = {
      ...message,
      content: message.content.map((block) => ({ ...block })),
    };
    streaming = push<AssistantEntry>({
      kind: "assistant",
      message: copy,
      streaming: true,
    });
    streamingUsage = usageOf(message);
    syncToolCalls(copy);
  }

  function closeStreaming(): void {
    if (streaming === undefined) return;
    streaming.streaming = false;
    touch(streaming);
    streaming = undefined;
    settledUsage = addUsage(settledUsage, streamingUsage);
    streamingUsage = EMPTY_USAGE;
  }

  function endAssistant(message: AssistantMessage): void {
    const entry =
      streaming ??
      push<AssistantEntry>({ kind: "assistant", message, streaming: true });
    entry.message = message;
    entry.streaming = false;
    touch(entry);
    streaming = undefined;
    streamingUsage = EMPTY_USAGE;
    settledUsage = addUsage(settledUsage, usageOf(message));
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
                text: message.errorMessage || `Request ${message.stopReason}`,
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

  function applyUpdate(event: Record<string, unknown>): boolean {
    const entry = streaming;
    const update = event.assistantMessageEvent;
    if (entry === undefined || !isObject(update)) return false;
    if (isObject(event.usage)) streamingUsage = usageOf(event);
    const index =
      typeof update.contentIndex === "number" ? update.contentIndex : -1;
    const content = entry.message.content;
    switch (update.type) {
      case "text_start":
        content[index] = { type: "text", text: "" };
        break;
      case "thinking_start":
        content[index] = { type: "thinking", thinking: "" };
        break;
      case "text_delta": {
        const block = content[index];
        if (block?.type !== "text" || typeof update.delta !== "string")
          return false;
        block.text += update.delta;
        break;
      }
      case "thinking_delta": {
        const block = content[index];
        if (block?.type !== "thinking" || typeof update.delta !== "string")
          return false;
        block.thinking += update.delta;
        break;
      }
      case "text_end":
        if (typeof update.content !== "string") return false;
        content[index] = { type: "text", text: update.content };
        break;
      case "thinking_end":
        if (typeof update.content !== "string") return false;
        content[index] = { type: "thinking", thinking: update.content };
        break;
      case "toolcall_start": {
        if (
          typeof update.id !== "string" ||
          typeof update.toolName !== "string"
        )
          return false;
        content[index] = {
          type: "toolCall",
          id: update.id,
          name: update.toolName,
          arguments: {},
        };
        rawArgs.set(update.id, "");
        break;
      }
      case "toolcall_delta": {
        const block = content[index];
        if (block?.type !== "toolCall" || typeof update.delta !== "string")
          return false;
        const raw = (rawArgs.get(block.id) ?? "") + update.delta;
        rawArgs.set(block.id, raw);
        block.arguments = parseStreamingJson(raw);
        break;
      }
      case "toolcall_end": {
        const call = update.toolCall;
        if (!isObject(call) || call.type !== "toolCall") return false;
        content[index] = call as unknown as ToolCall;
        rawArgs.delete((call as unknown as ToolCall).id);
        break;
      }
      default:
        // `start`, and any update this reducer does not know.
        return false;
    }
    touch(entry);
    syncToolCalls(entry.message);
    return true;
  }

  function interruptPending(reason: string): void {
    for (const tool of tools.values()) {
      if (tool.interrupted !== undefined) continue;
      if (tool.result !== undefined && !tool.partial) continue;
      tool.interrupted = reason;
      touch(tool);
    }
  }

  function notice(level: "stderr" | "error", lines: readonly string[]): void {
    if (lines.length === 0) return;
    const last = entries.at(-1);
    if (level === "stderr" && last?.kind === "notice" && last.level === level) {
      last.text = `${last.text}\n${lines.join("\n")}`;
      touch(last);
    } else {
      push<NoticeEntry>({ kind: "notice", level, text: lines.join("\n") });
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

  function apply(event: unknown): boolean {
    if (finalized || !isObject(event)) return false;
    switch (event.type) {
      case "message_start": {
        const message = event.message;
        if (!isObject(message)) return false;
        if (message.role === "user") {
          const text = userText(message);
          push<UserEntry>({
            kind: "user",
            text: capText(text, PROMPT_CAP, "head"),
            bytes: Buffer.byteLength(text, "utf8"),
            lines: text === "" ? 0 : text.split("\n").length,
          });
          break;
        }
        const assistant = asAssistant(message);
        if (assistant === undefined) return false;
        openAssistant(assistant);
        break;
      }
      case "message_update":
        if (!applyUpdate(event)) return false;
        break;
      case "message_end": {
        // User and tool-result messages were already taken from their start
        // and from `tool_execution_end`.
        const assistant = asAssistant(event.message);
        if (assistant === undefined) return false;
        endAssistant(assistant);
        break;
      }
      case "tool_execution_start": {
        if (typeof event.toolCallId !== "string") return false;
        const entry = toolEntry({
          type: "toolCall",
          id: event.toolCallId,
          name: typeof event.toolName === "string" ? event.toolName : "tool",
          // The event was parsed from the child's JSON stream, so its
          // arguments are JSON by construction.
          arguments: isObject(event.args) ? (event.args as JsonObject) : {},
        });
        entry.started = true;
        touch(entry);
        break;
      }
      case "tool_execution_update":
      case "tool_execution_end": {
        if (typeof event.toolCallId !== "string") return false;
        const entry = tools.get(event.toolCallId);
        if (entry === undefined) return false;
        const final = event.type === "tool_execution_end";
        entry.result = capResult(
          entry.name,
          final ? event.result : event.partialResult,
          final ? event.isError === true : false,
        );
        entry.partial = !final;
        entry.started = true;
        touch(entry);
        break;
      }
      case "agent_end":
        // A retry follows its own agent_start; nothing is pending either way,
        // and the errored reply already says what went wrong.
        closeStreaming();
        interruptPending("agent ended");
        break;
      default:
        // The session header, agent_start, turn_*, compaction, retry notices,
        // and anything newer than this reducer.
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
    finalize(outcome) {
      if (finalized) return;
      closeStreaming();
      interruptPending("agent exited");
      if (outcome.errorMessage !== undefined)
        notice("error", [outcome.errorMessage]);
      finalized = true;
      enforceBudget();
    },
  };
}
