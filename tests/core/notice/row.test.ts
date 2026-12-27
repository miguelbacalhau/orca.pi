import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
  ChatRow,
  closedRow,
  drewOf,
  Hung,
  Lines,
  openedRow,
  type RowSource,
  type RowText,
  setRowPad,
} from "../../../src/core/notice/api.ts";
import {
  ONE_DARK,
  TOOL_COLOR,
  USER_COLOR,
} from "../../../src/core/theme/api.ts";
import { styleThrough } from "../theme/stub.ts";

const tag = (color: string, text: string) => `<${color}>${text}</>`;
/** Every style as a tag, so a test reads what reached which text. */
const tagged = (appearance: "dark" | "light") =>
  ({
    fg: tag,
    style: styleThrough(tag),
    bold: (text: string) => `*${text}*`,
    appearance,
  }) as unknown as Theme;

/** No style at all: widths are the text's own. */
const plain = {
  fg: (_color: string, text: string) => text,
  style: (text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const SHELL: RowSource = { name: "Shell", color: TOOL_COLOR };
const HEALTH: RowSource = { name: "Health", color: USER_COLOR };
const OBJ: RowSource = {
  name: "Obj",
  color: { hue: ONE_DARK.magenta, fallback: "customMessageLabel" },
};

const closed = (source: RowSource, row: RowText, width: number, pad = 1) =>
  closedRow(plain, source, row, pad, width).map((line) => line.trimEnd());

describe("closedRow", () => {
  it("starts every text in the same column, whatever the label and the state", () => {
    for (const [source, row] of [
      [SHELL, { text: "TEXT" }],
      [HEALTH, { text: "TEXT", mark: "look" }],
      [OBJ, { text: "TEXT", mark: "done" }],
      [OBJ, { text: "TEXT", mark: "failed" }],
    ] as [RowSource, RowText][])
      expect(closed(source, row, 80)[0]?.indexOf("TEXT")).toBe(10);
    expect(closed(HEALTH, { text: "Out of date", mark: "look" }, 80)).toEqual([
      " Health ! Out of date",
    ]);
  });

  it("colors the label, the state, the text and the details apart, with nothing inverted", () => {
    const row: RowText = {
      text: "Review",
      details: ["Reading", "astra"],
      mark: "runs",
    };
    expect(closedRow(tagged("dark"), SHELL, row, 0, 200)).toEqual([
      "*<tool>Shell</>*  <accent>…</> <text>Review</><muted> · Reading · astra</>",
    ]);
    expect(closedRow(tagged("light"), OBJ, { text: "x" }, 0, 200)).toEqual([
      "*<customMessageLabel>Obj</>*      <text>x</>",
    ]);
    expect(
      closedRow(
        tagged("dark"),
        OBJ,
        { text: "x", details: ["y"], quiet: true },
        0,
        200,
      ),
    ).toEqual(["*<magenta>Obj</>*      <dim>x</><dim> · y</>"]);
  });

  it("gives up the last detail first and whole, then the text between two words", () => {
    const row = {
      text: "Review the grammar",
      details: ["Reading api.ts", "astra"],
    };
    expect(closed(OBJ, row, 60)).toEqual([
      " Obj      Review the grammar · Reading api.ts · astra",
    ]);
    expect(closed(OBJ, row, 50)).toEqual([
      " Obj      Review the grammar · Reading api.ts",
    ]);
    expect(closed(OBJ, row, 40)).toEqual([" Obj      Review the grammar"]);
    expect(closed(OBJ, row, 25)).toEqual([" Obj      Review the…"]);
  });

  it("wraps a row to be looked at, or that failed, under its text and loses nothing", () => {
    for (const mark of ["look", "failed"] as const) {
      const rows = closed(
        OBJ,
        { text: "P2 blocked on D4", details: ["run /obj status"], mark },
        30,
      );
      expect(rows).toEqual([
        ` Obj    ${mark === "look" ? "!" : "✕"} P2 blocked on D4 ·`,
        "          run /obj status",
      ]);
    }
  });

  it("drops the label where it would take more than the text, and keeps the mark", () => {
    const row: RowText = { text: "lint failed", mark: "failed" };
    expect(closed(SHELL, row, 16)).toEqual([" ✕ lint failed"]);
    expect(closed(SHELL, { text: "lint" }, 16)).toEqual([" lint"]);
    // The empty columns around it go before the mark does.
    const ls: RowText = { text: "ls", mark: "failed" };
    expect(closed(SHELL, ls, 5)).toEqual(["✕ ls"]);
    expect(closed(SHELL, ls, 3)).toEqual(["✕", "ls"]);
    expect(closed(SHELL, ls, 1)).toEqual(["✕", "l", "s"]);
  });

  it("is one line of plain text whatever it is given, and fits every width", () => {
    const text = "a\nb\t\u001b[31mc\u001b[0m";
    expect(closed(SHELL, { text }, 80)).toEqual([" Shell    a b  c"]);
    // What is between two words may be a command's own.
    expect(closed(SHELL, { text: 'echo "a  b"' }, 80)).toEqual([
      ' Shell    echo "a  b"',
    ]);
    for (const mark of [undefined, "runs", "look", "failed"] as const)
      for (const pad of [0, 1])
        for (let width = 0; width < 40; width++)
          for (const row of [closedRow, openedRow].flatMap((draw) =>
            draw(
              plain,
              HEALTH,
              { text: "Setup 漢字 is out", details: ["a detail"], mark },
              pad,
              width,
            ),
          ))
            expect(visibleWidth(row)).toBeLessThanOrEqual(width);
  });
});

describe("ChatRow", () => {
  it("hangs what is under an open row at its text, without the empty rows around it", () => {
    const row = new ChatRow(
      plain,
      OBJ,
      {
        row: { text: "Created", details: ["a title that is long"] },
        opened: true,
        body: [
          new Lines(["", "feature/x", "", "one two three four"]),
          new Lines([""]),
        ],
      },
      1,
    );
    expect(row.render(26).map((line) => line.trimEnd())).toEqual([
      " Obj      Created · a",
      "          title that is",
      "          long",
      "          feature/x",
      "",
      "          one two three",
      "          four",
    ]);
  });

  it("says whether it is a line of the log, which its neighbours touch", () => {
    const row = { text: "x" };
    const drawn = (content: ConstructorParameters<typeof ChatRow>[2]) => {
      const component = new ChatRow(plain, OBJ, content, 1);
      component.render(60);
      return drewOf(component);
    };
    expect(drawn({ row })).toBe("closed");
    expect(drawn({ row, opened: true, body: [new Lines([""])] })).toBe(
      "closed",
    );
    expect(drawn({ row, body: [new Lines(["y"])] })).toBe("apart");
  });

  it("follows Pi's pad where its drawer is not told it, and draws once per width", () => {
    const row = new ChatRow(plain, OBJ, { row: { text: "x" } });
    try {
      const first = row.render(60);
      expect(first).toEqual([" Obj      x"]);
      expect(row.render(60)).toBe(first);
      setRowPad(0);
      expect(row.render(60)).toEqual(["Obj      x"]);
    } finally {
      setRowPad(1);
    }
  });
});

describe("Hung", () => {
  it("passes a click on at the place of what it hangs", () => {
    const seen: unknown[] = [];
    const part = {
      render: () => ["", "one", "two"],
      invalidate() {},
      handleMouse: (event: { x: number; y: number; width: number }) => {
        seen.push([event.x, event.y, event.width]);
        return { handled: true };
      },
    } as unknown as Component;
    const hung = new Hung(plain, OBJ, part, 1);
    expect(hung.render(40)).toHaveLength(2);
    const click = (x: number) =>
      hung.handleMouse({ x, y: 1, width: 40 } as never);
    expect(click(12)).toEqual({ handled: true });
    expect(click(3)).toBeUndefined();
    expect(seen).toEqual([[2, 2, 29]]);
  });
});
