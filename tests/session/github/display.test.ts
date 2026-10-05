import { describe, expect, it } from "vitest";
import type { ReviewThread } from "../../../src/core/github/api.ts";
import {
  checkGlyph,
  hiddenThreadCount,
} from "../../../src/session/github/display.ts";

const thread = (over: Partial<ReviewThread>): ReviewThread => ({
  id: "t",
  path: "a.ts",
  line: 1,
  isResolved: false,
  isOutdated: false,
  diffHunk: "",
  comments: [],
  ...over,
});

describe("hiddenThreadCount", () => {
  it("counts what a default view leaves out: resolved, outdated, and bot threads", () => {
    const bot = { author: "ci", isBot: true, body: "", url: "", createdAt: "" };
    const detail = {
      number: 1,
      headOid: "a",
      threads: [
        thread({}),
        thread({ isResolved: true }),
        thread({ isOutdated: true }),
        thread({ comments: [bot] }),
      ],
      reviews: [],
      conversation: [],
      checks: [],
      truncated: false,
      fetchedAt: 0,
    };
    expect(hiddenThreadCount(detail)).toBe(3);
  });
});

describe("checkGlyph", () => {
  it("draws one character per rollup, and quiet for none", () => {
    expect(
      ["passing", "failing", "pending", "none"].map((c) =>
        checkGlyph(c as never),
      ),
    ).toEqual(["✓", "✕", "●", " "]);
  });
});
