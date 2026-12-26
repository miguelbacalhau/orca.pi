/**
 * Turns pi's `--mode json` (and `--mode rpc`) session events into the
 * normalized events of `../events.ts`. Pi's wire updates are deltas, so the
 * streaming reply is accumulated here and each update is reported as the
 * block it changed, whole. Only named fields are copied across: a raw
 * message's `usage.cost` has no way through.
 */
import { parseStreamingJson } from "@earendil-works/pi-ai";
import {
  type ContentBlock,
  type HarnessEvent,
  type MessageEvent,
  type StopReason,
  type TextBlock,
  type TokenUsage,
  tokensOf,
} from "../events.ts";

export interface PiNormalizer {
  /** The normalized events one parsed pi event amounts to; often none. */
  event(event: unknown): HarnessEvent[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function argumentsOf(value: unknown): Record<string, unknown> {
  return isObject(value) && !Array.isArray(value) ? value : {};
}

/** One content block as kept: its text, or its call, and nothing else of it. */
function blockOf(value: unknown): ContentBlock | undefined {
  if (!isObject(value)) return undefined;
  if (value.type === "text" && typeof value.text === "string")
    return { type: "text", text: value.text };
  if (value.type === "thinking" && typeof value.thinking === "string")
    return { type: "thinking", thinking: value.thinking };
  if (
    value.type === "toolCall" &&
    typeof value.id === "string" &&
    typeof value.name === "string"
  )
    return {
      type: "toolCall",
      id: value.id,
      name: value.name,
      arguments: argumentsOf(value.arguments),
    };
  return undefined;
}

/** Keys a harness prices a run under; never kept, wherever they nest. */
const MONEY_KEYS = new Set(["cost", "costUSD", "total_cost_usd"]);

/** `value` without any monetary field, at any depth. */
export function withoutMoney(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMoney);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !MONEY_KEYS.has(key))
      .map(([key, item]) => [key, withoutMoney(item)]),
  );
}

/** A tool result's `details`, kept without what it says of money. */
function detailsOf(value: unknown): { details?: unknown } {
  return value === undefined || value === null
    ? {}
    : { details: withoutMoney(value) };
}

function contentOf(value: unknown): ContentBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((block) => {
    const kept = blockOf(block);
    return kept === undefined ? [] : [kept];
  });
}

/** The text blocks of a tool result; images are dropped. */
function textOf(value: unknown): TextBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((block): TextBlock[] =>
    isObject(block) && block.type === "text" && typeof block.text === "string"
      ? [{ type: "text", text: block.text }]
      : [],
  );
}

const stopReasons: readonly unknown[] = [
  "stop",
  "length",
  "toolUse",
  "error",
  "aborted",
] satisfies StopReason[];

/**
 * The model of a reply. With `answered`, the one pi says answered where the
 * provider named another than the one asked for (`responseModel`).
 */
function modelOf(
  message: Record<string, unknown>,
  answered = false,
): string | undefined {
  const { provider, responseModel } = message;
  const model =
    answered && typeof responseModel === "string" && responseModel !== ""
      ? responseModel
      : message.model;
  if (typeof model !== "string" || model === "") return undefined;
  return typeof provider === "string" && provider !== ""
    ? `${provider}/${model}`
    : model;
}

/** `{ key: value }`, or nothing when the value is undefined. */
function optional<K extends string, V>(
  key: K,
  value: V | undefined,
): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** A complete assistant message, normalized. */
function assistantMessage(
  message: Record<string, unknown>,
  answered: boolean,
): MessageEvent {
  const stopReason = stopReasons.includes(message.stopReason)
    ? (message.stopReason as StopReason)
    : undefined;
  const failed = stopReason === "error" || stopReason === "aborted";
  const error = failed
    ? typeof message.errorMessage === "string" && message.errorMessage !== ""
      ? message.errorMessage
      : `Request ${stopReason}`
    : undefined;
  return {
    type: "message",
    role: "assistant",
    content: contentOf(message.content),
    ...optional("stopReason", stopReason),
    ...optional("error", error),
    ...optional("model", modelOf(message, answered)),
    ...optional("tokens", tokensOf(message.usage)),
  };
}

function compactionNotice(event: Record<string, unknown>): HarnessEvent {
  const trigger = typeof event.reason === "string" ? event.reason : undefined;
  const why = trigger === undefined ? "" : ` (${trigger})`;
  const result = event.result;
  if (!isObject(result)) {
    const text =
      event.aborted === true
        ? `context compaction${why} aborted`
        : `context compaction${why} failed${
            typeof event.errorMessage === "string"
              ? `: ${event.errorMessage}`
              : ""
          }`;
    return {
      type: "notice",
      level: event.aborted === true ? "info" : "error",
      lines: [text],
      compaction: { ...optional("trigger", trigger) },
    };
  }
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const before = number(result.tokensBefore);
  const after = number(result.estimatedTokensAfter);
  const sizes =
    before === undefined
      ? ""
      : after === undefined
        ? `: ${before} tokens before`
        : `: ${before} → ${after} tokens`;
  return {
    type: "notice",
    level: "info",
    lines: [`context compacted${why}${sizes}`],
    compaction: {
      ...optional("trigger", trigger),
      ...optional("tokensBefore", before),
      ...optional("tokensAfter", after),
    },
    // What summarizing cost in tokens, which no reply reports.
    ...optional("tokens", tokensOf(result.usage)),
  };
}

/** Tokens used outside any reply, as a notice that says nothing else. */
function usageNotice(usage: unknown): HarnessEvent[] {
  const tokens = tokensOf(usage);
  return tokens === undefined
    ? []
    : [{ type: "notice", level: "info", lines: [], tokens }];
}

/**
 * `answered` is for a launch that is held to its model: a finished reply
 * then names the model that pi says answered, so that a fallback's text and
 * tokens are never recorded as the model's that was asked for.
 */
export function createPiNormalizer(answered = false): PiNormalizer {
  /** The streaming reply's blocks, by content index. */
  let content: (ContentBlock | undefined)[] | undefined;
  /** Raw streamed JSON per tool call, re-parsed on every delta. */
  const rawArgs = new Map<string, string>();
  let initialized = false;

  function update(event: Record<string, unknown>): HarnessEvent[] {
    const change = event.assistantMessageEvent;
    if (content === undefined || !isObject(change)) return [];
    const index =
      typeof change.contentIndex === "number" ? change.contentIndex : -1;
    if (index < 0 || index > content.length) return [];
    const current = content[index];
    let block: ContentBlock;
    switch (change.type) {
      case "text_start":
        block = { type: "text", text: "" };
        break;
      case "thinking_start":
        block = { type: "thinking", thinking: "" };
        break;
      case "text_delta":
        if (current?.type !== "text" || typeof change.delta !== "string")
          return [];
        block = { type: "text", text: current.text + change.delta };
        break;
      case "thinking_delta":
        if (current?.type !== "thinking" || typeof change.delta !== "string")
          return [];
        block = {
          type: "thinking",
          thinking: current.thinking + change.delta,
        };
        break;
      case "text_end":
        if (typeof change.content !== "string") return [];
        block = { type: "text", text: change.content };
        break;
      case "thinking_end":
        if (typeof change.content !== "string") return [];
        block = { type: "thinking", thinking: change.content };
        break;
      case "toolcall_start":
        if (
          typeof change.id !== "string" ||
          typeof change.toolName !== "string"
        )
          return [];
        block = {
          type: "toolCall",
          id: change.id,
          name: change.toolName,
          arguments: {},
        };
        rawArgs.set(change.id, "");
        break;
      case "toolcall_delta": {
        if (current?.type !== "toolCall" || typeof change.delta !== "string")
          return [];
        const raw = (rawArgs.get(current.id) ?? "") + change.delta;
        rawArgs.set(current.id, raw);
        block = { ...current, arguments: argumentsOf(parseStreamingJson(raw)) };
        break;
      }
      case "toolcall_end": {
        const call = blockOf(change.toolCall);
        if (call?.type !== "toolCall") return [];
        rawArgs.delete(call.id);
        block = call;
        break;
      }
      default:
        // `start`, and any update newer than this adapter.
        return [];
    }
    content[index] = block;
    return [
      {
        type: "message.delta",
        index,
        block,
        ...optional("tokens", tokensOf(event.usage)),
      },
    ];
  }

  function init(message: Record<string, unknown>): HarnessEvent[] {
    if (initialized) return [];
    initialized = true;
    return [
      {
        type: "session.init",
        executable: "pi",
        ...optional("model", modelOf(message)),
      },
    ];
  }

  return {
    event(event) {
      if (!isObject(event)) return [];
      switch (event.type) {
        case "message_start": {
          const message = event.message;
          // The prompt is the runner's `session.input`; tool results come
          // from `tool_execution_end`.
          if (!isObject(message) || message.role !== "assistant") return [];
          if (!Array.isArray(message.content)) return [];
          content = contentOf(message.content);
          rawArgs.clear();
          const tokens: TokenUsage | undefined = tokensOf(message.usage);
          return [
            ...init(message),
            {
              type: "message.start",
              content: [...content] as ContentBlock[],
              ...optional("model", modelOf(message)),
              ...optional("tokens", tokens),
            },
          ];
        }
        case "message_update":
          return update(event);
        case "message_end": {
          const message = event.message;
          if (!isObject(message)) return [];
          // A tool that called a model of its own says so on its result
          // message, and nowhere else.
          if (message.role === "toolResult") return usageNotice(message.usage);
          if (message.role !== "assistant") return [];
          if (!Array.isArray(message.content)) return [];
          content = undefined;
          rawArgs.clear();
          return [...init(message), assistantMessage(message, answered)];
        }
        case "entry_appended": {
          // Usage pi records on its own, such as warming a cache.
          const entry = event.entry;
          return isObject(entry) && entry.type === "usage"
            ? usageNotice(entry.usage)
            : [];
        }
        case "compaction_start": {
          const trigger =
            typeof event.reason === "string" ? event.reason : undefined;
          return [
            {
              type: "notice",
              level: "info",
              lines: [
                `context compaction started${trigger === undefined ? "" : ` (${trigger})`}`,
              ],
              compaction: { ...optional("trigger", trigger) },
            },
          ];
        }
        case "tool_execution_start":
          if (typeof event.toolCallId !== "string") return [];
          return [
            {
              type: "tool.start",
              callId: event.toolCallId,
              name:
                typeof event.toolName === "string" ? event.toolName : "tool",
              args: argumentsOf(event.args),
            },
          ];
        case "tool_execution_update": {
          if (typeof event.toolCallId !== "string") return [];
          const partial = isObject(event.partialResult)
            ? event.partialResult
            : {};
          return [
            {
              type: "tool.update",
              callId: event.toolCallId,
              content: textOf(partial.content),
              ...detailsOf(partial.details),
            },
          ];
        }
        case "tool_execution_end": {
          if (typeof event.toolCallId !== "string") return [];
          const result = isObject(event.result) ? event.result : {};
          return [
            {
              type: "tool.result",
              callId: event.toolCallId,
              name:
                typeof event.toolName === "string" ? event.toolName : "tool",
              content: textOf(result.content),
              ...detailsOf(result.details),
              isError: event.isError === true,
            },
          ];
        }
        case "compaction_end":
          return [compactionNotice(event)];
        default:
          // The session header, agent and turn marks, retries, queue
          // updates, and anything newer than this adapter.
          return [];
      }
    },
  };
}
