import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { webPresentation } from "../../../src/session/web/render.ts";

/** A theme that styles nothing, so a row reads as its text. */
const theme = {
  fg: (_color: string, text: string) => text,
  style: (text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

const { renderCall, renderResult } = webPresentation();

function call(question: string, expanded = false): string[] {
  return (
    renderCall?.({ question }, theme, { expanded } as never).render(60) ?? []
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
    ).render(60) ?? []
  ).map((row) => row.trimEnd());
}

describe("a web_research row", () => {
  it("names the agents' voice, the model and the question on one line", () => {
    expect(call("Which Node.js is the LTS?\nAs of today.")).toEqual([
      " AGENTS  Web research · claude-sonnet-5-6",
      "         Which Node.js is the LTS? +1",
    ]);
    expect(call("Which Node.js is the LTS?\nAs of today.", true)).toEqual([
      " AGENTS  Web research · claude-sonnet-5-6",
      "         Which Node.js is the LTS?",
      "         As of today.",
    ]);
  });

  it("cuts a long question between two words until the row is opened", () => {
    // A cut by characters would end inside a word.
    const long = "which ".repeat(100).trim();
    const [, ...short] = call(long);
    expect(short.join(" ").replace(/\s+/g, " ").trim()).toBe(
      `${"which ".repeat(26).trim()}…`,
    );
    const [, ...whole] = call(long, true);
    expect(whole.join(" ").replace(/\s+/g, " ").trim()).toBe(long);
  });

  it("draws a question as plain text", () => {
    expect(call("a \u001b[31mred\u001b[0m\u0007 one")).toEqual([
      " AGENTS  Web research · claude-sonnet-5-6",
      "         a red one",
    ]);
  });

  it("says what the agent does while it runs", () => {
    expect(result({}, { isPartial: true })).toEqual(["", "Starting…"]);
    expect(
      result(
        { details: { activity: "WebSearch node \u001b[31mlts" } },
        { isPartial: true },
      ),
    ).toEqual(["", "WebSearch node lts"]);
  });

  it("sums the answer up, and shows it only expanded", () => {
    const answer = {
      text: "Node.js 24.\n\nSources:\n- https://nodejs.org",
      details: { links: 1 },
    };
    expect(result(answer, { durationMs: 41_000 })).toEqual([
      "",
      "1 link · 41s",
    ]);
    expect(result({ ...answer, details: { links: 3 } })).toEqual([
      "",
      "3 links",
    ]);
    expect(result(answer, { durationMs: 41_000, expanded: true })).toEqual([
      "",
      "1 link · 41s",
      "",
      "Node.js 24.",
      "",
      "Sources:",
      "- https://nodejs.org",
    ]);
  });

  it("shows why a call failed", () => {
    expect(
      result({ text: "Web research was cancelled." }, { isError: true }),
    ).toEqual(["", "Web research was cancelled."]);
  });
});
