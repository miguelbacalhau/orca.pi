import { describe, expect, it } from "vitest";
import { excerptOf } from "../../../src/workflows/orca/reply-excerpt.ts";

describe("what a reply is shown by", () => {
  it.each([
    // The last line that asks, not the last line.
    [
      "Here is the plan.\n\n**Build plan 1?**\n\n- **Approve:** say yes.\n- **Ask about it:** the plan keeps waiting while I answer.",
      "Build plan 1?",
    ],
    // Of a line with more, the sentence that asks.
    [
      "**1. Which socket?** Two fit.\n\n**2. Should the pier chest's gear roll too?** It holds a book, so I would say no.",
      "Should the pier chest's gear roll too?",
    ],
    [
      "I found two ways. Shall I take the first? It is shorter.",
      "Shall I take the first?",
    ],
    ["Which of them?\nOr both?\n", "Or both?"],
    // Nothing asks: the last line with words, a block of code passed over.
    [
      "It is done.\n\n- **Landed:** `main` has it.\n\n---\n",
      "Landed: main has it.",
    ],
    ["I ran it:\n\n```sh\nls -la ?\n```\n", "I ran it:"],
    ["```\nonly code\n```", "only code"],
    // Markdown's marks go, and what only looks like them stays.
    [
      "> ## See [the docs](https://example.com/a?b=c), _really_, or `obj_start` and snake_case_name",
      "See the docs, really, or obj_start and snake_case_name",
    ],
    ["- [ ] ~~old~~ __new__ 2 * 3 * 4", "old new 2 * 3 * 4"],
    [
      "3) Go to https://example.com/a?b=c now",
      "Go to https://example.com/a?b=c now",
    ],
    // Cleaned: nothing of it moves the cursor, and it is one line.
    ["Two ways:\n\n1. a\n2.  \x1b[31mb\x1b[0m\tor\x07 c?\n```\n\n", "b or c?"],
    ["e.g. the first one? yes", "e.g. the first one? yes"],
    // What is written as code is literal, whatever marks it holds.
    [
      "Should I edit `__init__.py` or `__main__.py`?",
      "Should I edit __init__.py or __main__.py?",
    ],
    [
      "**Run** ``a `b` *c*`` and `**kw` with _care_, not `[x](y)`",
      "Run a `b` *c* and **kw with care, not [x](y)",
    ],
    ["An odd ` one and *this* stays", "An odd ` one and this stays"],
    ["", ""],
    ["***\n---", ""],
  ])("of %j is %j", (said, shown) => {
    expect(excerptOf(said)).toBe(shown);
  });

  // Each of these makes a pattern that looks again from every mark take time
  // with the square of the length: at this size longer than a test gets,
  // where one pass takes a moment. What comes out says that the pass saw
  // all of it.
  it.each([
    ["openers of a link and none that closes", "[", "[".repeat(300)],
    ["links that never close", "[a](", "[a](".repeat(75)],
    ["images that never close", "![", "![".repeat(150)],
    ["strong marks that open and never close", "**a ", "**a ".repeat(75)],
    ["emphasis that opens and never closes", "*a ", "*a ".repeat(100)],
    ["underscores that open and never close", " _a", "_a ".repeat(100)],
    [
      "runs of backticks of two lengths, paired across one another",
      "`a``b",
      "a``bab`ab".repeat(34),
    ],
    ["closing quotes before a blank", '."""" ', '."""" '.repeat(50)],
    ["opening quotes after a blank", '. """"', '. """"'.repeat(50)],
  ])("reads %s in one pass", (_what, piece, starts) => {
    const shown = excerptOf(`${piece.repeat(1_000_000)} end?`);
    // Cut between two words where it has some, and within 300 characters.
    expect(shown.endsWith("…")).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(300);
    const kept = shown.slice(0, -1);
    expect(kept.length).toBeGreaterThan(290);
    expect(starts.startsWith(kept)).toBe(true);
    if (starts.includes(" "))
      expect(`${starts} `.slice(kept.length)).toMatch(/^[,;:.]* /);
  });

  it("gives up on nothing where the marks do close, however many", () => {
    const pairs = 100_000;
    expect(excerptOf(`${"**a** ".repeat(pairs)}?`)).toBe(
      `${"a ".repeat(149)}a…`,
    );
    expect(excerptOf(`${"`_a_` ".repeat(pairs)}?`)).toBe(
      `${"_a_ ".repeat(74)}_a_…`,
    );
    expect(excerptOf(`${"[a](b) ".repeat(pairs)}?`)).toBe(
      `${"a ".repeat(149)}a…`,
    );
  });

  it("is bounded", () => {
    // One word longer than that is cut inside: nothing else can be.
    expect(excerptOf(`${"x".repeat(400)}?`)).toBe(`${"x".repeat(299)}…`);
    // Whatever has words is cut between two of them.
    expect(excerptOf(`Shall I ${"land ".repeat(80)}it?`)).toBe(
      `Shall I ${"land ".repeat(57)}land…`,
    );
  });
});
