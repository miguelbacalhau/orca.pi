import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createJsonlReader } from "../../../src/core/subagents/events.ts";
import type { LiveAgent } from "../../../src/core/subagents/live.ts";
import {
  createTranscript,
  type TranscriptReducer,
} from "../../../src/core/subagents/transcript.ts";
import {
  createTranscriptView,
  streamingTail,
} from "../../../src/core/subagents/view.ts";

// Key hints (`ctrl+o to expand`) render empty outside the app, so nothing
// here snapshots them; assertions look for content, not whole frames.

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
} as unknown as Theme;

const plain = (lines: string[]) =>
  lines.map((line) => stripVTControlCharacters(line).trimEnd());
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-view-"));
  tempDirs.push(dir);
  return dir;
}

beforeAll(() => {
  initTheme("dark");
});

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function events(name: string): Record<string, unknown>[] {
  const text = fs.readFileSync(
    path.join(import.meta.dirname, "fixtures", `${name}.jsonl`),
    "utf8",
  );
  return createJsonlReader().feed(text) as Record<string, unknown>[];
}

function liveAgent(reducer: TranscriptReducer, cwd = tempDir()): LiveAgent {
  return {
    id: "agent-1",
    name: "worker",
    description: "",
    sessionId: "s",
    model: null,
    cwd,
    status: "running",
    startedAt: 0,
    transcript: reducer.transcript,
  };
}

function assistantMessage(text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  };
}

/** One settled single-line reply per label. */
function replies(reducer: TranscriptReducer, labels: string[]): void {
  for (const label of labels) {
    const message = assistantMessage(label);
    reducer.apply({ type: "message_start", message });
    reducer.apply({ type: "message_end", message });
  }
}

describe("transcript view reconciliation", () => {
  it("lands every transition that happened between two frames", () => {
    const all = events("tools");
    const reducer = createTranscript({ id: "agent-1" });
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const firstAssistant = all.findIndex(
      (e) =>
        e.type === "message_start" &&
        (e.message as { role: string }).role === "assistant",
    );
    for (const event of all.slice(0, firstAssistant + 1)) reducer.apply(event);
    view.render(80, 200, theme);

    // Deltas, tool calls, executions, results, and two more replies, unseen.
    for (const event of all.slice(firstAssistant + 1)) reducer.apply(event);
    const live = plain(view.render(80, 200, theme)).join("\n");

    expect(live).toContain("I'll read the file, then run a command.");
    expect(live).toContain("$ printf 'one\\ntwo\\n'");
    expect(live).toMatch(/one\s*\n\s*two/);
    expect(live).toContain("+1 hello — ✓ world");
    expect(live).toContain("Done: edited the file.");

    // A view opened afterwards draws the same transcript.
    const late = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const hydrated = plain(late.render(80, 200, theme)).join("\n");
    for (const text of ["read notes.txt", "Done: edited the file."])
      expect(hydrated).toContain(text);
  });

  it("streams a reply's text as its deltas arrive", () => {
    const all = events("tools");
    const reducer = createTranscript({ id: "agent-1" });
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const lastStart = all.findLastIndex((e) => e.type === "message_start");
    const deltas = all
      .map((e, index) => ({ e, index }))
      .filter(
        ({ e, index }) =>
          index > lastStart &&
          e.type === "message_update" &&
          (e.assistantMessageEvent as { type: string }).type === "text_delta",
      );
    const first = deltas[0]?.index ?? 0;
    for (const event of all.slice(0, first + 1)) reducer.apply(event);
    const partial = plain(view.render(80, 200, theme)).join("\n");
    expect(partial).toContain("Done:");
    expect(partial).not.toContain("- two");
    for (const event of all.slice(first + 1)) reducer.apply(event);
    expect(plain(view.render(80, 200, theme)).join("\n")).toContain("- two");
  });

  it("hydrates a settled edit from its recorded diff, even with the file gone", () => {
    const reducer = createTranscript({ id: "agent-1" });
    for (const event of events("tools")) reducer.apply(event);
    // The worktree the agent edited no longer has the file.
    const view = createTranscriptView(liveAgent(reducer, tempDir()), {
      requestRender: () => {},
    });
    const out = plain(view.render(80, 200, theme)).join("\n");
    expect(out).toContain("-1 hello world");
    expect(out).toContain("+1 hello — ✓ world");
    expect(out).not.toMatch(/not found|ENOENT|Could not/i);
  });

  it("previews a live edit once its arguments complete, as pi does", async () => {
    const all = events("tools");
    const cwd = tempDir();
    fs.writeFileSync(path.join(cwd, "notes.txt"), "hello world\n");
    const reducer = createTranscript({ id: "agent-1" });
    const requestRender = vi.fn();
    const view = createTranscriptView(liveAgent(reducer, cwd), {
      requestRender,
    });
    const editEnd = all.findIndex(
      (e) =>
        e.type === "message_end" &&
        JSON.stringify(e.message).includes("call_edit"),
    );
    for (const event of all.slice(0, editEnd)) reducer.apply(event);
    view.render(80, 200, theme);
    reducer.apply(all[editEnd]);
    view.render(80, 200, theme);
    await flush();
    // The preview read the file and asked for a frame to show it.
    expect(requestRender).toHaveBeenCalled();
    expect(plain(view.render(80, 200, theme)).join("\n")).toContain(
      "hello — ✓ world",
    );
  });

  it("marks a tool the agent never finished", () => {
    const reducer = createTranscript({ id: "agent-1" });
    for (const event of events("killed")) reducer.apply(event);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    view.render(80, 200, theme);
    reducer.finalize({ status: "aborted" });
    const out = plain(view.render(80, 200, theme)).join("\n");
    expect(out).toContain("started");
    expect(out).toContain("[interrupted — agent exited]");
  });
});

describe("transcript view streaming cost", () => {
  it("draws a streaming reply from its tail, and the settled one whole", () => {
    const reducer = createTranscript({ id: "agent-1" });
    const paragraphs = Array.from({ length: 400 }, (_, i) => `para ${i}`);
    const message = {
      ...assistantMessage(paragraphs.join("\n\n")),
      stopReason: "pending",
    };
    reducer.apply({ type: "message_start", message });
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    view.render(40, 10, theme);
    // Any change re-syncs the reply at the pane's size.
    reducer.apply({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "\n\npara 400",
      },
    });
    const streaming = plain(view.render(40, 10, theme)).join("\n");
    expect(streaming).toContain("para 400");
    view.scrollBy(-10_000);
    expect(plain(view.render(40, 10, theme)).join("\n")).not.toContain(
      "para 0\n",
    );

    const final = assistantMessage(`${paragraphs.join("\n\n")}\n\npara 400`);
    reducer.apply({ type: "message_end", message: final });
    view.scrollBy(-10_000);
    expect(plain(view.render(40, 10, theme))[1]).toBe(" para 0");
  });

  it("cuts at a paragraph break and keeps every tool call", () => {
    const text = `${"a".repeat(100)}\n\n${"b".repeat(40)}`;
    const cut = streamingTail(
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t".repeat(500) },
          { type: "toolCall", id: "c", name: "read", arguments: {} },
          { type: "text", text },
        ],
      } as never,
      50,
    );
    expect(cut.content).toEqual([
      { type: "toolCall", id: "c", name: "read", arguments: {} },
      { type: "text", text: `…\n\n${"b".repeat(40)}` },
    ]);
  });
});

describe("transcript view presentation", () => {
  it("strips OSC 133 marks from every row", () => {
    const reducer = createTranscript({ id: "agent-1" });
    for (const event of events("tools")) reducer.apply(event);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const out = view.render(80, 200, theme).join("\n");
    expect(out).not.toContain("\x1b]133;");
  });

  it("collapses thinking by default and shows it on demand", () => {
    const reducer = createTranscript({ id: "agent-1" });
    for (const event of events("tools")) reducer.apply(event);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    expect(plain(view.render(80, 200, theme)).join("\n")).not.toContain(
      "Let me look at the file first.",
    );
    view.setHideThinking(false);
    expect(plain(view.render(80, 200, theme)).join("\n")).toContain(
      "Let me look at the file first.",
    );
  });

  it("collapses a long prompt to its size and expands it with the tools", () => {
    const reducer = createTranscript({ id: "agent-1" });
    const prompt = Array.from({ length: 1204 }, (_, i) => `line ${i}`).join(
      "\n",
    );
    reducer.apply({
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    });
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const collapsed = plain(view.render(80, 20, theme));
    expect(collapsed.join("\n")).toMatch(/▸ prompt · 11 KB · 1 204 lines/);
    view.setToolsExpanded(true);
    expect(plain(view.render(80, 20, theme)).join("\n")).toContain("line 1203");
  });

  it("redraws in a new theme when the theme changes", () => {
    const reducer = createTranscript({ id: "agent-1" });
    reducer.notice("stderr", ["warning: slow disk"]);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const tagged = (tag: string) =>
      ({
        fg: (_color: string, text: string) => `${tag}${text}`,
        bg: (_color: string, text: string) => text,
      }) as unknown as Theme;
    expect(view.render(40, 5, tagged("A:")).join("")).toContain(
      "A:warning: slow disk",
    );
    expect(view.render(40, 5, tagged("B:")).join("")).toContain(
      "B:warning: slow disk",
    );
  });

  it("draws nothing once disposed", () => {
    const reducer = createTranscript({ id: "agent-1" });
    replies(reducer, ["hello"]);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    expect(view.render(40, 5, theme).length).toBeGreaterThan(0);
    view.dispose();
    expect(view.render(40, 5, theme)).toEqual([]);
  });
});

describe("transcript view scrolling", () => {
  const labels = Array.from({ length: 40 }, (_, i) => `reply ${i}`);
  /** The labels visible in a frame, top to bottom. */
  const visible = (lines: string[]) =>
    plain(lines).flatMap((line) => line.match(/reply \d+/g) ?? []);

  it("follows the bottom until scrolled", () => {
    const reducer = createTranscript({ id: "agent-1" });
    replies(reducer, labels);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    expect(visible(view.render(40, 10, theme)).at(-1)).toBe("reply 39");
    replies(reducer, ["reply 40"]);
    expect(visible(view.render(40, 10, theme)).at(-1)).toBe("reply 40");
    expect(view.following).toBe(true);
  });

  it("holds its place while messages arrive, across a resize and an expansion", () => {
    const reducer = createTranscript({ id: "agent-1" });
    replies(reducer, labels);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    view.render(40, 10, theme);
    view.scrollBy(-30);
    expect(view.following).toBe(false);
    const before = visible(view.render(40, 10, theme));
    const top = before[0];

    replies(reducer, ["reply 40", "reply 41"]);
    expect(visible(view.render(40, 10, theme))).toEqual(before);

    expect(visible(view.render(25, 10, theme))[0]).toBe(top);
    view.setToolsExpanded(true);
    expect(visible(view.render(40, 10, theme))[0]).toBe(top);
    view.setHideThinking(false);
    expect(visible(view.render(40, 10, theme))[0]).toBe(top);
  });

  it("stops at the top and follows again past the bottom", () => {
    const reducer = createTranscript({ id: "agent-1" });
    replies(reducer, labels);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    view.render(40, 10, theme);
    view.scrollBy(-10_000);
    expect(visible(view.render(40, 10, theme))[0]).toBe("reply 0");
    view.scrollBy(10_000);
    expect(view.following).toBe(true);
    view.scrollBy(-5);
    view.follow();
    expect(view.following).toBe(true);
    expect(visible(view.render(40, 10, theme)).at(-1)).toBe("reply 39");
  });
});
