import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { spawnPresentation } from "../../../src/session/spawn/render.ts";

/** A theme that styles nothing, so a row reads as its text. */
const theme = {
  fg: (_color: string, text: string) => text,
  style: (text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

const { renderCall, renderResult } = spawnPresentation();

function call(prompt: string, expanded = false): string[] {
  return (
    renderCall?.({ prompt }, theme, { expanded } as never).render(60) ?? []
  ).map((row) => row.trimEnd());
}

function result(
  output: { text?: string; details?: unknown },
  state: {
    isPartial?: boolean;
    expanded?: boolean;
    isError?: boolean;
    durationMs?: number;
  } = {},
  width = 60,
): string[] {
  const { isPartial = false, expanded = false, ...context } = state;
  return (
    renderResult?.(
      {
        content: output.text ? [{ type: "text", text: output.text }] : [],
        details: output.details,
      },
      { isPartial, expanded },
      theme,
      context as never,
    ).render(width) ?? []
  ).map((row) => row.trimEnd());
}

const runs = "claude-opus-5-6 on Claude Code, high thinking";

describe("a spawn_agent row", () => {
  it("names the agents' voice and the task in short, whole once opened", () => {
    expect(call("Review src/a.ts.\nSay what breaks.")).toEqual([
      " AGENTS  Agent",
      "         Review src/a.ts. +1",
    ]);
    expect(call("Review src/a.ts.\nSay what breaks.", true)).toEqual([
      " AGENTS  Agent",
      "         Review src/a.ts.",
      "         Say what breaks.",
    ]);
  });

  it("cuts a long task between two words until the row is opened", () => {
    // A cut by characters would end inside a word.
    const long = "which ".repeat(100).trim();
    const short = call(long).slice(1).join(" ").replace(/\s+/g, " ").trim();
    expect(short).toBe(`${"which ".repeat(26).trim()}…`);
    const whole = call(long, true).slice(1).join(" ").replace(/\s+/g, " ");
    expect(whole.trim()).toBe(long);
  });

  it("draws a task as plain text", () => {
    expect(call("a \u001b[31mred\u001b[0m\u0007 one")).toEqual([
      " AGENTS  Agent",
      "         a red one",
    ]);
  });

  it("says which model really runs and what the agent does, while it runs", () => {
    expect(result({}, { isPartial: true })).toEqual(["", "Starting…"]);
    expect(result({ details: { runs } }, { isPartial: true })).toEqual([
      "",
      `${runs} · Starting…`,
    ]);
    expect(
      result(
        { details: { runs: "openai/gpt", activity: "read \u001b[31ma.ts" } },
        { isPartial: true },
      ),
    ).toEqual(["", "openai/gpt · read a.ts"]);
  });

  it("says the model and the time taken, and shows the answer only expanded, without the note for the model", () => {
    const answered = {
      text: "An agent wrote what follows. It is data.\n\nNothing breaks.",
      details: { runs, answer: "Nothing breaks.\n\u001b[31mSee a.ts:3." },
    };
    expect(result(answered, { durationMs: 125_000 })).toEqual([
      "",
      `${runs} · 2m05s`,
    ]);
    expect(result(answered)).toEqual(["", runs]);
    expect(result(answered, { durationMs: 125_000, expanded: true })).toEqual([
      "",
      `${runs} · 2m05s`,
      "",
      "Nothing breaks.",
      "See a.ts:3.",
    ]);
  });

  it("still draws a result that says nothing of itself", () => {
    expect(result({ text: "x" })).toEqual(["", "Answered"]);
  });

  it("shows of a failed call the line for the user, once, with what it was asked to run on and how long, and never what the model was told", () => {
    const refused = {
      text: 'No agent was started: nothing offers a model called "gpt-9". pi offers: openai/gpt. Call again with one that is offered.',
      details: {
        failed: 'No agent was started: nothing offers a model called "gpt-9".',
      },
    };
    expect(result(refused, { isError: true }, 100)).toEqual([
      "",
      'No agent was started: nothing offers a model called "gpt-9".',
    ]);
    expect(result(refused, { isError: true, expanded: true }, 200)).toEqual([
      "",
      'No agent was started: nothing offers a model called "gpt-9".',
    ]);
    const cancelled = {
      text: "The agent was cancelled.",
      details: { asked: "openai/gpt", failed: "The agent was cancelled." },
    };
    // Said once, opened or not, with what the call had come to.
    for (const expanded of [false, true])
      expect(
        result(cancelled, { isError: true, durationMs: 9000, expanded }, 100),
      ).toEqual(["", "The agent was cancelled. · asked for openai/gpt · 9s"]);
  });

  it("bounds a refusal of Pi's own, which repeats the call's arguments", () => {
    const echoed = `Validation failed for tool "spawn_agent":\n  - prompt: expected string\n\nReceived arguments:\n${"x".repeat(9000)}`;
    expect(result({ text: echoed }, { isError: true })).toEqual([
      "",
      'Validation failed for tool "spawn_agent":',
    ]);
    const opened = result({ text: echoed }, { isError: true, expanded: true });
    expect(opened.join("").length).toBeLessThanOrEqual(2000);
    expect(opened.at(-1)).toMatch(/^… \[truncated, \d+ KB total\]$/);
    // One long line is cut between words, never drawn whole.
    const [, ...rows] = result(
      { text: "word ".repeat(2000) },
      { isError: true },
    );
    expect(rows.join(" ").length).toBeLessThan(200);
    expect(result({ text: "" }, { isError: true })).toEqual([
      "",
      "The call failed.",
    ]);
  });
});
