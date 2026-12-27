import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import {
  Conversation,
  type ConversationSource,
  type Item,
} from "../../../src/core/conversation/api.ts";

export type Json = Record<string, unknown>;

/** The plainest theme: what a test reads is what was written. */
export const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  style: (text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
} as unknown as Theme;

export const plain = (lines: readonly string[]) =>
  lines.map((line) => stripVTControlCharacters(line).trimEnd());

/** Lets every promise that is ready go on. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A session as Pi keeps one: `say` and the like save an entry and send its
 * events in the order Pi does. Its answers wait while `held`, as they were
 * when they were asked for.
 */
export class FakeSession implements ConversationSource {
  entriesSaved: Json[] = [];
  leaf: string | null = null;
  asked: (string | undefined)[] = [];
  running = false;
  pending = 0;
  /** Whoever listens to its records. */
  listener: ((record: { type: string }) => void) | undefined;
  private held: (() => void)[] | undefined;
  private times = 0;

  hold(): void {
    this.held = [];
  }
  release(): void {
    const held = this.held ?? [];
    this.held = undefined;
    for (const go of held) go();
  }

  entries(since?: string) {
    this.asked.push(since);
    const from =
      since === undefined
        ? 0
        : this.entriesSaved.findIndex((e) => e.id === since) + 1;
    const known = since === undefined || from > 0;
    const got = {
      entries: structuredClone(this.entriesSaved.slice(from)) as never,
      leafId: this.leaf,
    };
    return new Promise<typeof got>((resolve, reject) => {
      const answer = () =>
        known ? resolve(got) : reject(new Error(`Entry not found: ${since}`));
      if (this.held) this.held.push(answer);
      else answer();
    });
  }
  async facts() {
    return {
      model: "scripted",
      running: this.running,
      compacting: false,
      pending: this.pending,
    };
  }

  emit(type: string, fields: object = {}): void {
    this.listener?.(structuredClone({ type, ...fields }));
  }
  save(type: string, fields: object): string {
    const id = `e${this.entriesSaved.length + 1}`;
    this.entriesSaved.push({
      type,
      id,
      parentId: this.leaf,
      timestamp: "2026-01-01T00:00:00.000Z",
      ...structuredClone(fields),
    });
    this.leaf = id;
    return id;
  }
  /** A message that is complete at once. */
  message(message: Json): Json {
    const whole = { timestamp: ++this.times, ...message };
    this.emit("message_start", { message: whole });
    this.end(whole);
    return whole;
  }
  /** The end of a message, and its entry, in Pi's order. */
  end(message: Json): void {
    this.emit("message_end", { message });
    if (message.role === "custom") this.save("custom_message", message);
    else this.save("message", { message });
  }
  user = (text: string) =>
    this.message({ role: "user", content: [{ type: "text", text }] });
  reply = (text: string, ...calls: [string, string, object][]) =>
    this.message(this.assistant(text, ...calls));
  assistant = (text: string, ...calls: [string, string, object][]): Json => ({
    role: "assistant",
    timestamp: ++this.times,
    stopReason: calls.length > 0 ? "toolUse" : "stop",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...calls.map(([id, name, args]) => ({
        type: "toolCall",
        id,
        name,
        arguments: args,
      })),
    ],
  });
  result = (toolCallId: string, toolName: string, text: string) =>
    this.message({
      role: "toolResult",
      toolCallId,
      toolName,
      isError: false,
      content: [{ type: "text", text }],
    });
  delta = (type: string, contentIndex: number, fields: object = {}) =>
    this.emit("message_update", {
      assistantMessageEvent: { type, contentIndex, ...fields },
    });
  /** The run starts, or is over. */
  run(on: boolean): void {
    this.running = on;
    if (!on) this.emit("agent_end", { messages: [] });
    this.emit(on ? "agent_start" : "agent_settled");
  }
}

/** A conversation that reads every record of `session`. */
export function follow(session: FakeSession, cwd = process.cwd()) {
  const conversation = new Conversation({ cwd, onChange: () => {} });
  session.listener = (record) => conversation.read(record);
  return conversation;
}

/** Whether `c` shows what one that reads `session` only now does, but for notes. */
export async function converged(c: Conversation, session: FakeSession) {
  await c.refresh();
  const fresh = new Conversation({ cwd: c.cwd, onChange: () => {} });
  await fresh.attach(session);
  const rows = ({ items }: Conversation) =>
    told(items.filter((i) => i.kind !== "own" || i.shown.type !== "note"));
  expect(rows(c)).toEqual(rows(fresh));
  expect(new Set(c.items.map((i) => i.id)).size).toBe(c.items.length);
}

/** Whether an item is a message that shows nothing: only a reply's begin. */
export const isTurn = (item: Item): boolean =>
  item.kind === "own" && item.shown.type === "turn";

/** One line for each row of a conversation. */
export const told = (items: readonly Item[]): string[] =>
  items
    .flatMap((item) => (isTurn(item) ? [] : [item]))
    .map((item) => {
      if (item.kind === "assistant")
        return `assistant: ${item.message.content
          .map((b) =>
            b.type === "text"
              ? b.text
              : b.type === "thinking"
                ? `(${b.thinking})`
                : `[${b.name}]`,
          )
          .join("")}${item.streaming ? " …" : ""}`;
      if (item.kind === "tool") {
        const text = item.result?.content[0];
        return `${item.name}: ${
          item.interrupted
            ? "interrupted"
            : item.result
              ? `${text?.type === "text" ? text.text : ""}${item.partial ? " …" : ""}`
              : item.started
                ? "started"
                : "waits"
        }`;
      }
      if (item.kind !== "own") return item.kind;
      const { shown } = item;
      switch (shown.type) {
        case "user":
          return `user: ${shown.text}`;
        case "custom":
          return `${shown.message.customType}: ${shown.message.content[0]?.text}`;
        case "entry":
          return `entry ${shown.entry.customType}`;
        case "bash":
          return `$ ${shown.command}: ${shown.output}`;
        case "note":
          return `${shown.level}: ${shown.text}`;
        case "turn":
          return "turn";
        default:
          return `${shown.type}: ${shown.summary}`;
      }
    });
