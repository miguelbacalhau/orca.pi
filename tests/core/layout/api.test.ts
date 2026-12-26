import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  hyperlink,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  beside,
  columnWidths,
  fill,
  fitColumns,
  grid,
  hintRow,
  listBox,
  listHeight,
  padCell,
  padTo,
  plainText,
  screenOf,
  section,
  shape,
  textBox,
  visibleText,
  windowed,
  withPreview,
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

/** Every size a terminal may have, the tiny ones included. */
const SIZES: [number, number][] = [
  [120, 30],
  [119, 30],
  [80, 24],
  [80, 18],
  [40, 8],
  [12, 4],
  [6, 3],
  [3, 2],
  [1, 1],
  [0, 0],
];
const exact = (lines: string[], width: number, height: number): void => {
  expect(lines).toHaveLength(height);
  for (const line of lines) expect(visibleWidth(line)).toBe(width);
};

describe("the hint row", () => {
  const { theme } = spyTheme();
  const RIGHT = ["? keys", "esc close"];
  const text = (left: string[], width: number) =>
    stripTerminalSequences(hintRow(left, RIGHT, width, theme));

  it("has what acts on the left and the way out at the right end", () => {
    const row = text(["enter open", "x hide"], 60);
    expect(row).toHaveLength(60);
    expect(row.startsWith(" enter open · x hide ")).toBe(true);
    expect(row.endsWith("? keys · esc close ")).toBe(true);
  });

  it("drops the least needed whole, and never the way out", () => {
    expect(text(["enter open", "x hide"], 38).trim()).toMatch(
      /^enter open {2,}\? keys · esc close$/,
    );
    expect(text(["enter open", "x hide"], 30).trim()).toBe(
      "? keys · esc close",
    );
    // The right end stays whole down to its own columns: its margin goes first.
    expect(text(["enter open"], 19)).toBe("? keys · esc close ");
    expect(text(["enter open"], 18)).toBe("? keys · esc close");
    expect(text(["enter open"], 17).trim()).toBe("esc close");
    // Then the keys screen goes, and escape is said to the last column.
    expect(text(["enter open"], 12).trim()).toBe("esc close");
    expect(text(["enter open"], 10)).toBe("esc close ");
    expect(text(["enter open"], 5)).toBe("esc c");
    expect(text(["enter open"], 0)).toBe("");
  });

  it("always says escape, at every width that has room for the word", () => {
    for (let width = 3; width <= 140; width++) {
      const row = text(
        ["enter open", "x hide", "a archive", "c config"],
        width,
      );
      expect(visibleWidth(row)).toBe(width);
      expect(row).toContain("esc");
    }
  });
});

describe("a list in its box", () => {
  const rows = ["one", "two", "three", "four", "five", "six"];
  const draw = (over: Partial<Parameters<typeof listBox>[3]> = {}) => {
    const { theme, bg } = spyTheme();
    const frame = listBox("Things · 6", rows, theme, {
      width: 30,
      height: 8,
      focused: true,
      cursor: 1,
      ...over,
    });
    return { ...frame, text: frame.lines.map(stripTerminalSequences), bg };
  };

  it("marks the cursor's row with › and the bar while it has the focus", () => {
    const frame = draw();
    expect(frame.text[0]).toMatch(/^┌ Things · 6 ─+┐$/);
    expect(frame.text[1]).toMatch(/^│ {3}one +│$/);
    expect(frame.text[2]).toMatch(/^│ › two +│$/);
    expect(frame.shown).toBe(1);
    expect(frame.room).toBe(6);
    expect(frame.bg).toHaveBeenCalledTimes(1);
    expect(frame.lines[2]).toContain("\x1b[7m");
  });

  it("keeps a › without the bar while another box has the focus", () => {
    const frame = draw({ focused: false });
    expect(frame.text[2]).toMatch(/^│ › two +│$/);
    expect(frame.bg).not.toHaveBeenCalled();
    expect(frame.shown).toBe(1);
  });

  it("keeps what is said of the whole list on its last rows, and a row for the list", () => {
    const frame = draw({ aside: ["2 left out"], height: 6 });
    expect(frame.text.at(-2)).toMatch(/^│ 2 left out +│$/);
    expect(frame.room).toBe(3);
    expect(frame.text.join("\n")).toContain("› two");
    expect(frame.text.join("\n")).toContain("more");
    // One row inside: the list has it, and the aside waits.
    const tight = draw({ aside: ["2 left out"], height: 3 });
    expect(tight.text[1]).toMatch(/^│ › two +│$/);
    expect(tight.shown).toBe(1);
  });

  it("says once that it is empty, and shows no cursor", () => {
    const { theme } = spyTheme();
    const frame = listBox("Things", [], theme, {
      width: 30,
      height: 5,
      focused: true,
      cursor: 0,
      empty: "Nothing here.",
    });
    const text = frame.lines.map(stripTerminalSequences);
    expect(text[1]).toMatch(/^│ Nothing here\. +│$/);
    expect(text.join("\n")).not.toContain("›");
    expect(frame.shown).toBe(-1);
  });

  it("says that it is empty in one row, though an item would take two, and before what is said of the list", () => {
    const { theme } = spyTheme();
    const said = (height: number, aside: string[] = []) =>
      listBox("Things", [], theme, {
        width: 30,
        height,
        span: 2,
        empty: "Nothing here.",
        aside,
      }).lines.map(stripTerminalSequences);
    expect(said(3)[1]).toMatch(/^│ Nothing here\. +│$/);
    expect(said(3, ["2 left out"])[1]).toMatch(/^│ Nothing here\. +│$/);
    const both = said(4, ["2 left out"]);
    expect(both[1]).toMatch(/^│ Nothing here\. +│$/);
    expect(both[2]).toMatch(/^│ 2 left out +│$/);
    expect(said(2).join("\n")).not.toContain("Nothing");
  });

  it("gives an item of two rows the bar on both, and windows by items", () => {
    const frame = draw({ span: 2, height: 8, cursor: 2 });
    expect(frame.room).toBe(3);
    expect(frame.bg).toHaveBeenCalledTimes(2);
    expect(frame.shown).toBe(2);
    const at = frame.text.findIndex((line) => line.includes("› five"));
    expect(frame.text[at + 1]).toMatch(/^│ {3}six +│$/);
  });

  it("shows no cursor that it has no row for, and is exact at every size", () => {
    for (const [width, height] of SIZES) {
      const frame = draw({ width, height, aside: ["left out"] });
      exact(frame.lines, width, height);
      if (height < 3 || width < 6) expect(frame.shown).toBe(-1);
      else
        expect(frame.text.some((line) => line.includes("›"))).toBe(
          frame.shown === 1,
        );
    }
  });

  it("wants its rows, a blank one and its asides, between its borders", () => {
    expect(listHeight(3)).toBe(5);
    expect(listHeight(3, 1)).toBe(7);
    expect(listHeight(0)).toBe(3);
    expect(listHeight(4, 0, 2)).toBe(10);
  });
});

describe("a text in its box", () => {
  const text = Array.from({ length: 20 }, (_, index) => `line ${index}`);
  it("scrolls, never past the end, and counts what is below", () => {
    const { theme } = spyTheme();
    const draw = (offset: number) => {
      const frame = textBox("A text", text, offset, theme, {
        width: 30,
        height: 7,
        focused: true,
      });
      return { ...frame, text: frame.lines.map(stripTerminalSequences) };
    };
    const top = draw(0);
    expect(top.room).toBe(5);
    expect(top.text[1]).toMatch(/^│ line 0 +│$/);
    expect(top.text.at(-1)).toMatch(/15 more below ─┘$/);
    expect(top.below).toBe(15);
    const end = draw(999);
    expect(end.offset).toBe(15);
    expect(end.below).toBe(0);
    // A box that no key scrolls says how much is left out to whoever asks, not in its border.
    const still = textBox("A text", text, 0, theme, {
      width: 30,
      height: 7,
      counted: false,
    });
    expect(still.below).toBe(15);
    expect(stripTerminalSequences(still.lines.at(-1) ?? "")).toMatch(/^└─+┘$/);
    expect(end.text.at(-2)).toMatch(/^│ line 19 +│$/);
    expect(end.text.at(-1)).toMatch(/^└─+┘$/);
  });

  it("wraps a long row, keeps a blank one, and pins its asides", () => {
    const { theme } = spyTheme();
    const frame = textBox(
      "A text",
      ["one two three four five six seven", "", "end"],
      0,
      theme,
      { width: 20, height: 9, aside: ["about"] },
    );
    const rows = frame.lines.map(stripTerminalSequences);
    expect(rows[1]).toMatch(/^│ one two three +│$/);
    expect(rows[2]).toMatch(/^│ four five six +│$/);
    expect(rows[3]).toMatch(/^│ seven +│$/);
    expect(rows[4]).toMatch(/^│ +│$/);
    expect(rows[5]).toMatch(/^│ end +│$/);
    expect(rows.at(-2)).toMatch(/^│ about +│$/);
  });

  it("cuts a title and an aside that are too long after a whole word, and says with … that it did", () => {
    const { theme } = spyTheme();
    const title = `Notifications · 4 · ${theme.fg("warning", "1 needs you")}`;
    const aside = ["It waits for your answer: enter opens it"];
    for (const frame of [
      textBox(title, ["a"], 0, theme, { width: 32, height: 5, aside }),
      listBox(title, ["a"], theme, { width: 32, height: 5, aside }),
    ]) {
      const rows = frame.lines.map(stripTerminalSequences);
      expect(rows[0]).toMatch(/^┌ Notifications · 4 · 1 needs… ─*┐$/);
      expect(rows.at(-2)).toMatch(/^│ It waits for your answer… +│$/);
      exact(frame.lines, 32, 5);
    }
    // A plain section cuts its title the same way.
    expect(
      stripTerminalSequences(
        section("Status of feature-x · 12 changed", [], 26, theme)[0] ?? "",
      ),
    ).toMatch(/^┌ Status of feature-x… ─*┐$/);
    // Never a separator with nothing after it.
    expect(
      stripTerminalSequences(
        listBox("Health · 4 open · 1 stops a build", [], theme, {
          width: 22,
          height: 3,
        }).lines[0] ?? "",
      ),
    ).toMatch(/^┌ Health · 4 open… ─+┐$/);
  });

  it("is exact at every size", () => {
    const { theme } = spyTheme();
    for (const [width, height] of SIZES)
      exact(
        textBox("A text", text, 3, theme, { width, height, aside: ["a"] })
          .lines,
        width,
        height,
      );
  });
});

describe("a list and its preview", () => {
  it("are beside each other from 120 columns, and above each other under that", () => {
    expect(withPreview(120, 29, { beside: 72, rows: 10 })).toEqual({
      list: { width: 72, height: 29 },
      preview: { width: 48, height: 29 },
    });
    expect(withPreview(119, 29, { beside: 72, rows: 10 })).toEqual({
      list: { width: 119, height: 10 },
      preview: { width: 119, height: 19 },
    });
    expect(withPreview(80, 23, { beside: 72, rows: 10 })).toEqual({
      list: { width: 80, height: 10 },
      preview: { width: 80, height: 13 },
    });
  });

  it("leave the list alone where both do not fit, and keep the preview its floor", () => {
    expect(withPreview(80, 8, { beside: 72, rows: 5 })).toEqual({
      list: { width: 80, height: 8 },
    });
    expect(withPreview(80, 14, { beside: 72, rows: 40 })).toEqual({
      list: { width: 80, height: 14 },
    });
    expect(withPreview(80, 23, { beside: 72, rows: 40 })).toEqual({
      list: { width: 80, height: 14 },
      preview: { width: 80, height: 9 },
    });
  });
});

describe("a whole screen", () => {
  it("has the hint on its last row whatever is above, at every size", () => {
    for (const [width, height] of SIZES) {
      const lines = screenOf(["a", "b", "c"], "hint", width, height);
      exact(lines, width, height);
      if (height > 0 && width >= 4) expect(lines.at(-1)?.trim()).toBe("hint");
    }
  });

  it("puts blocks side by side, row by row", () => {
    expect(beside([["ab", "cd"], ["x"]], 2)).toEqual(["abx", "cd"]);
  });

  it("says in the bottom border what a section was given to say there", () => {
    const { theme } = spyTheme();
    const lines = section("T", ["a"], 20, theme, { foot: "3 more below" });
    expect(stripTerminalSequences(lines.at(-1) ?? "")).toBe(
      "└─── 3 more below ─┘",
    );
    expect(visibleWidth(lines.at(-1) ?? "")).toBe(20);
  });
});
