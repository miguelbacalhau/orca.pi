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
  shownNotice,
} from "../../../src/core/notice/api.ts";
import { ONE_DARK } from "../../../src/core/theme/api.ts";
import { styleThrough } from "../theme/stub.ts";

const ORCA: NoticeSource = {
  name: "orca",
  color: { hue: ONE_DARK.magenta, fallback: "customMessageLabel" },
};

const tag = (color: string, text: string) => `<${color}>${text}</>`;

/**
 * A dark theme that draws each style as a visible tag, a One Dark hue by its
 * name, so a test reads which color and style reached which text. Tags are
 * plain characters: layout tests use `plain` instead.
 */
const tagged = {
  fg: tag,
  style: styleThrough(tag),
  bold: (text: string) => `*${text}*`,
  inverse: (text: string) => `[${text}]`,
  appearance: "dark",
} as unknown as Theme;

/** A theme that styles nothing, so widths are the text's own. */
const plain = {
  fg: (_color: string, text: string) => text,
  style: (text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

describe("chip", () => {
  it("draws the uppercased name, padded, solid in the source's color", () => {
    expect(chip(tagged, ORCA)).toBe("*[<magenta> ORCA </>]*");
  });

  it("falls back under a light theme", () => {
    const light = { ...tagged, appearance: "light" } as Theme;
    expect(chip(light, ORCA)).toBe("*[<customMessageLabel> ORCA </>]*");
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
      " *[<magenta> ORCA </>]* <error>✕</> <error>Recovery required</>",
      `${" ".repeat(36)}<muted>lock held</>`,
    ]);
  });

  it("gives info no glyph and success a green check over plain text", () => {
    expect(
      renderNotice(tagged, ORCA, {
        level: "info",
        text: "Run selected",
      }).render(200),
    ).toEqual([" *[<magenta> ORCA </>]* <text>Run selected</>"]);
    expect(
      renderNotice(tagged, ORCA, {
        level: "success",
        text: "Run complete",
      }).render(200),
    ).toEqual([" *[<magenta> ORCA </>]* <success>✓</> <text>Run complete</>"]);
  });

  it("draws a quiet notice dim and without a glyph", () => {
    expect(
      renderNotice(tagged, ORCA, {
        level: "quiet",
        text: "Declined: Install worktree provisioning",
      }).render(200),
    ).toEqual([
      " *[<magenta> ORCA </>]* <dim>Declined: Install worktree provisioning</>",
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
    ).toEqual([" *[<magenta> ORCA </>]* <success>✓</> <text>Run complete</>"]);
  });

  it("says only what a notice has for its closed row until that is opened, and keeps what else its owner gives it", () => {
    const { pi, renderers, appendEntry } = recordingPi();
    registerNotices(pi, "orca:notice", ORCA);
    announce(pi, "orca:notice", "Done\nAll of it", "success", "n1", {
      closed: "Done",
      part: 2,
    });
    const data = appendEntry.mock.calls[0]?.[1];
    expect(data).toEqual({
      level: "success",
      text: "Done\nAll of it",
      id: "n1",
      closed: "Done",
      part: 2,
    });
    const render = renderers.get("orca:notice");
    const rows = (expanded: boolean) =>
      render?.(entry(data), { expanded }, tagged)?.render(200);
    expect(rows(false)).toHaveLength(1);
    expect(rows(true)).toHaveLength(2);
    expect(shownNotice(data, false).text).toBe("Done");
    // One without it is whole either way.
    expect(shownNotice({ level: "info", text: "A\nB" }, false).text).toBe(
      "A\nB",
    );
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
