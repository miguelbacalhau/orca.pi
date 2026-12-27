import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { LiveAgent } from "../../../src/core/subagents/live.ts";
import {
  createTranscriptView,
  streamingTail,
} from "../../../src/core/subagents/view.ts";
import { fixture as events, type PiReducer, piReducer } from "./fixtures/pi.ts";

// Key hints (`ctrl+o to expand`) render empty outside the app, so nothing
// here snapshots them; assertions look for content, not whole frames.

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
} as unknown as Theme;

const plain = (lines: string[]) =>
  lines.map((line) => stripVTControlCharacters(line).trimEnd());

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

function liveAgent(reducer: PiReducer, cwd = tempDir()): LiveAgent {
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
function replies(reducer: PiReducer, labels: string[]): void {
  for (const label of labels) {
    const message = assistantMessage(label);
    reducer.apply({ type: "message_start", message });
    reducer.apply({ type: "message_end", message });
  }
}

describe("transcript view reconciliation", () => {
  it("lands every transition that happened between two frames", () => {
    const all = events("tools");
    const reducer = piReducer();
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
    expect(live).toContain(" Shell    printf 'one\\ntwo\\n'");
    // The edit is drawn from its recorded diff: the cwd has no notes.txt.
    expect(live).toContain(" Write    notes.txt · +1 −1");
    expect(live).not.toMatch(/not found|ENOENT|Could not/i);
    expect(live).toContain("Done: edited the file.");
    // What a command printed shows once expanded, and the change.
    expect(live).not.toMatch(/one\s*\n\s*two/);
    expect(live).not.toContain("hello world");
    view.setToolsExpanded(true);
    const opened = plain(view.render(80, 200, theme)).join("\n");
    expect(opened).toMatch(/one\s*\n\s*two/);
    expect(opened).toContain("-1 hello world");
    expect(opened).toContain("+1 hello — ✓ world");
    view.setToolsExpanded(false);

    // A view opened afterwards draws the same transcript.
    const late = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const hydrated = plain(late.render(80, 200, theme)).join("\n");
    for (const text of [" Read     notes.txt", "Done: edited the file."])
      expect(hydrated).toContain(text);
  });

  it("streams a reply's text as its deltas arrive", () => {
    const all = events("tools");
    const reducer = piReducer();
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

  it("previews a live edit once its arguments complete, as pi does", async () => {
    const all = events("tools");
    const cwd = tempDir();
    fs.writeFileSync(path.join(cwd, "notes.txt"), "hello world\n");
    const reducer = piReducer();
    const requestRender = vi.fn();
    const view = createTranscriptView(liveAgent(reducer, cwd), {
      requestRender,
      toolsExpanded: true,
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
    // The preview reads the file and then asks for a frame to show it.
    await vi.waitFor(() => expect(requestRender).toHaveBeenCalled());
    const drawn = () => plain(view.render(80, 200, theme)).join("\n");
    expect(drawn()).toContain("hello — ✓ world");
    // It is what will be: the row says that it still runs, and no change.
    expect(drawn()).toMatch(/Write {2}… notes\.txt *\n/);
    view.setToolsExpanded(false);
    expect(drawn()).not.toContain("hello — ✓ world");
  });

  it("marks a tool the agent never finished", () => {
    const reducer = piReducer();
    for (const event of events("killed")) reducer.apply(event);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    view.render(80, 200, theme);
    reducer.finalize({ status: "aborted" });
    expect(plain(view.render(80, 200, theme)).join("\n")).toContain(
      "✕ echo started",
    );
    view.setToolsExpanded(true);
    const out = plain(view.render(80, 200, theme)).join("\n");
    expect(out).toContain("started");
    expect(out).toContain("[interrupted — agent exited]");
  });
});

describe("transcript view streaming cost", () => {
  it("draws a streaming reply from its tail, and the settled one whole", () => {
    const reducer = piReducer();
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

describe("transcript view of another harness's tools", () => {
  it("draws a call pi's renderer cannot take with the generic one, and pi's own with pi's", () => {
    const reducer = piReducer();
    const view = createTranscriptView(
      { cwd: tempDir(), transcript: reducer.transcript },
      { requestRender: () => {} },
    );
    const message = {
      role: "assistant",
      content: [
        // Claude Code's Read: the same tool name, other arguments.
        {
          type: "toolCall",
          id: "c1",
          name: "read",
          arguments: { file_path: "/repo/src/claude-shaped.ts", limit: 20 },
        },
        {
          type: "toolCall",
          id: "c2",
          name: "read",
          arguments: { path: "pi-shaped.ts" },
        },
      ],
      stopReason: "toolUse",
    };
    // Streaming: nothing is judged before the arguments are whole.
    reducer.apply({
      type: "message_start",
      message: { ...message, stopReason: "pending" },
    });
    view.render(100, 40, theme);
    reducer.apply({ type: "message_end", message });
    for (const id of ["c1", "c2"])
      reducer.apply({
        type: "tool_execution_end",
        toolCallId: id,
        toolName: "read",
        result: { content: [{ type: "text", text: `body of ${id}` }] },
        isError: false,
      });
    view.setToolsExpanded(true);
    const out = plain(view.render(100, 40, theme)).join("\n");
    // The generic renderer shows the arguments as they are.
    expect(out).toContain("file_path");
    expect(out).toContain("/repo/src/claude-shaped.ts");
    expect(out).toContain("body of c1");
    // Pi's renderer shows its own call line, without the argument names.
    expect(out).toContain(" Read     pi-shaped.ts");
    expect(out).not.toContain('"path"');
    expect(out).toContain("body of c2");
  });
});

describe("transcript view presentation", () => {
  it("strips OSC 133 marks from every row", () => {
    const reducer = piReducer();
    for (const event of events("tools")) reducer.apply(event);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const out = view.render(80, 200, theme).join("\n");
    expect(out).not.toContain("\x1b]133;");
  });

  it("leaves nothing of hidden thinking in a log, but the current thought on its last row", () => {
    const reducer = piReducer();
    replies(reducer, ["before"]);
    const thinking = (text: string, stopReason: string) => ({
      ...assistantMessage(""),
      content: [{ type: "thinking", thinking: text }],
      stopReason,
    });
    reducer.apply({
      type: "message_start",
      message: thinking("**First**\n\nThen the second", "pending"),
    });
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const drawn = () => plain(view.render(40, 10, theme)).filter(Boolean);
    expect(drawn()).toEqual([" before", " Then the second"]);
    // Shown in the log, it is not said twice.
    view.setHideThinking(false);
    expect(drawn()).toEqual([" before", " First", " Then the second"]);
    view.setHideThinking(true);
    // Never more rows than the pane has.
    expect(view.render(40, 2, theme)).toHaveLength(2);
    reducer.apply({
      type: "message_end",
      message: thinking("**First**\n\nThen the second", "stop"),
    });
    expect(drawn()).toEqual([" before"]);
  });

  it("collapses thinking by default and shows it on demand", () => {
    const reducer = piReducer();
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
    const reducer = piReducer();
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
    const reducer = piReducer();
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

  it("draws a child's stderr without its escape sequences", () => {
    const reducer = piReducer();
    reducer.notice("stderr", ["warning\x1b]52;c;aGk=\x07: slow\x1b[2J disk"]);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    const plainTheme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
    } as unknown as Theme;
    const text = view.render(40, 5, plainTheme).join("\n");
    expect(text).toContain("warning: slow disk");
    expect(text).not.toContain("\x1b");
    expect(text).not.toContain("\x07");
  });

  it("draws nothing once disposed", () => {
    const reducer = piReducer();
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

  it("holds its place while messages arrive, across a resize and an expansion", () => {
    const reducer = piReducer();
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

  it("follows the bottom until scrolled, stops at the top, and follows again past the bottom", () => {
    const reducer = piReducer();
    replies(reducer, labels);
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    expect(visible(view.render(40, 10, theme)).at(-1)).toBe("reply 39");
    replies(reducer, ["reply 40"]);
    expect(visible(view.render(40, 10, theme)).at(-1)).toBe("reply 40");
    expect(view.following).toBe(true);

    view.scrollBy(-10_000);
    expect(visible(view.render(40, 10, theme))[0]).toBe("reply 0");
    view.scrollBy(10_000);
    expect(view.following).toBe(true);
    view.scrollBy(-5);
    view.follow();
    expect(view.following).toBe(true);
    expect(visible(view.render(40, 10, theme)).at(-1)).toBe("reply 40");
  });
});

describe("an agent's shell calls", () => {
  it("keeps a row for each command of an agent's log", () => {
    const reducer = piReducer();
    const view = createTranscriptView(liveAgent(reducer), {
      requestRender: () => {},
    });
    for (const id of ["c1", "c2"]) {
      const message = {
        role: "assistant",
        content: [
          { type: "toolCall", id, name: "bash", arguments: { command: id } },
        ],
        stopReason: "toolUse",
      };
      reducer.apply({ type: "message_start", message });
      reducer.apply({ type: "message_end", message });
    }
    const rows = plain(view.render(80, 40, theme)).map((row) => row.trim());
    expect(rows.filter((row) => row.startsWith("Shell"))).toEqual([
      "Shell  … c1",
      "Shell  … c2",
    ]);
    view.dispose();
  });
});
