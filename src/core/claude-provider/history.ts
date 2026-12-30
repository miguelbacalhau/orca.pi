/**
 * Pi's conversation in the shapes Claude Code reads: Anthropic message
 * blocks, and the transcript a rebuilt session resumes from. Pure.
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  AssistantMessage,
  ImageContent,
  Message,
  SystemMessage,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { CLAUDE_PROVIDER } from "./provider-id.ts";

/** The MCP server Pi's tools reach Claude Code through. */
export const TOOL_SERVER = "pi";
export const TOOL_PREFIX = `mcp__${TOOL_SERVER}__`;

export type Block = Record<string, unknown> & { type: string };
/** One message of a history: alternating roles, tool results first. */
export interface Turn {
  role: "user" | "assistant";
  content: Block[];
}
/** What the model is shown: everything but the system messages. */
export type Shown = Exclude<Message, SystemMessage>;

/**
 * The name a Pi tool goes by in Claude Code, which has room for 50
 * characters of `[A-Za-z0-9_-]` after the server's prefix. Any other name
 * gets a stable alias.
 */
export function toolAlias(name: string): string {
  if (/^[A-Za-z0-9_-]{1,50}$/.test(name)) return name;
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 10);
  return `${name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 39)}_${digest}`;
}

/** A tool call's id as the API takes it: other providers' can be longer. */
const callId = (id: string): string =>
  /^[A-Za-z0-9_-]{1,64}$/.test(id)
    ? id
    : `call_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;

export function contentBlocks(
  content: string | readonly (TextContent | ImageContent)[],
): Block[] {
  if (typeof content === "string")
    return content === "" ? [] : [{ type: "text", text: content }];
  return content.flatMap((block): Block[] => {
    if (block.type === "image")
      return [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: block.mimeType,
            data: block.data,
          },
        },
      ];
    // The API refuses an empty text block.
    return block.text === "" ? [] : [{ type: "text", text: block.text }];
  });
}

function assistantBlocks(message: AssistantMessage, model: string): Block[] {
  return message.content.flatMap((block): Block[] => {
    if (block.type === "text")
      return block.text === "" ? [] : [{ type: "text", text: block.text }];
    if (block.type === "toolCall")
      return [
        {
          type: "tool_use",
          id: callId(block.id),
          name: TOOL_PREFIX + toolAlias(block.name),
          input: block.arguments,
        },
      ];
    // A signature holds only for the model that gave it, and thinking
    // without one is refused.
    if (
      message.provider !== CLAUDE_PROVIDER ||
      message.model !== model ||
      !block.thinkingSignature
    )
      return [];
    return block.redacted
      ? [{ type: "redacted_thinking", data: block.thinkingSignature }]
      : [
          {
            type: "thinking",
            thinking: block.thinking,
            signature: block.thinkingSignature,
          },
        ];
  });
}

/**
 * A result as what goes in it and what has to follow it: the API refuses a
 * picture in the result of a call that failed.
 */
export function splitResult(message: ToolResultMessage): {
  inside: ToolResultMessage["content"];
  after: ImageContent[];
} {
  const after = message.isError
    ? message.content.filter((block) => block.type === "image")
    : [];
  if (after.length === 0) return { inside: message.content, after };
  const inside = message.content.filter((block) => block.type === "text");
  return {
    inside: [
      ...inside,
      { type: "text", text: "(The pictures of this error follow.)" },
    ],
    after,
  };
}

const resultBlock = (message: ToolResultMessage): Block => ({
  type: "tool_result",
  tool_use_id: callId(message.toolCallId),
  content: contentBlocks(splitResult(message).inside),
  is_error: message.isError,
});

/** `messages` without the system ones and the answers that failed or were stopped. */
export function shown(messages: readonly Message[]): Shown[] {
  return messages.filter(
    (message): message is Shown =>
      message.role !== "system" &&
      !(
        message.role === "assistant" &&
        (message.stopReason === "error" || message.stopReason === "aborted")
      ),
  );
}

/**
 * `content`, and after it the `next` message's: Claude Code takes several
 * messages as one, whose texts would else run together, and a line of an
 * extension's with the user's words.
 */
function follow(content: readonly Block[], next: readonly Block[]): Block[] {
  const last = content.at(-1);
  return last?.type === "text" && next[0]?.type === "text"
    ? [...content.slice(0, -1), { ...last, text: `${last.text}\n\n` }, ...next]
    : [...content, ...next];
}

/** What identifies a message: a session continues only what it has seen. */
export function identity(message: Shown): string {
  if (message.role === "user")
    return JSON.stringify(["user", contentBlocks(message.content)]);
  if (message.role === "toolResult")
    return JSON.stringify([
      "result",
      message.toolCallId,
      message.isError,
      contentBlocks(message.content),
    ]);
  // Who gave an answer decides what of it a rebuild may keep.
  const { provider, model, content } = message;
  return JSON.stringify(["assistant", provider, model, content]);
}

/**
 * `messages` as the API's alternating turns. Every tool call gets its
 * result right after it: one Pi never answered gets an error saying so, and
 * a result with no call before it is left out.
 */
export function turns(messages: readonly Shown[], model: string): Turn[] {
  const out: Turn[] = [];
  let open: string[] = [];
  /** Pictures of failed calls, held until every result is in. */
  let pictures: ImageContent[] = [];
  const user = (content: Block[]): void => {
    if (content.length === 0) return;
    const last = out.at(-1);
    if (last?.role === "user") last.content = follow(last.content, content);
    else out.push({ role: "user", content });
  };
  const settle = (): void => {
    user(
      open.map((id) => ({
        type: "tool_result",
        tool_use_id: id,
        content: [{ type: "text", text: "No result was recorded." }],
        is_error: true,
      })),
    );
    open = [];
    user(contentBlocks(pictures));
    pictures = [];
  };
  for (const message of messages) {
    if (message.role === "toolResult") {
      const block = resultBlock(message);
      if (!open.includes(block.tool_use_id as string)) continue;
      open = open.filter((id) => id !== block.tool_use_id);
      user([block]);
      pictures.push(...splitResult(message).after);
      continue;
    }
    settle();
    if (message.role === "user") {
      user(contentBlocks(message.content));
      continue;
    }
    const content = assistantBlocks(message, model);
    if (content.length === 0) continue;
    const last = out.at(-1);
    // An answer whose prompt is not shown still follows a user turn.
    if (last?.role === "assistant") last.content.push(...content);
    else out.push({ role: "assistant", content });
    open = content
      .filter((block) => block.type === "tool_use")
      .map((block) => block.id as string);
  }
  settle();
  return out;
}

/** What asks for an answer when no words of the user's do. */
const GO_ON = "Continue.";

/**
 * `messages` as a rebuilt session takes them: the history it resumes, and
 * the prompt that asks for the next answer. Without a prompt the history
 * ends on tool results: Claude Code drops one that is handed to it as a
 * prompt, so it resumes the interrupted turn instead.
 */
export function rebuilt(
  messages: readonly Shown[],
  model: string,
): { history: Turn[]; prompt?: Block[] } {
  const history = turns(messages, model);
  const last = history.at(-1);
  if (last?.role !== "user")
    return { history, prompt: [{ type: "text", text: GO_ON }] };
  if (last.content.some((block) => block.type === "tool_result"))
    return { history };
  history.pop();
  return { history, prompt: last.content };
}

/** What a live session is told in the user's name, beside its calls' results. */
export function userContent(
  results: readonly ToolResultMessage[],
  users: readonly UserMessage[],
): Block[] {
  return users.reduce<Block[]>(
    (content, message) => follow(content, contentBlocks(message.content)),
    results.flatMap((result) => contentBlocks(splitResult(result).after)),
  );
}

/**
 * `history` in the JSONL format Claude Code keeps its own sessions in, for
 * `--resume <file>`. The format is internal to Claude Code: a new version
 * of it may stop reading this.
 */
export function transcript(
  history: readonly Turn[],
  session: { id: string; cwd: string; model: string; version: string },
): string {
  let parentUuid: string | null = null;
  const timestamp = new Date().toISOString();
  const lines = history.map((turn) => {
    const uuid = randomUUID();
    const entry = {
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd: session.cwd,
      sessionId: session.id,
      version: session.version,
      uuid,
      timestamp,
      type: turn.role,
      message:
        turn.role === "user"
          ? turn
          : {
              id: `msg_${uuid.replaceAll("-", "")}`,
              type: "message",
              role: turn.role,
              // Claude Code drops the thinking of a model it cannot name.
              model: session.model,
              content: turn.content,
              stop_reason: turn.content.some((b) => b.type === "tool_use")
                ? "tool_use"
                : "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
    };
    parentUuid = uuid;
    return `${JSON.stringify(entry)}\n`;
  });
  return lines.join("");
}
