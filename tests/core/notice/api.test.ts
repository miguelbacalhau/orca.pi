import type {
  CustomEntry,
  ExtensionAPI,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  announce,
  chip,
  errorMessage,
  type NoticeLevel,
  type RowSource,
  registerNotices,
  renderList,
  renderNotice,
  shownNotice,
} from "../../../src/core/notice/api.ts";
import { ONE_DARK } from "../../../src/core/theme/api.ts";
import { styleThrough } from "../theme/stub.ts";

const ORCA: RowSource = {
  name: "Orca",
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

describe("renderNotice", () => {
  const rows = (
    data: Parameters<typeof renderNotice>[2],
    expanded = false,
    width = 100,
    theme = plain,
  ) => [...renderNotice(theme, ORCA, data, expanded).render(width)];

  it("is a row of its source with the level's mark, and what may give way muted", () => {
    const styled = (level: NoticeLevel) =>
      rows({ level, text: "Opened #41 · Rows · draft" }, false, 200, tagged);
    const label = " *<magenta>Orca</>*   ";
    const said = "<text>Opened #41 · Rows</><muted> · draft</>";
    expect(styled("info")).toEqual([`${label}  ${said}`]);
    expect(styled("success")).toEqual([`${label}<success>✓</> ${said}`]);
    expect(styled("warning")).toEqual([`${label}<warning>!</> ${said}`]);
    expect(styled("error")).toEqual([`${label}<error>✕</> ${said}`]);
    expect(styled("quiet")).toEqual([
      `${label}  <dim>Opened #41 · Rows</><dim> · draft</>`,
    ]);
  });

  it("is one line of an outcome until it is opened, and then all of it", () => {
    const data = {
      level: "success",
      text: "Removed one and its saved sessions of it\nThe branch is kept",
    } as const;
    expect(rows(data)).toEqual([
      " Orca   ✓ Removed one and its saved sessions of it",
    ]);
    expect(rows(data, false, 40)).toEqual([
      " Orca   ✓ Removed one and its saved…",
    ]);
    expect(rows(data, true, 40)).toEqual([
      " Orca   ✓ Removed one and its saved",
      "          sessions of it",
      "          The branch is kept",
    ]);
  });

  it("is all of what went wrong, and of what its owner has read whole", () => {
    expect(
      rows({ level: "warning", text: "Run blocked\nSee report.md" }),
    ).toEqual([" Orca   ! Run blocked", "          See report.md"]);
    expect(
      rows(
        {
          level: "info",
          text: "Open it as shown, with all of this?\nThe whole body",
          closed: "Open it as shown, with all of this?\nReply to open it",
        },
        false,
        40,
      ),
    ).toEqual([
      " Orca     Open it as shown, with all of",
      "          this?",
      "          Reply to open it",
    ]);
  });

  it("fits every row to widths below the label's own", () => {
    for (const level of [
      "info",
      "success",
      "warning",
      "error",
      "quiet",
    ] as const)
      for (let width = 0; width < 16; width++)
        for (const row of rows(
          { level, text: "Recovery required\nlock held by pid 42" },
          true,
          width,
        ))
          expect(visibleWidth(row)).toBeLessThanOrEqual(width);
  });
});

describe("renderList", () => {
  const files = ["src/a.ts", "src/b.ts", "c.md", "d.md"].map((text) => ({
    text,
    details: ["2 lines"],
  }));
  const rows = (count: number, expanded = false, width = 100) => [
    ...renderList(
      plain,
      { ...ORCA, name: "File" },
      files.slice(0, count),
      "files",
      expanded,
    ).render(width),
  ];

  it("says one by itself, several by their count and names, and each once it is opened", () => {
    expect(rows(1)).toEqual([" File     src/a.ts · 2 lines"]);
    expect(rows(4)).toEqual([" File     4 files · a.ts, b.ts, c.md, 1 more"]);
    expect(rows(4, false, 30)).toEqual([" File     4 files"]);
    expect(rows(3, true)).toEqual([
      " File     3 files",
      "          src/a.ts · 2 lines",
      "          src/b.ts · 2 lines",
      "          c.md · 2 lines",
    ]);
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
    ).toEqual([" *<magenta>Orca</>*   <success>✓</> <text>Run complete</>"]);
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
    // One without it is its finding, or whole where something is wrong.
    const text = "A\nB";
    expect(shownNotice({ level: "info", text }, false).text).toBe("A");
    expect(shownNotice({ level: "info", text }, true).text).toBe(text);
    expect(shownNotice({ level: "error", text }, false).text).toBe(text);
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
