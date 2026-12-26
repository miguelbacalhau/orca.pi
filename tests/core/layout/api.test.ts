import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  hyperlink,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  columnWidths,
  fill,
  fitColumns,
  grid,
  padCell,
  padTo,
  plainText,
  section,
  shape,
  visibleText,
  windowed,
  wordsCapped,
  wordsWithin,
} from "../../../src/core/layout/api.ts";

const red = (text: string) => `\x1b[31m${text}\x1b[39m`;

function spyTheme() {
  const fg = vi.fn((_role: string, text: string) => text);
  const bg = vi.fn((_role: string, text: string) => `\x1b[7m${text}\x1b[27m`);
  const bold = (text: string) => text;
  return { theme: { fg, bg, bold } as unknown as Theme, fg, bg };
}

describe("padding", () => {
  it("pads and clips by terminal columns, not string length", () => {
    expect(padTo(red("ab"), 4)).toBe(`${red("ab")}  `);
    expect(visibleWidth(padTo(red("abcdef"), 3))).toBe(3);
    expect(padTo("abc", -1)).toBe("");
  });

  it("pads a cell without ever cutting it", () => {
    const link = hyperlink("#12", "https://example.com/12");
    expect(padCell(link, 5)).toBe(`${link}  `);
    expect(padCell(link, 1)).toBe(link);
  });
});

describe("cutting at a word", () => {
  it("keeps the words that fit whole, with … for the rest, by terminal columns", () => {
    expect(wordsWithin("Build plan 1?", 13)).toBe("Build plan 1?");
    expect(wordsWithin("Build plan 1?", 12)).toBe("Build plan…");
    expect(wordsWithin("Build plan 1?", 6)).toBe("Build…");
    // No mark is left before the …, and a wide character counts as two.
    expect(wordsWithin("checks: drifted", 10)).toBe("checks…");
    expect(wordsWithin("日本 語語 x", 6)).toBe("日本…");
    // Only a first word wider than the room is cut inside.
    expect(wordsWithin("Build plan", 4)).toBe("Bui…");
    expect(wordsWithin("Build", 0)).toBe("");
    // One that fits whole stays whole, where the … has no room beside it.
    expect(wordsWithin("Build plan", 5)).toBe("Build");
    expect(wordsWithin("Build plan", 6)).toBe("Build…");
    expect(wordsWithin("Internationalization support", 20)).toBe(
      "Internationalization",
    );
  });

  it("caps a text of any length by characters, the … included", () => {
    expect(wordsCapped("one two three", 13)).toBe("one two three");
    expect(wordsCapped("one two three", 12)).toBe("one two…");
    expect(wordsCapped("one two, three", 9)).toBe("one two…");
    expect(wordsCapped("x".repeat(40), 10)).toBe(`${"x".repeat(9)}…`);
    // Inside a word wider than all of it, but never inside a character.
    const wide = wordsCapped("😀".repeat(40), 10);
    expect(wide).toBe(`${"😀".repeat(4)}…`);
    expect(wide.isWellFormed()).toBe(true);
    expect(wordsCapped(`${"x".repeat(10)} more`, 10)).toBe("x".repeat(10));
    expect(wordsCapped(`${"x".repeat(11)} more`, 10)).toBe(`${"x".repeat(9)}…`);
    expect(wordsCapped(`${"word ".repeat(1_000_000)}`, 10)).toBe("word word…");
  });
});

describe("grid", () => {
  it("sizes every column to its widest cell and leaves the last ragged", () => {
    expect(
      grid([
        ["a", "bbb", "c"],
        ["aaaa", "b", "cccc"],
      ]),
    ).toEqual(["a     bbb  c", "aaaa  b    cccc"]);
  });

  it("measures styled cells by what they show", () => {
    expect(
      grid([
        [red("a"), "x"],
        ["aaa", "y"],
      ]),
    ).toEqual([`${red("a")}    x`, "aaa  y"]);
  });

  it("drops a column no row fills, and trims a row that ends early", () => {
    expect(
      grid([
        ["a", "", "c", ""],
        ["aa", "", "", ""],
      ]),
    ).toEqual(["a   c", "aa"]);
  });

  it("takes its gap, and nothing at all", () => {
    expect(grid([["a", "b"]], " ")).toEqual(["a b"]);
    expect(grid([])).toEqual([]);
    expect(columnWidths([])).toEqual([]);
  });
});

describe("fitColumns", () => {
  it("keeps full widths while they fit, then cuts the widest first, never below its cap", () => {
    expect(fitColumns([10, 20], [4, 4], 30)).toEqual([10, 20]);
    expect(fitColumns([10, 20], [4, 4], 24)).toEqual([10, 14]);
    expect(fitColumns([10, 20], [4, 4], 16)).toEqual([8, 8]);
    expect(fitColumns([10, 20], [8, 4], 14)).toEqual([8, 6]);
    // Undefined when even the caps do not fit.
    expect(fitColumns([10, 20], [8, 8], 15)).toBeUndefined();
  });
});

describe("windowed", () => {
  const rows = Array.from({ length: 10 }, (_, i) => `r${i}`);
  const more = (count: number) => `+${count}`;

  it("windows around the cursor, an elision row costing one of the depth", () => {
    expect(windowed(rows, 0, 4, more)).toEqual({
      rows: ["r0", "r1", "r2", "+7"],
      selected: 0,
    });
    expect(windowed(rows, 5, 5, more)).toEqual({
      rows: ["+4", "r4", "r5", "r6", "+3"],
      selected: 2,
    });
    expect(windowed(rows, 9, 4, more)).toEqual({
      rows: ["+7", "r7", "r8", "r9"],
      selected: 3,
    });
  });

  it("returns everything that fits untouched, has no selection without a cursor, and no rows without room", () => {
    expect(windowed(rows, 3, 10, more)).toEqual({ rows, selected: 3 });
    expect(windowed(rows, -1, 4, more).selected).toBe(-1);
    expect(windowed(rows, 2, 1, more)).toEqual({
      rows: [rows[2]],
      selected: 0,
    });
    expect(windowed(rows, -1, 1, more)).toEqual({
      rows: [rows[0]],
      selected: -1,
    });
    expect(windowed(rows, 2, 0, more)).toEqual({ rows: [], selected: -1 });
  });
});

describe("section", () => {
  it("boxes its rows at exactly the width, as tall as they are", () => {
    const { theme } = spyTheme();
    expect(section("T", ["one", "two"], 10, theme)).toEqual([
      "┌ T ─────┐",
      "│ one    │",
      "│ two    │",
      "└────────┘",
    ]);
  });

  it("is exactly its height: rows past it clipped, missing ones blank", () => {
    const { theme } = spyTheme();
    expect(section("T", ["one", "two"], 10, theme, { height: 3 })).toHaveLength(
      3,
    );
    const tall = section("T", ["one"], 10, theme, { height: 5 });
    expect(tall).toHaveLength(5);
    expect(tall[2]).toBe("│        │");
  });

  it("accents a focused border and marks the selected row its caller's way", () => {
    const { theme, fg, bg } = spyTheme();
    const lines = section("T", ["one", "two"], 10, theme, {
      focused: true,
      selected: 1,
    });
    expect(lines[2]).toContain("\x1b[7m two    \x1b[27m");
    expect(bg).toHaveBeenCalledExactlyOnceWith("selectedBg", " two    ");
    expect(fg.mock.calls.some(([role]) => role === "borderAccent")).toBe(true);
    expect(fg.mock.calls.some(([role]) => role === "borderMuted")).toBe(false);

    const custom = section("T", ["one"], 10, theme, {
      selected: 0,
      highlight: (row) => red(row),
    });
    expect(custom[1]).toContain(red(" one    "));
  });
});

describe("fill and shape", () => {
  it("is exactly height rows of width columns", () => {
    expect(
      fill(["abcdef", "x", "y"], 3, 2).map(stripTerminalSequences),
    ).toEqual(["abc", "x  "]);
    expect(fill(["x"], 2, 3)).toEqual(["x ", "  ", "  "]);
  });

  it("floors and clamps a screen's shape", () => {
    expect(shape(10.7, -2)).toEqual([10, 0]);
  });
});

describe("visibleText", () => {
  it("draws every control character but the newline and the tab, and drops none", () => {
    expect(visibleText("a\x1b[31mred\x07\r\n\tb\x7f\x9b2J")).toBe(
      "a␛[31mred␇␍\n\tb␡\\x9b2J",
    );
    expect(visibleText("plain ünïcode ✓")).toBe("plain ünïcode ✓");
  });
});

describe("plainText", () => {
  it("drops terminal sequences and control characters, keeping newlines and tabs", () => {
    expect(
      plainText(
        "a\x1b[31mred\x1b[0m\x1b]52;c;aGk=\x07\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\",
      ),
    ).toBe("aredlink");
    expect(plainText("bell\x07 back\b cr\r\nnext\tcol")).toBe(
      "bell back cr\nnext\tcol",
    );
    expect(plainText("lone\x1b esc \x9b[2J c1")).toBe("lone esc [2J c1");
    expect(plainText("plain")).toBe("plain");
  });
});
