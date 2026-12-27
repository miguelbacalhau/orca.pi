import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
  MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  arrive,
  questionBefore,
  sentWith,
  showQuestion,
} from "../../../src/core/answers/api.ts";
import mentionsExtension from "../../../src/core/mentions/index.ts";
import { theme } from "../conversation/fixture.ts";

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "orca-mentions-"));
  await writeFile(join(cwd, "a.ts"), "alpha\nbeta");
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

/** The extension wired onto a recording `pi`, with its handlers exposed. */
function wired() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const renderers = new Map<string, MessageRenderer<unknown>>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(event, handler);
    },
    registerMessageRenderer: (
      type: string,
      renderer: MessageRenderer<unknown>,
    ) => {
      renderers.set(type, renderer);
    },
  } as unknown as ExtensionAPI;
  mentionsExtension(pi);
  const notify = vi.fn();
  const ctx = { cwd, ui: { notify } } as unknown as ExtensionContext;
  const input = (event: Omit<InputEvent, "type">) =>
    handlers.get("input")?.({ type: "input", ...event }, ctx) as Promise<
      InputEventResult | undefined
    >;
  const startWith = (event: Record<string, unknown>) =>
    handlers.get("before_agent_start")?.(
      {
        type: "before_agent_start",
        ...event,
      } as unknown as BeforeAgentStartEvent,
      ctx,
    ) as Promise<BeforeAgentStartEventResult | undefined>;
  const start = (prompt: string) => startWith({ messageType: "user", prompt });
  return { input, start, startWith, notify, renderers };
}

describe("mentions wiring", () => {
  it("answers an idle prompt with a mentions message, the prompt untouched", async () => {
    const { input, start } = wired();

    expect(
      await input({ text: "explain @a.ts", source: "interactive" }),
    ).toEqual({ action: "continue" });
    const result = await start("explain @a.ts");

    expect(result).toEqual({
      message: {
        customType: "mentions",
        content: [
          {
            type: "text",
            text: `<file name="${join(cwd, "a.ts")}">\nalpha\nbeta\n</file>\n`,
          },
        ],
        display: true,
        details: {
          files: [{ path: "a.ts", kind: "text", lines: 2, truncated: false }],
        },
      },
    });
  });

  it("transforms a steer instead, and sends no message", async () => {
    const { input } = wired();

    const result = await input({
      text: "also @a.ts",
      source: "interactive",
      streamingBehavior: "steer",
    });

    expect(result).toEqual({
      action: "transform",
      text: `also @a.ts\n\n<file name="${join(cwd, "a.ts")}">\nalpha\nbeta\n</file>\n`,
      images: [],
    });
  });

  it("says what it made of a steer, which is still what the user sent with a question before them", async () => {
    const { input } = wired();
    showQuestion(() => undefined);
    try {
      sentWith("go, see @a.ts", "q1");
      // As `core/answers` hears it, before this.
      arrive("go, see @a.ts", "interactive");
      const result = await input({
        text: "go, see @a.ts",
        source: "interactive",
        streamingBehavior: "steer",
      });
      const made = (result as { text: string }).text;
      expect(made).toContain("alpha");
      expect(questionBefore(made, Date.now())).toEqual({
        question: "q1",
        words: "go, see @a.ts",
      });
    } finally {
      showQuestion(undefined);
    }
  });

  it("leaves a run a custom message starts alone: it has no prompt", async () => {
    const { startWith, notify } = wired();

    const result = await startWith({
      messageType: "custom",
      message: { customType: "orca:context", content: "see @a.ts" },
    });

    expect(result).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it("ignores extension-sourced input, idle or streaming", async () => {
    const { input, start } = wired();

    expect(
      await input({
        text: "see @a.ts",
        source: "extension",
        streamingBehavior: "followUp",
      }),
    ).toEqual({ action: "continue" });
    await input({ text: "see @a.ts", source: "extension" });
    expect(await start("see @a.ts")).toBeUndefined();

    // Only that one prompt: the next interactive one loads again.
    await input({ text: "see @a.ts", source: "interactive" });
    expect(await start("see @a.ts")).toBeDefined();
  });

  it("leaves a command line alone, even once a template expanded it", async () => {
    const { input, start } = wired();

    await input({ text: "/review @a.ts", source: "interactive" });

    expect(await start("Review this: @a.ts")).toBeUndefined();
  });

  it("yields nothing without a mention that resolves, and warns only about a file that would not load", async () => {
    const { input, start, notify } = wired();

    expect(await start("hello @someone, no files")).toBeUndefined();
    expect(
      await input({
        text: "hello @someone",
        source: "interactive",
        streamingBehavior: "steer",
      }),
    ).toEqual({ action: "continue" });
    expect(notify).not.toHaveBeenCalled();

    await writeFile(join(cwd, "blob.bin"), Buffer.from([0, 1, 2]));
    expect(await start("what is @blob.bin")).toBeUndefined();
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      "could not load @blob.bin: unreadable or binary",
      "warning",
    );
  });

  it("renders the files as one row, and never the content", () => {
    const { renderers } = wired();
    const text = (path: string, lines: number, more: object = {}) => ({
      ...{ path, kind: "text", lines, truncated: false },
      ...more,
    });
    const rows = (files: object[], expanded = false) =>
      renderers
        .get("mentions")?.(
          {
            role: "custom",
            customType: "mentions",
            content: "<file>secret</file>",
            display: true,
            timestamp: 0,
            details: { files },
          },
          { expanded, outputPad: 2, keyText: () => "", keyHint: () => "" },
          theme,
        )
        ?.render(80);
    // Indented by pi's own output padding.
    expect(rows([text("src/index.ts", 212)])).toEqual([
      "  File     src/index.ts · 212 lines",
    ]);
    const files = [
      text("src/index.ts", 212),
      text("big.log", 2000, { truncated: true }),
      text("src/", 1, { kind: "directory" }),
      text("shot.png", 0, { kind: "image" }),
    ];
    expect(rows(files)).toEqual([
      "  File     4 files · index.ts, big.log, src, 1 more",
    ]);
    expect(rows(files, true)).toEqual([
      "  File     4 files",
      "           src/index.ts · 212 lines",
      "           big.log · 2000 lines · only its start was loaded",
      "           src/ · 1 entry",
      "           shot.png · image",
    ]);
  });
});
