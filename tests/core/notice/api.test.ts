import type {
  CustomEntry,
  ExtensionAPI,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  announce,
  ChipLines,
  chip,
  errorMessage,
  type NoticeSource,
  registerNotices,
  renderNotice,
} from "../../../src/core/notice/api.ts";

const ORCA: NoticeSource = {
  name: "orca",
  color: { key: "modeOrca", fallback: ["customMessageLabel"] },
};

/**
 * A theme that defines every key but `modeAbsent` and draws each style as a
 * visible tag, so a test reads which color and style reached which text.
 * Tags are plain characters: layout tests use `plain` instead.
 */
const tagged = {
  fg: (color: string, text: string) => `<${color}>${text}</>`,
  bold: (text: string) => `*${text}*`,
  inverse: (text: string) => `[${text}]`,
  getFgAnsi: (color: string) => {
    if (color === "modeAbsent") throw new Error(`Unknown color: ${color}`);
    return "";
  },
} as unknown as Theme;

/** A theme that styles nothing, so widths are the text's own. */
const plain = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
  getFgAnsi: () => "",
} as unknown as Theme;

describe("chip", () => {
  it("draws the uppercased name, padded, solid in the source's color", () => {
    expect(chip(tagged, ORCA)).toBe("*[<modeOrca> ORCA </>]*");
  });

  it("falls back when the theme lacks the source's key", () => {
    const absent = {
      name: "git",
      color: { key: "modeAbsent", fallback: ["accent"] },
    } as const;
    expect(chip(tagged, absent)).toBe("*[<accent> GIT </>]*");
  });
});

describe("ChipLines", () => {
  it("hangs wraps and detail under the headline's first column", () => {
    const lines = new ChipLines("[ORCA] ", "one two three", ["detail"], 1);
    expect(lines.render(16)).toEqual([
      " [ORCA] one two",
      "        three",
      "        detail",
    ]);
  });

  it("drops the pad, then the lead, rather than draw past a narrow width", () => {
    const lines = new ChipLines("[ORCA] ", "one two three", ["detail"], 1);
    expect(lines.render(12)).toEqual([" one two", " three", " detail"]);
    expect(lines.render(2)).toEqual([
      "on",
      "e",
      "tw",
      "o",
      "th",
      "re",
      "e",
      "de",
      "ta",
      "il",
    ]);
    for (let width = 0; width < 16; width++)
      for (const row of lines.render(width))
        expect(visibleWidth(row)).toBeLessThanOrEqual(width);
  });
});

describe("renderNotice", () => {
  it("leads with the chip, then the level's glyph, and dims the detail", () => {
    const rows = renderNotice(tagged, ORCA, {
      level: "error",
      text: "Recovery required\nlock held",
    }).render(200);
    expect(rows).toEqual([
      " *[<modeOrca> ORCA </>]* <error>✕</> <error>Recovery required</>",
      `${" ".repeat(37)}<muted>lock held</>`,
    ]);
  });

  it("gives info no glyph and success a green check over plain text", () => {
    expect(
      renderNotice(tagged, ORCA, {
        level: "info",
        text: "Run selected",
      }).render(200),
    ).toEqual([" *[<modeOrca> ORCA </>]* <text>Run selected</>"]);
    expect(
      renderNotice(tagged, ORCA, {
        level: "success",
        text: "Run complete",
      }).render(200),
    ).toEqual([" *[<modeOrca> ORCA </>]* <success>✓</> <text>Run complete</>"]);
  });

  it("draws a quiet notice dim and without a glyph", () => {
    expect(
      renderNotice(tagged, ORCA, {
        level: "quiet",
        text: "Declined: Install worktree provisioning",
      }).render(200),
    ).toEqual([
      " *[<modeOrca> ORCA </>]* <dim>Declined: Install worktree provisioning</>",
    ]);
  });

  it("fits every row to widths below the chip's own", () => {
    for (const level of [
      "info",
      "success",
      "warning",
      "error",
      "quiet",
    ] as const)
      for (let width = 0; width < 16; width++)
        for (const row of renderNotice(plain, ORCA, {
          level,
          text: "Recovery required\nlock held by pid 42",
        }).render(width))
          expect(visibleWidth(row)).toBeLessThanOrEqual(width);
  });

  it("aligns the detail under the headline past the glyph", () => {
    const rows = renderNotice(plain, ORCA, {
      level: "warning",
      text: "Run blocked\nreport.md",
    }).render(80);
    expect(rows).toEqual(["  ORCA  ! Run blocked", "          report.md"]);
  });
});

describe("registerNotices and announce", () => {
  function recordingPi() {
    const renderers = new Map<
      string,
      (
        entry: CustomEntry,
        options: { expanded: boolean },
        theme: Theme,
      ) => Component | undefined
    >();
    const appendEntry = vi.fn();
    const pi = {
      registerEntryRenderer: (type: string, renderer: never) =>
        renderers.set(type, renderer),
      appendEntry,
    } as unknown as ExtensionAPI;
    return { pi, renderers, appendEntry };
  }

  const entry = (data: unknown) =>
    ({ type: "custom", customType: "orca:notice", data }) as CustomEntry;

  it("appends an entry, never a message, and draws it as the source's notice", () => {
    const { pi, renderers, appendEntry } = recordingPi();
    registerNotices(pi, "orca:notice", ORCA);
    announce(pi, "orca:notice", "Run complete", "success");
    expect(appendEntry).toHaveBeenCalledExactlyOnceWith("orca:notice", {
      level: "success",
      text: "Run complete",
    });
    const render = renderers.get("orca:notice");
    expect(
      render?.(
        entry(appendEntry.mock.calls[0]?.[1]),
        { expanded: false },
        tagged,
      )?.render(200),
    ).toEqual([" *[<modeOrca> ORCA </>]* <success>✓</> <text>Run complete</>"]);
  });

  it("defaults to info and draws nothing for data it did not write", () => {
    const { pi, renderers, appendEntry } = recordingPi();
    registerNotices(pi, "orca:notice", ORCA);
    announce(pi, "orca:notice", "Run selected");
    expect(appendEntry.mock.calls[0]?.[1]).toEqual({
      level: "info",
      text: "Run selected",
    });
    const render = renderers.get("orca:notice");
    for (const data of [
      undefined,
      { text: "x" },
      { level: "loud", text: "x" },
      { level: "toString", text: "x" },
    ])
      expect(
        render?.(entry(data), { expanded: false }, tagged),
      ).toBeUndefined();
  });
});

describe("errorMessage", () => {
  it("is an Error's bare message and anything else's string form", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage(new TypeError("bad type"))).toBe("bad type");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
  });
});
