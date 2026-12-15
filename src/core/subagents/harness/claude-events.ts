/**
 * Turns the Agent SDK's messages into the normalized events of
 * `../events.ts`. Only named fields are copied across, so a result's
 * `total_cost_usd` and a model's `costUSD` have no way through.
 *
 * Claude Code delivers a reply one message per completed content block. With
 * partial messages on, each block's deltas come first as `stream_event`s,
 * then the block's own assistant message. So a block is one streaming reply
 * here: it opens on its first content, grows by `message.delta` with the
 * block whole, and ends with the `message` that is kept.
 */
import { parseStreamingJson } from "@earendil-works/pi-ai";
import type {
  ContentBlock,
  HarnessEvent,
  TextBlock,
  TokenUsage,
} from "../events.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : 0;
}

/** One API reply's usage, as its message carries it. */
function replyTokens(usage: unknown): TokenUsage | undefined {
  if (!isObject(usage)) return undefined;
  return {
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
  };
}

/**
 * A result's `modelUsage` summed over its models: the session's totals so
 * far, side calls included. Undefined when the result reports none.
 */
export function totalTokens(modelUsage: unknown): TokenUsage | undefined {
  if (!isObject(modelUsage)) return undefined;
  const models = Object.values(modelUsage).filter(isObject);
  if (models.length === 0) return undefined;
  const total: TokenUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  for (const model of models) {
    total.input += count(model.inputTokens);
    total.output += count(model.outputTokens);
    total.cacheRead += count(model.cacheReadInputTokens);
    total.cacheWrite += count(model.cacheCreationInputTokens);
  }
  return total;
}

/** A tool result's text; images and anything else are dropped. */
function resultText(content: unknown): TextBlock[] {
  if (typeof content === "string")
    return content === "" ? [] : [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): TextBlock[] =>
    isObject(block) && block.type === "text" && typeof block.text === "string"
      ? [{ type: "text", text: block.text }]
      : [],
  );
}

export interface ClaudeNormalizer {
  /** The normalized events one SDK message amounts to; often none. */
  message(message: unknown): HarnessEvent[];
}

export function createClaudeNormalizer(executable: string): ClaudeNormalizer {
  let initialized = false;
  /** Tool names by call id, for the results that only carry the id. */
  const calls = new Map<string, string>();
  /** API replies already counted: one reply arrives as a message per block. */
  const counted = new Set<string>();

  /** The block now streaming, and whether the live reply for it is open. */
  let streaming:
    | { block: ContentBlock; opened: boolean; json: string }
    | undefined;

  /** Reports the streaming block as it now stands, opening its reply first. */
  function streamed(): HarnessEvent[] {
    if (streaming === undefined) return [];
    if (streaming.opened)
      return [{ type: "message.delta", index: 0, block: streaming.block }];
    streaming.opened = true;
    return [{ type: "message.start", content: [streaming.block] }];
  }

  function partial(message: Record<string, unknown>): HarnessEvent[] {
    // A subagent's stream would interleave with the reply it runs under.
    if (message.parent_tool_use_id != null) return [];
    const event = isObject(message.event) ? message.event : {};
    if (event.type === "content_block_start") {
      const block = isObject(event.content_block) ? event.content_block : {};
      streaming = undefined;
      if (block.type === "text")
        streaming = {
          block: { type: "text", text: "" },
          opened: false,
          json: "",
        };
      else if (block.type === "thinking")
        streaming = {
          block: { type: "thinking", thinking: "" },
          opened: false,
          json: "",
        };
      else if (
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        typeof block.name === "string"
      ) {
        streaming = {
          block: {
            type: "toolCall",
            id: block.id,
            name: block.name,
            arguments: {},
          },
          opened: false,
          json: "",
        };
        // A call is worth showing before its arguments arrive. Text and
        // thinking wait for content: a block that stays empty is never
        // followed by a message that would close its reply.
        return streamed();
      }
      return [];
    }
    if (event.type !== "content_block_delta" || streaming === undefined)
      return [];
    const delta = isObject(event.delta) ? event.delta : {};
    const { block } = streaming;
    if (
      delta.type === "text_delta" &&
      block.type === "text" &&
      typeof delta.text === "string" &&
      delta.text !== ""
    )
      streaming.block = { type: "text", text: block.text + delta.text };
    else if (
      delta.type === "thinking_delta" &&
      block.type === "thinking" &&
      typeof delta.thinking === "string" &&
      delta.thinking !== ""
    )
      streaming.block = {
        type: "thinking",
        thinking: block.thinking + delta.thinking,
      };
    else if (
      delta.type === "input_json_delta" &&
      block.type === "toolCall" &&
      typeof delta.partial_json === "string" &&
      delta.partial_json !== ""
    ) {
      streaming.json += delta.partial_json;
      const parsed: unknown = parseStreamingJson(streaming.json);
      streaming.block = {
        ...block,
        arguments: isObject(parsed) && !Array.isArray(parsed) ? parsed : {},
      };
    } else return [];
    return streamed();
  }

  function assistant(message: Record<string, unknown>): HarnessEvent[] {
    // The block's own message ends whatever streamed of it.
    if (message.parent_tool_use_id == null) streaming = undefined;
    const reply = isObject(message.message) ? message.message : {};
    const content: ContentBlock[] = [];
    const started: HarnessEvent[] = [];
    for (const block of Array.isArray(reply.content) ? reply.content : []) {
      if (!isObject(block)) continue;
      if (block.type === "text" && typeof block.text === "string")
        content.push({ type: "text", text: block.text });
      else if (
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        // A reply with thinking off, or its display omitted, still carries
        // a signed block with nothing in it.
        if (block.thinking !== "")
          content.push({ type: "thinking", thinking: block.thinking });
      } else if (
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        typeof block.name === "string"
      ) {
        const args =
          isObject(block.input) && !Array.isArray(block.input)
            ? block.input
            : {};
        calls.set(block.id, block.name);
        content.push({
          type: "toolCall",
          id: block.id,
          name: block.name,
          arguments: args,
        });
        started.push({
          type: "tool.start",
          callId: block.id,
          name: block.name,
          args,
        });
      }
    }
    const failure =
      typeof message.error === "string" && message.error !== ""
        ? message.error
        : undefined;
    if (content.length === 0 && failure === undefined) return [];
    // The usage repeats on every block of one reply: counted on the first
    // one that is kept.
    const id = typeof reply.id === "string" ? reply.id : undefined;
    const tokens =
      id !== undefined && counted.has(id)
        ? undefined
        : replyTokens(reply.usage);
    if (id !== undefined) counted.add(id);
    return [
      {
        type: "message",
        role: "assistant",
        content,
        stopReason:
          failure !== undefined
            ? "error"
            : started.length > 0
              ? "toolUse"
              : reply.stop_reason === "max_tokens"
                ? "length"
                : "stop",
        ...(failure === undefined ? {} : { error: failure }),
        ...(typeof reply.model === "string" ? { model: reply.model } : {}),
        ...(tokens === undefined ? {} : { tokens }),
      },
      ...started,
    ];
  }

  function user(message: Record<string, unknown>): HarnessEvent[] {
    const sent = isObject(message.message) ? message.message : {};
    if (!Array.isArray(sent.content)) return [];
    // The prompt is the runner's `session.input`; only tool results count.
    return sent.content.flatMap((block): HarnessEvent[] =>
      isObject(block) &&
      block.type === "tool_result" &&
      typeof block.tool_use_id === "string"
        ? [
            {
              type: "tool.result",
              callId: block.tool_use_id,
              name: calls.get(block.tool_use_id) ?? "tool",
              content: resultText(block.content),
              isError: block.is_error === true,
            },
          ]
        : [],
    );
  }

  function system(message: Record<string, unknown>): HarnessEvent[] {
    switch (message.subtype) {
      case "init": {
        // Every turn of a session opens with one; the first says it all.
        if (initialized) return [];
        initialized = true;
        return [
          {
            type: "session.init",
            executable,
            ...(typeof message.model === "string"
              ? { model: message.model }
              : {}),
            ...(typeof message.claude_code_version === "string"
              ? { version: message.claude_code_version }
              : {}),
            ...(Array.isArray(message.tools)
              ? {
                  capabilities: message.tools.filter(
                    (tool): tool is string => typeof tool === "string",
                  ),
                }
              : {}),
          },
        ];
      }
      case "compact_boundary": {
        const meta = isObject(message.compact_metadata)
          ? message.compact_metadata
          : {};
        const number = (value: unknown) =>
          typeof value === "number" && Number.isFinite(value)
            ? value
            : undefined;
        const trigger =
          typeof meta.trigger === "string" ? meta.trigger : undefined;
        const before = number(meta.pre_tokens);
        const after = number(meta.post_tokens);
        const sizes =
          before === undefined
            ? ""
            : after === undefined
              ? `: ${before} tokens before`
              : `: ${before} → ${after} tokens`;
        return [
          {
            type: "notice",
            level: "info",
            lines: [
              `context compacted${trigger === undefined ? "" : ` (${trigger})`}${sizes}`,
            ],
            compaction: {
              ...(trigger === undefined ? {} : { trigger }),
              ...(before === undefined ? {} : { tokensBefore: before }),
              ...(after === undefined ? {} : { tokensAfter: after }),
            },
          },
        ];
      }
      case "api_retry":
        return [
          {
            type: "notice",
            level: "info",
            lines: [
              `API request failed (${
                typeof message.error === "string" ? message.error : "error"
              }${
                typeof message.error_status === "number"
                  ? ` ${message.error_status}`
                  : ""
              }), retry ${count(message.attempt)} of ${count(message.max_retries)}`,
            ],
          },
        ];
      default:
        // Hooks, status, thinking-token estimates, and anything newer.
        return [];
    }
  }

  return {
    message(message) {
      if (!isObject(message)) return [];
      switch (message.type) {
        case "assistant":
          return assistant(message);
        case "user":
          return user(message);
        case "system":
          return system(message);
        case "stream_event":
          return partial(message);
        default:
          // The result is the adapter's to read; the rest is not kept.
          return [];
      }
    },
  };
}
