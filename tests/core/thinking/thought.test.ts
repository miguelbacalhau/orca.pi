import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { currentThought, fitThought } from "../../../src/core/thinking/api.ts";

const thinking = (text: string) => ({ type: "thinking", thinking: text });

describe("what the model thinks right now", () => {
  it("is the last line of its last thinking that says something", () => {
    expect(currentThought([])).toBeUndefined();
    expect(currentThought([{ type: "text", text: "Hi" }])).toBeUndefined();
    expect(currentThought([thinking(" \n\n")])).toBeUndefined();
    expect(
      currentThought([
        thinking("First"),
        { type: "text", text: "Said" },
        thinking("**Looking at the branches**\n\nThey are   many.\n\n"),
        { type: "toolCall", id: "c", name: "bash", arguments: {} },
      ]),
    ).toBe("They are many.");
    // One that says nothing yet leaves the one before.
    expect(currentThought([thinking("First"), thinking("\n")])).toBe("First");
    expect(currentThought([null, 3, { type: "thinking", thinking: 4 }])).toBe(
      undefined,
    );
  });

  it("has no Markdown marks and no control sequence", () => {
    expect(currentThought([thinking("## **Plan the fix**")])).toBe(
      "Plan the fix",
    );
    expect(currentThought([thinking("- `git log` **first**")])).toBe(
      "git log first",
    );
    expect(currentThought([thinking("a\x1b[2Jb\x07")])).not.toMatch(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: that none is left is the point.
      /[\x1b\x07]/,
    );
  });

  it("reads the end of a long thinking only, and fits one row", () => {
    const long = `${"x".repeat(100_000)}\nThe end of it`;
    expect(currentThought([thinking(long)])).toBe("The end of it");
    for (const width of [0, 1, 5, 40])
      expect(
        visibleWidth(fitThought("漢".repeat(50), width)),
      ).toBeLessThanOrEqual(Math.max(1, width));
    expect(fitThought("Short", 40)).toBe("Short");
  });
});
