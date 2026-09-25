import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { LiveAgent } from "../../../src/core/subagents/live.ts";
import {
  createTranscript,
  type TranscriptReducer,
} from "../../../src/core/subagents/transcript.ts";
import { createTranscriptView } from "../../../src/core/subagents/view.ts";

/**
 * Frame cost of the transcript view. Skipped in CI; run by hand with
 * `BENCH=1 bunx vitest run tests/core/subagents/view.bench.test.ts`.
 * The target is under 8 ms a frame at 200 columns.
 */
const TARGET_MS = 8;
const COLUMNS = 200;
const ROWS = 50;

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
} as unknown as Theme;

function agent(reducer: TranscriptReducer): LiveAgent {
  return {
    id: "bench",
    name: "bench",
    description: "",
    sessionId: "s",
    model: null,
    cwd: "/nonexistent",
    status: "running",
    startedAt: 0,
    transcript: reducer.transcript,
  };
}

/** Prose with some markdown, as a model streams it. */
function prose(length: number): string {
  const sentence =
    "The **runner** parses each line once and feeds `both` sinks; ";
  let text = "";
  for (let i = 0; text.length < length; i++)
    text += i % 8 === 7 ? `${sentence}\n\n- item ${i}\n` : sentence;
  return text.slice(0, length);
}

function time(frames: number, frame: () => void): number {
  const start = performance.now();
  for (let i = 0; i < frames; i++) frame();
  return (performance.now() - start) / frames;
}

describe.skipIf(!process.env.BENCH)("transcript view frame cost", () => {
  it("four panes streaming a 20 KB message", () => {
    initTheme("dark");
    const text = prose(20 * 1024);
    const panes = Array.from({ length: 4 }, () => {
      const reducer = createTranscript({ id: "bench" });
      reducer.apply({
        type: "message_start",
        message: { role: "assistant", content: [], stopReason: "pending" },
      });
      reducer.apply({
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 0 },
      });
      return {
        reducer,
        view: createTranscriptView(agent(reducer), {
          requestRender: () => {},
        }),
      };
    });
    const width = Math.floor(COLUMNS / panes.length) - 2;
    let offset = 0;
    const step = 64;
    // Stream up to 20 KB first; only the last frames are timed.
    const frame = () => {
      const delta = text.slice(offset, offset + step);
      offset = (offset + step) % text.length;
      for (const pane of panes) {
        pane.reducer.apply({
          type: "message_update",
          assistantMessageEvent: {
            type: "text_delta",
            contentIndex: 0,
            delta,
          },
        });
        pane.view.render(width, ROWS, theme);
      }
    };
    while (offset + step < text.length) frame();
    const ms = time(50, frame);
    console.log(`4 panes × 20 KB streaming: ${ms.toFixed(2)} ms/frame`);
    expect(ms).toBeLessThan(TARGET_MS);
  });

  it("a 2 000-entry transcript scrolled to its middle", () => {
    initTheme("dark");
    const reducer = createTranscript({ id: "bench" });
    for (let i = 0; i < 1000; i++) {
      const message = {
        role: "assistant",
        content: [
          { type: "text", text: prose(400) },
          {
            type: "toolCall",
            id: `c${i}`,
            name: "bash",
            arguments: { command: `echo ${i}` },
          },
        ],
        stopReason: "toolUse",
      };
      reducer.apply({ type: "message_start", message });
      reducer.apply({ type: "message_end", message });
      reducer.apply({
        type: "tool_execution_start",
        toolCallId: `c${i}`,
        toolName: "bash",
        args: { command: `echo ${i}` },
      });
      reducer.apply({
        type: "tool_execution_end",
        toolCallId: `c${i}`,
        toolName: "bash",
        result: { content: [{ type: "text", text: `${i}\n` }] },
        isError: false,
      });
    }
    expect(reducer.transcript.entries).toHaveLength(2000);
    const view = createTranscriptView(agent(reducer), {
      requestRender: () => {},
    });
    const width = COLUMNS - 2;
    view.render(width, ROWS, theme);
    const first = performance.now();
    view.scrollBy(-40_000);
    view.render(width, ROWS, theme);
    console.log(
      `first scroll to the middle: ${(performance.now() - first).toFixed(1)} ms`,
    );
    const ms = time(50, () => {
      view.scrollBy(1);
      view.render(width, ROWS, theme);
    });
    console.log(`2 000 entries, scrolled: ${ms.toFixed(2)} ms/frame`);
    expect(ms).toBeLessThan(TARGET_MS);
  });
});
