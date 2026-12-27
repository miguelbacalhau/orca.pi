import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { GitPanel } from "../../../src/modes/git/mode.ts";
import {
  type PanelView,
  renderOverview,
  renderReview,
} from "../../../src/modes/git/panel.ts";
import { styleThrough } from "../../core/theme/stub.ts";
import { detail, index, pullRequest, thread } from "./fixture.ts";

function themeWithSpies(ansi = false) {
  const fg = vi.fn((_role: string, text: string) =>
    ansi ? `\x1b[36m${text}\x1b[39m` : text,
  );
  const bg = vi.fn((_role: string, text: string) =>
    ansi ? `\x1b[7m${text}\x1b[27m` : text,
  );
  // A dark theme: git's own orange draws through `fg` by its One Dark name.
  return {
    theme: {
      fg,
      bg,
      style: styleThrough(fg),
      appearance: "dark",
      bold: (text: string) => text,
    } as unknown as Theme,
    fg,
    bg,
  };
}

/** Whether `fg` drew a box border in `role`. */
const bordered = (fg: ReturnType<typeof themeWithSpies>["fg"], role: string) =>
  fg.mock.calls.some(([r, text]) => r === role && /[┌│└]/.test(text));
const panel: GitPanel = {
  snapshot: {
    root: "/r",
    commonDir: "/r/.bare",
    active: "/r/main",
    default: "/r/main",
    scratch: [],
    entries: [
      {
        path: "/r/main",
        name: "main",
        branch: "main",
        head: "abc",
        locked: false,
        lockedReason: undefined,
      },
      {
        path: "/r/feature",
        name: "feature",
        branch: "feature/x",
        head: "def",
        locked: false,
        lockedReason: undefined,
      },
    ],
  },
  status: [" M a.ts", "?? notes.md"],
  log: ["abc1234 first commit", "def5678 second commit"],
};
/** The cursor where the mode puts it as it opens: on the active worktree. */
const overview: PanelView = { focus: "worktrees", selectedPath: "/r/main" };
/** The screen is a fixed 40 rows unless a test is about its height. */
const HEIGHT = 40;
/** Wide enough for the lists and the active worktree to sit side by side. */
const WIDE = 120;
const renderPanel = (
  over: GitPanel | undefined,
  view: PanelView,
  width: number,
  theme: Theme,
  height = HEIGHT,
) => renderOverview(over, view, width, height, theme).lines;
/** A row's words, without the sides of its box and its rules. */
const words = (line: string | undefined) =>
  stripTerminalSequences(line ?? "")
    .replace(/[│─]/g, "")
    .replace(/\s+/g, " ")
    .trim();

describe("git sections", () => {
  it("has the lists on the left and Status above Log on the right from 120 columns, each saying whose it is", () => {
    const { theme, fg, bg } = themeWithSpies();
    const lines = renderPanel(panel, overview, WIDE, theme);
    expect(lines).toHaveLength(HEIGHT);
    for (const line of lines) expect(visibleWidth(line)).toBe(WIDE);
    // No column between the two halves, and no row between two boxes.
    expect(lines[0]).toMatch(
      /^┌ Worktrees · 2 ─+┐┌ Status of main · 2 changed ─+┐$/,
    );
    expect(lines[3]).toMatch(/^│ +│└─+┘$/);
    expect(lines[4]).toMatch(/^│ +│┌ Log of main ─+┐$/);
    expect(lines[1]).toContain("› main *   main");
    for (const title of [
      "Worktrees · 2",
      "Status of main · 2 changed",
      "Log of main",
    ]) {
      expect(fg).toHaveBeenCalledWith("text", ` ${title} `);
    }
    expect(lines.at(-2)).toMatch(/^└─+┘└─+┘$/);
    // The cursor is on the active worktree from the first frame, with the bar.
    expect(bg).toHaveBeenCalledTimes(1);
    expect(bg.mock.calls[0]?.[1]).toContain("› main *");
    expect(bordered(fg, "orange")).toBe(true);
    expect(fg).toHaveBeenCalledWith("success", "*");
    expect(fg).toHaveBeenCalledWith("text", "feature");
    expect(fg).toHaveBeenCalledWith("orange", "feature/x");
    // The keys are the last row, and Escape is at its end.
    expect(words(lines.at(-1))).toBe(
      "c commit · + add · d default ? keys · esc close",
    );
  });

  it("is one column under 120 columns: the lists, then the active worktree's status and log", () => {
    const { theme } = themeWithSpies();
    const lines = renderPanel(
      panel,
      { ...overview, prs: index(), selectedPr: 128 },
      80,
      theme,
      24,
    );
    expect(lines).toHaveLength(24);
    for (const line of lines) expect(visibleWidth(line)).toBe(80);
    const titles = lines
      .map((line, row) => [row, words(line)] as const)
      .filter(([, text]) => text.startsWith("┌"));
    expect(titles).toEqual([
      [0, "┌ Worktrees · 2 ┐"],
      [4, "┌ Pull requests · 1 ┐"],
      [7, "┌ Status of main · 2 changed ┐"],
      [11, "┌ Log of main ┐"],
    ]);
    expect(words(lines[22])).toBe("└┘");
    expect(words(lines[23])).toBe(
      "c commit · + add · d default · tab pull requests ? keys · esc close",
    );
  });

  it("confines the bar to the list the keys work in, and names no key that only clears it", () => {
    const { theme, fg, bg } = themeWithSpies(true);
    const lines = renderPanel(
      panel,
      { focus: "worktrees", selectedPath: "/r/feature" },
      WIDE,
      theme,
    );
    expect(bg).toHaveBeenCalledTimes(1);
    const selected = stripTerminalSequences(bg.mock.calls[0]?.[1] ?? "");
    expect(selected).toContain("› feature");
    expect(selected).not.toContain("notes.md");
    expect(selected).not.toContain("│");
    const rendered = lines.map(stripTerminalSequences).join("\n");
    expect(rendered).not.toContain("esc clear focus");
    expect(fg).toHaveBeenCalledWith("orange", "feature/x");
    expect(fg).toHaveBeenCalledWith("orange", "abc1234");
    expect(
      fg.mock.calls
        .filter(([role]) => role === "orange")
        .every(([, text]) => !text.includes("Status") && !text.includes("Log")),
    ).toBe(true);
  });

  it("offers on its last row only what does something for the row the cursor is on", () => {
    const { theme } = themeWithSpies();
    const hint = (view: PanelView, width = WIDE, over: GitPanel = panel) =>
      words(renderPanel(over, view, width, theme).at(-1));
    // The active worktree: nothing to switch to or to remove, and no pull request.
    expect(hint({ ...overview, prs: index(), selectedPr: 128 })).toBe(
      "c commit · + add · d default · tab pull requests ? keys · esc close",
    );
    // Another one, with a pull request.
    expect(
      hint({
        focus: "worktrees",
        selectedPath: "/r/feature",
        prs: index(),
        selectedPr: 128,
      }),
    ).toBe(
      "enter switch · v review · c commit · + add · d default · X remove · tab pull requests ? keys · esc close",
    );
    // The same without GitHub: no review, and no other list to go to.
    expect(hint({ focus: "worktrees", selectedPath: "/r/feature" })).toBe(
      "enter switch · c commit · + add · d default · X remove ? keys · esc close",
    );
    // In the pull requests.
    expect(
      hint({ ...overview, focus: "prs", prs: index(), selectedPr: 128 }),
    ).toBe(
      "enter review · b open in the browser · c commit · + add · tab worktrees ? keys · esc close",
    );
    // A cursor whose row is gone has nothing to act on.
    expect(hint({ focus: "worktrees", selectedPath: "/r/gone" })).toBe(
      "c commit · + add ? keys · esc close",
    );
    // A narrow row drops what acts, whole and from the end, never the way out.
    expect(
      hint(
        { focus: "worktrees", selectedPath: "/r/feature", prs: index() },
        60,
      ),
    ).toBe("enter switch · v review · c commit ? keys · esc close");
    expect(hint({ focus: "worktrees", selectedPath: "/r/feature" }, 12)).toBe(
      "esc close",
    );
  });

  it("offers tab only to a list that has a box on this screen", () => {
    const { theme } = themeWithSpies();
    const view: PanelView = { focus: "prs", selectedPr: 128, prs: index() };
    const hint = (height: number) =>
      words(renderPanel(panel, view, WIDE, theme, height).at(-1));
    expect(hint(HEIGHT)).toContain("tab worktrees");
    // Four rows have room for the list the keys work in alone.
    const short = renderOverview(panel, view, WIDE, 4, theme);
    expect(short.boxes.worktrees).toBeUndefined();
    expect(short.pr).toBe(128);
    expect(hint(4)).not.toContain("tab");
    expect(hint(4)).toMatch(/esc close$/);
  });

  it("cuts the title of Status and Log after a whole word", () => {
    const { theme } = themeWithSpies();
    const name = "a-worktree-with-quite-a-long-name-indeed";
    const long: GitPanel = {
      ...panel,
      snapshot: panel.snapshot && {
        ...panel.snapshot,
        active: `/r/${name}`,
        entries: [
          ...panel.snapshot.entries,
          {
            path: `/r/${name}`,
            name,
            branch: name,
            head: "abc",
            locked: false,
            lockedReason: undefined,
          },
        ],
      },
    };
    for (const width of [120, 126, 132, 140, 80, 60, 50]) {
      const text = renderPanel(long, overview, width, theme, 30)
        .map(stripTerminalSequences)
        .join("\n");
      const titles = [...text.matchAll(/┌ (Status[^─┐]*|Log[^─┐]*) [─┐]/g)].map(
        (match) => match[1] ?? "",
      );
      expect(titles.length).toBeGreaterThan(0);
      for (const title of titles) {
        const whole = `${title.startsWith("Status") ? "Status" : "Log"} of ${name}${title.startsWith("Status") ? " · 2 changed" : ""}`;
        if (!title.endsWith("…")) expect(title).toBe(whole);
        else {
          // Its words up to one that ends there: none is cut inside.
          const kept = title.slice(0, -1);
          expect(whole.startsWith(kept)).toBe(true);
          expect(whole.charAt(kept.length)).toBe(" ");
        }
      }
    }
  });

  it("says which rows it drew the cursors on, how much a page is and where the lists are", () => {
    const { theme } = themeWithSpies();
    const view: PanelView = {
      focus: "worktrees",
      selectedPath: "/r/feature",
      prs: index(),
      selectedPr: 128,
    };
    const wide = renderOverview(panel, view, WIDE, 30, theme);
    expect(wide).toMatchObject({
      path: "/r/feature",
      pr: 128,
      rooms: { worktrees: 24, prs: 1 },
      boxes: {
        worktrees: { x: 0, y: 0, width: 58, height: 26 },
        prs: { x: 0, y: 26, width: 58, height: 3 },
      },
    });
    const narrow = renderOverview(panel, view, 80, 24, theme);
    expect(narrow.boxes).toEqual({
      worktrees: { x: 0, y: 0, width: 80, height: 4 },
      prs: { x: 0, y: 4, width: 80, height: 3 },
    });
    // A cursor that has no row is said nowhere.
    const gone = renderOverview(
      panel,
      { ...view, selectedPath: "/r/gone", selectedPr: 7 },
      WIDE,
      30,
      theme,
    );
    expect(gone.path).toBeUndefined();
    expect(gone.pr).toBeUndefined();
    // Nor where there is no room for a row.
    expect(renderOverview(panel, view, WIDE, 3, theme).path).toBeUndefined();
    expect(renderOverview(panel, view, WIDE, 4, theme).path).toBe("/r/feature");
    expect(
      renderOverview(undefined, view, WIDE, 30, theme).path,
    ).toBeUndefined();
  });

  it("colors both status positions semantically and preserves spaces and rename paths", () => {
    const { theme, fg } = themeWithSpies();
    const status = [
      " M unstaged.ts",
      "M  staged.ts",
      "AM mixed.ts",
      " T type.ts",
      " D deleted.ts",
      "?? untracked.ts",
      "R  old.ts -> new.ts",
      "C  copied.ts",
    ];
    const lines = renderPanel({ ...panel, status }, overview, WIDE, theme).join(
      "\n",
    );
    for (const line of status) expect(lines).toContain(`│ ${line}`);
    expect(lines).toContain("Status of main · 8 changed");
    expect(fg).toHaveBeenCalledWith("toolDiffAdded", "A");
    for (const code of ["M", "T"])
      expect(fg).toHaveBeenCalledWith("warning", code);
    expect(fg).toHaveBeenCalledWith("toolDiffRemoved", "D");
    for (const code of ["?", "R", "C"])
      expect(fg).toHaveBeenCalledWith("orange", code);
    expect(fg).not.toHaveBeenCalledWith("warning", "mixed.ts");
  });

  it("colors every unmerged pair as a conflict before interpreting individual letters", () => {
    for (const pair of ["DD", "AU", "UD", "UA", "DU", "AA", "UU"]) {
      const { theme, fg } = themeWithSpies();
      renderPanel(
        { ...panel, status: [`${pair} conflict.ts`] },
        overview,
        100,
        theme,
      );
      expect(fg).toHaveBeenCalledWith("error", pair);
      expect(fg).not.toHaveBeenCalledWith("toolDiffAdded", "A");
      expect(fg).not.toHaveBeenCalledWith("toolDiffRemoved", "D");
    }
  });

  it("says in a box that it is being read, that there is no layout, or why it could not be read", () => {
    const { theme } = themeWithSpies();
    const said = (over: GitPanel | undefined, view: PanelView = overview) =>
      renderPanel(over, view, 80, theme, 8).map(words).filter(Boolean);
    expect(said(undefined)).toEqual([
      "┌ Git ┐",
      "Reading the worktrees…",
      "└┘",
      "? keys · esc close",
    ]);
    expect(said({ snapshot: undefined, status: [], log: [] })).toEqual([
      "┌ Git ┐",
      "Not in a bare-repo worktree layout.",
      "/git worktree init converts this repository",
      "└┘",
      "? keys · esc close",
    ]);
    expect(
      said(undefined, { failed: "fatal: not a\x1b[2J repository\n" }),
    ).toEqual([
      "┌ Git ┐",
      "The repository could not be read: fatal: not a repository",
      "r reads it again",
      "└┘",
      "? keys · esc close",
    ]);
  });

  it("says once that the worktree is clean or has no commits, and counts the status lines it left out", () => {
    const { theme } = themeWithSpies();
    const empty = renderPanel(
      { ...panel, status: [], log: [] },
      overview,
      WIDE,
      theme,
    ).join("\n");
    expect(empty).toContain("Status of main ─");
    expect(empty.match(/clean/g)).toHaveLength(1);
    expect(empty).toContain("No commits yet.");
    const none = renderPanel(
      {
        ...panel,
        snapshot: { ...panel.snapshot, active: undefined } as never,
      },
      overview,
      WIDE,
      theme,
    ).join("\n");
    expect(none.match(/No active worktree\./g)).toHaveLength(1);
    expect(none).toMatch(/┌ Status ─/);
    expect(none).toMatch(/┌ Log ─/);
    const status = Array.from({ length: 15 }, (_, index) => ` M f${index}.ts`);
    // Forty rows hold all fifteen; thirty give status fourteen rows: eleven
    // lines and the count of the rest.
    expect(
      renderPanel({ ...panel, status }, overview, WIDE, theme).join("\n"),
    ).toContain("f14.ts");
    const limited = renderPanel(
      { ...panel, status },
      overview,
      WIDE,
      theme,
      30,
    ).join("\n");
    expect(limited).toContain("f10.ts");
    expect(limited).not.toContain("f11.ts");
    expect(limited).toContain("… 4 more");
    expect(limited).toContain("Status of main · 15 changed");
  });

  it("gives the log every row the status does not need", () => {
    const { theme } = themeWithSpies();
    const log = Array.from({ length: 60 }, (_, i) => `c${i} commit ${i}`);
    const lines = renderPanel({ ...panel, log }, overview, WIDE, theme);
    const first = lines.findIndex((line) => line.includes("┌ Log"));
    // Status has four rows: the log box is rows 4..38, 33 commits inside.
    expect(first).toBe(4);
    expect(lines[5]).toContain("c0 commit 0");
    expect(lines[37]).toContain("c32 commit 32");
    expect(lines[38]).toMatch(/^└─+┘└─+┘$/);
    expect(lines.join("\n")).not.toContain("c33 ");
  });

  it("fills exactly the rows and columns it is given on both screens, with Escape on the last row", () => {
    const { theme } = themeWithSpies(true);
    const busy: GitPanel = {
      ...panel,
      status: Array.from({ length: 30 }, (_, i) => ` M f${i}.ts`),
      log: Array.from({ length: 30 }, (_, i) => `c${i} commit`),
    };
    const many: PanelView["prs"] = {
      prs: Array.from({ length: 12 }, (_, i) => ({
        ...pullRequest,
        number: i + 1,
      })),
      ahead: new Map(),
    };
    const views: PanelView[] = [
      overview,
      { focus: "worktrees", selectedPath: "/r/feature", prs: index() },
      { focus: "prs", selectedPath: "/r/feature", prs: many, selectedPr: 9 },
      { ...overview, prsPending: true },
      {
        focus: "worktrees",
        selectedPath: "/r/feature",
        prs: index(),
        detail: detail({
          threads: Array.from({ length: 20 }, (_, i) =>
            thread({ id: `T_${i}`, line: i }),
          ),
        }),
      },
      { failed: "git is gone" },
    ];
    for (const height of [0, 1, 2, 3, 4, 5, 8, 13, 24, 30, 50])
      for (const width of [0, 1, 3, 5, 12, 40, 80, 119, 120, 200])
        for (const over of [panel, busy, undefined])
          for (const view of views) {
            const drawn = renderOverview(over, view, width, height, theme);
            const review = renderReview(over, view, width, height, theme);
            for (const lines of [drawn.lines, review.lines]) {
              expect(lines).toHaveLength(height);
              for (const line of lines) expect(visibleWidth(line)).toBe(width);
              if (height > 0 && width >= 3)
                expect(stripTerminalSequences(lines.at(-1) ?? "")).toContain(
                  "esc",
                );
            }
            // A cursor is said to be drawn only where its row is.
            const text = drawn.lines.map(stripTerminalSequences).join("\n");
            if (drawn.path !== undefined || drawn.pr !== undefined)
              expect(text).toContain("›");
            if (view.focus === "prs" && over && height >= 4 && width >= 12)
              expect(drawn.pr).toBe(9);
          }
  });

  it.each([0, 4, 60, 120])(
    "fits ANSI and Unicode content within %i columns",
    (width) => {
      const { theme } = themeWithSpies(true);
      const unicode: GitPanel = {
        ...panel,
        status: ["AM 界👩‍💻é".repeat(20)],
        log: ["abc1234 界👩‍💻é".repeat(20)],
      };
      const lines = renderPanel(
        unicode,
        { focus: "worktrees", selectedPath: "/r/main" },
        width,
        theme,
      );
      expect(lines.every((line) => visibleWidth(line) === width)).toBe(true);
      // Stripping terminal sequences must not leave partial CSI or surrogate bytes.
      for (const line of lines) {
        const plain = stripTerminalSequences(line);
        expect(plain).not.toContain("\x1b");
        expect(plain.isWellFormed()).toBe(true);
      }
      if (width >= 120) {
        expect(stripTerminalSequences(lines[0] ?? "")).toMatch(
          /Worktrees.*Status/,
        );
      }
      // Links and colours in the Pull requests box and the review stay inside
      // the width too, on both screens.
      const banded: PanelView = {
        focus: "worktrees",
        selectedPath: "/r/feature",
        prs: index(),
      };
      for (const drawn of [
        renderOverview(
          panel,
          { ...overview, prs: index(3) },
          width,
          HEIGHT,
          theme,
        ),
        renderReview(
          panel,
          { ...banded, detail: detail() },
          width,
          HEIGHT,
          theme,
        ),
      ]) {
        expect(drawn.lines).toHaveLength(HEIGHT);
        expect(drawn.lines.every((line) => visibleWidth(line) === width)).toBe(
          true,
        );
      }
    },
  );
});

describe("the Pull requests box", () => {
  const lines = (view: PanelView, width = WIDE, over = panel) =>
    renderPanel(over, view, width, themeWithSpies().theme).map(
      stripTerminalSequences,
    );
  /** The row as the terminal shows it, with the link escapes taken out. */
  const row = (view: PanelView, text: string, width = WIDE) =>
    lines(view, width).find((line) => line.includes(text)) ?? "";

  it("is absent without GitHub, and up before its rows while a fetch is in flight", () => {
    expect(lines(overview).join("\n")).not.toContain("Pull requests");
    const pending = lines({ ...overview, prsPending: true });
    expect(pending.join("\n")).toContain("┌ Pull requests ─");
    expect(pending.join("\n")).toContain("Reading…");
    const none = lines({ ...overview, prs: { prs: [], ahead: new Map() } });
    expect(none.join("\n")).toContain("┌ Pull requests ─");
    expect(none.join("\n")).toContain("No open pull requests.");
    // No list to go to: tab is not offered.
    expect(none.at(-1)).not.toContain("tab");
  });

  it("sits right under Worktrees, as tall as its rows, and leaves the worktree rows alone", () => {
    const drawn = lines({ ...overview, prs: index() });
    const title = drawn.findIndex((line) => line.includes("Pull requests · 1"));
    expect(title).toBe(HEIGHT - 4);
    expect(drawn[title - 1]).toMatch(/^└─+┘/);
    expect(drawn[title + 2]).toMatch(/^└─+┘/);
    expect(row({ ...overview, prs: index() }, " feature ")).not.toContain("#");
    expect(drawn.every((line) => visibleWidth(line) === WIDE)).toBe(true);
  });

  it("lines the parts up in columns, drops one nobody has, and ends with the title", () => {
    const prs: PanelView["prs"] = {
      prs: [
        { ...pullRequest, number: 7, branch: "fix/y", checks: "failing" },
        pullRequest,
      ],
      ahead: new Map(),
    };
    const seven = row({ ...overview, prs }, "#7");
    const other = row({ ...overview, prs }, "#128");
    expect(seven).toContain("#7    ✕ approved  fix/y      feat: add auth");
    expect(other).toContain("#128  ✓ approved  feature/x  feat: add auth");
    expect(seven.indexOf("✕")).toBe(other.indexOf("✓"));

    const undecided = index(0, { reviewDecision: undefined });
    expect(row({ ...overview, prs: undecided }, "#128")).toContain(
      "#128  ✓  feature/x  feat: add auth",
    );
    // A title too long for the row ends after its last whole word.
    const long = index(0, {
      title: "feat: add an authentication flow that goes on and on\nand on",
    });
    expect(row({ ...overview, prs: long }, "#128")).toMatch(
      /feature\/x {2}feat: add an… +│/,
    );
  });

  it("replaces the verdict with an ahead marker when the head is unpushed", () => {
    expect(row({ ...overview, prs: index(2) }, "#128")).toContain(
      "#128  ↑2 approved",
    );
    expect(row({ ...overview, prs: index(-1) }, "#128")).toContain(
      "#128  ↑? approved",
    );
  });

  it("takes the focus and the bar, and Worktrees keeps its place with a dim mark", () => {
    const { theme, fg, bg } = themeWithSpies();
    const drawn = renderPanel(
      panel,
      { ...overview, focus: "prs", selectedPr: 128, prs: index() },
      WIDE,
      theme,
    ).map(stripTerminalSequences);
    expect(drawn.find((line) => line.includes("#128"))).toContain("› #128");
    expect(bg).toHaveBeenCalledTimes(1);
    expect(bg.mock.calls[0]?.[1]).toContain("#128");
    expect(bordered(fg, "orange")).toBe(true);
    expect(drawn.find((line) => line.includes(" main *"))).toContain("› main");
    expect(fg).toHaveBeenCalledWith("dim", "›");
    // And the other way round.
    const back = themeWithSpies();
    renderPanel(
      panel,
      { ...overview, selectedPr: 128, prs: index() },
      WIDE,
      back.theme,
    );
    expect(back.bg).toHaveBeenCalledTimes(1);
    expect(back.bg.mock.calls[0]?.[1]).toContain("main");
    expect(back.fg).toHaveBeenCalledWith("dim", "›");
  });

  it("takes at most half the column, windowed around the cursor", () => {
    const many: PanelView["prs"] = {
      prs: Array.from({ length: 30 }, (_, i) => ({
        ...pullRequest,
        number: i + 1,
        branch: `b/${i + 1}`,
      })),
      ahead: new Map(),
    };
    const drawn = lines({
      ...overview,
      focus: "prs",
      selectedPr: 20,
      prs: many,
    });
    const title = drawn.findIndex((line) =>
      line.includes("Pull requests · 30"),
    );
    expect(HEIGHT - 1 - title).toBe(Math.floor((HEIGHT - 1) / 2));
    expect(drawn.join("\n")).toContain("› #20");
    expect(drawn.filter((line) => /… \d+ more/.test(line)).length).toBe(2);
  });

  it("keeps the selected worktree on screen in a long list", () => {
    const base = panel.snapshot as NonNullable<GitPanel["snapshot"]>;
    const entries = Array.from({ length: 15 }, (_, i) => ({
      ...base.entries[0],
      path: `/r/wt-${i}`,
      name: `wt-${i}`,
      branch: `b/${i}`,
    }));
    const { theme, bg } = themeWithSpies();
    for (const width of [WIDE, 80]) {
      bg.mockClear();
      const drawn = renderPanel(
        { ...panel, snapshot: { ...base, entries } },
        { focus: "worktrees", selectedPath: "/r/wt-14" },
        width,
        theme,
        10,
      );
      expect(drawn).toHaveLength(10);
      expect(drawn.join("\n")).toContain("› wt-14");
      expect(bg).toHaveBeenCalledTimes(1);
      expect(bg.mock.calls[0]?.[1]).toContain("wt-14");
      expect(drawn[1]).toMatch(/… \d+ more/);
    }
  });

  it("cuts a crowded worktree row, the wider column first, never below its cap", () => {
    const entry = panel.snapshot?.entries[1];
    if (entry === undefined) throw new Error("fixture");
    const wide: GitPanel = {
      ...panel,
      snapshot: {
        ...(panel.snapshot as NonNullable<GitPanel["snapshot"]>),
        entries: [
          ...(panel.snapshot?.entries ?? []),
          {
            ...entry,
            path: "/r/long",
            name: "a-very-long-worktree-name-indeed",
            branch: "someone/an-extremely-long-branch-name-for-a-feature",
          },
          { ...entry, path: "/r/spike", name: "spike", branch: undefined },
        ],
      },
    };
    const render = (width: number) => {
      const drawn = lines(overview, width, wide);
      // Its row in the list, not the title that names the active worktree.
      return ["main", "feature", "a-very", "spike"].map(
        (name) =>
          drawn.find((l) => new RegExp(`^│ [› ] ${name}`).test(l)) ?? "",
      );
    };
    // With room, nothing is cut.
    const roomy = render(300)[2];
    expect(roomy).toContain("a-very-long-worktree-name-indeed  ");
    expect(roomy).toContain(
      "someone/an-extremely-long-branch-name-for-a-feature",
    );
    // Crowded, the wider column gives up just enough.
    const crowded = render(164)[2];
    expect(crowded).toContain("a-very-long-worktree-name-indeed  ");
    expect(crowded).toContain("someone/an-extremely-long-branch-name-…");
    // Cramped, the branch stops at its cap and the name gives up the rest.
    const cramped = render(141)[2];
    expect(cramped).toContain("a-very-long-worktree-name-i…");
    expect(cramped).toContain("someone/an-extremely-long-branc…");

    // Branches start in one column, even where they match the name.
    const branchAt = render(164).map((line, i) =>
      line.indexOf(["main", "feature/x", "someone/", "(detached)"][i] ?? "", 6),
    );
    expect(new Set(branchAt).size).toBe(1);
  });

  it("wraps the number in an OSC 8 hyperlink and dims a draft", () => {
    const { theme, fg } = themeWithSpies();
    const lines = renderPanel(
      panel,
      { ...overview, prs: index(0, { isDraft: true }) },
      WIDE,
      theme,
    );
    const link =
      "\x1b]8;;https://github.com/o/r/pull/128\x1b\\#128\x1b]8;;\x1b\\";
    expect(lines.some((line) => line.includes(link))).toBe(true);
    expect(fg).toHaveBeenCalledWith("dim", link);
  });
});

describe("the review screen", () => {
  const banded: PanelView = {
    focus: "worktrees",
    selectedPath: "/r/feature",
    prs: index(),
  };
  const review = (
    over: GitPanel | undefined,
    view: PanelView,
    width = 100,
    height = HEIGHT,
  ) => renderReview(over, view, width, height, themeWithSpies().theme).lines;

  it("draws what GitHub and git send without their escape sequences", () => {
    const clipboard = "\x1b]52;c;cm0gLXJmIH4=\x07";
    const clear = "\x1b[2J\x1b[H";
    const lines = review(
      {
        ...panel,
        status: [`?? evil${clear}.txt`],
        log: [`abc1234 fix: things${clipboard}`],
      },
      {
        ...banded,
        prs: index(0, { title: `feat: add auth${clipboard}` }),
        detail: detail({
          threads: [
            thread({
              path: `src/auth${clear}.ts`,
              comments: [
                {
                  ...thread().comments[0],
                  author: `bob${clear}`,
                  body: `Handle the null case here.${clipboard}\r`,
                },
              ],
            }),
          ],
        }),
      },
    );
    const text = lines.join("\n");
    expect(text).toContain("feat: add auth");
    expect(text).toContain("src/auth.ts");
    expect(text).toContain("Handle the null case here.");
    expect(text).not.toContain("\x1b");
    expect(text).not.toContain("\x07");
    expect(text).not.toContain("\r");
    const overview = renderPanel(
      {
        ...panel,
        status: [`?? evil${clear}.txt`],
        log: [`abc1234 fix: things${clipboard}`],
      },
      { prs: index(0, { title: `feat: add auth${clipboard}` }) },
      100,
      themeWithSpies().theme,
    )
      .join("\n")
      // The number is a link of ours.
      .replaceAll("\x1b]8;;https://github.com/o/r/pull/128\x1b\\", "")
      .replaceAll("\x1b]8;;\x1b\\", "");
    expect(overview).toContain("?? evil.txt");
    expect(overview).toContain("fix: things");
    expect(overview).toContain("feat: add auth");
    expect(overview).not.toContain("\x1b");
    expect(overview).not.toContain("\x07");
  });

  it("names the pull request by its number at every width, or offers no key for it", () => {
    const { theme } = themeWithSpies();
    for (const width of [0, 3, 6, 8, 9, 12, 20, 30, 60])
      for (const view of [
        { ...banded, detail: detail() },
        { ...banded },
        { ...banded, detailFailed: { number: 128, says: "gh: timed out" } },
      ]) {
        const drawn = renderReview(panel, view, width, 12, theme);
        const top = stripTerminalSequences(drawn.lines[0] ?? "");
        const last = stripTerminalSequences(drawn.lines.at(-1) ?? "");
        if (drawn.subject === undefined)
          expect(last).not.toMatch(/b open|A show/);
        else expect(top).toContain("#128");
        // From nine columns the number has room: `┌ #128… ─┐`.
        if (width >= 9) expect(drawn.subject).toBe(128);
        // Nothing is cut inside a word.
        expect(top).not.toMatch(/thr…|thre…|ope…|aut…|fea…/);
      }
    const narrow = renderReview(
      panel,
      { ...banded, detail: detail() },
      20,
      12,
      theme,
    );
    expect(words(narrow.lines[0])).toBe("┌ #128 feat: add… ┐");
  });

  it("says why a review or the pull requests did not read, with the key that reads again and no count of rows", () => {
    const { theme } = themeWithSpies();
    const said = (view: PanelView, width = 60, height = 8) =>
      renderReview(panel, view, width, height, theme)
        .lines.map(words)
        .filter(Boolean);
    expect(
      said({
        ...banded,
        detailFailed: { number: 128, says: "gh:\x1b[2J timed\nout" },
      }),
    ).toEqual([
      "┌ #128 feat: add auth ┐",
      "The review could not be read: gh: timed out",
      "r reads it again",
      "└┘",
      "b open in the browser ? keys · esc back",
    ]);
    // Another one's failure is not this one's.
    expect(
      said({ ...banded, detailFailed: { number: 7, says: "x" } }),
    ).toContain("Reading the review…");
    const { prs: _prs, ...unread } = banded;
    expect(said({ ...unread, review: 128, prsFailed: "no network" })).toEqual([
      "┌ Pull request ┐",
      "The pull requests could not be read: no network",
      "r reads it again",
      "└┘",
      "? keys · esc back",
    ]);
    expect(said({ ...unread, review: 128, prsPending: true })).toEqual([
      "┌ Pull request ┐",
      "Reading the pull requests…",
      "└┘",
      "? keys · esc back",
    ]);
    // A state that cannot be scrolled promises nothing below.
    for (const view of [
      { ...banded, detailFailed: { number: 128, says: "long ".repeat(60) } },
      { ...unread, review: 128, prsFailed: "long ".repeat(60) },
    ])
      expect(
        renderReview(panel, view, 40, 5, theme).lines.join("\n"),
      ).not.toContain("more below");
    expect(
      renderPanel(undefined, { failed: "long ".repeat(60) }, 40, theme, 5).join(
        "\n",
      ),
    ).not.toContain("more below");
  });

  it("is of the pull request it was opened for, wherever the cursors are", () => {
    const { theme } = themeWithSpies();
    const elsewhere: PanelView = {
      ...banded,
      focus: "worktrees",
      selectedPath: "/r/main",
      detail: detail(),
    };
    expect(renderReview(panel, elsewhere, 100, 12, theme).subject).toBe(
      undefined,
    );
    const pinned = renderReview(
      panel,
      { ...elsewhere, review: 128 },
      100,
      12,
      theme,
    );
    expect(pinned.subject).toBe(128);
    expect(pinned.lines[0]).toContain("┌ #128 feat: add auth");
    expect(
      renderReview(
        panel,
        { ...elsewhere, review: 5 },
        100,
        12,
        theme,
      ).lines.join("\n"),
    ).toContain(
      "This pull request is not among the open ones GitHub lists any more.",
    );
  });

  it("is one box titled with the pull request and its open threads, over the keys", () => {
    const { theme, fg } = themeWithSpies();
    const drawn = renderReview(
      panel,
      { ...banded, detail: detail() },
      100,
      HEIGHT,
      theme,
    );
    const { lines } = drawn;
    expect(lines).toHaveLength(HEIGHT);
    expect(lines[0]).toMatch(/^┌ #128 feat: add auth · 1 thread is open ─+┐$/);
    expect(fg).not.toHaveBeenCalledWith("text", " Log ");
    expect(fg).not.toHaveBeenCalledWith("text", " Worktrees ");
    expect(lines.at(-2)).toMatch(/^└─+┘$/);
    expect(lines.map(words).filter(Boolean)).toEqual([
      "┌ #128 feat: add auth · 1 thread is open ┐",
      "feature/x → main · checks ✓ · approved",
      "src/auth.ts",
      "@@ -40,6 +40,9 @@ function auth(",
      "line 42 bob",
      "Handle the null case here.",
      "Reviews",
      "bob asked for changes",
      "└┘",
      "b open in the browser · A show resolved and bots too ? keys · esc back",
    ]);
    expect(lines.join("\n")).toContain("│   line 42  bob");
    expect(lines.join("\n")).toContain("│     Handle the null case here.");
    expect(drawn.subject).toBe(128);
  });

  it("is about the selected worktree's pull request, or the selected pull request, and says when that is gone", () => {
    const { theme } = themeWithSpies();
    // `main` has no pull request.
    const none = renderReview(
      panel,
      { focus: "worktrees", selectedPath: "/r/main", prs: index() },
      100,
      12,
      theme,
    );
    expect(none.lines.map(words).filter(Boolean)).toEqual([
      "┌ Pull request ┐",
      "This pull request is not among the open ones GitHub lists any more.",
      "└┘",
      "? keys · esc back",
    ]);
    expect(none.subject).toBeUndefined();
    const picked = renderReview(
      panel,
      {
        focus: "prs",
        selectedPath: "/r/main",
        selectedPr: 128,
        prs: index(),
        detail: detail(),
      },
      100,
      12,
      theme,
    );
    expect(picked.lines[0]).toContain("#128 feat: add auth");
    expect(picked.subject).toBe(128);
    // A box too small to name it names nothing for a key to act on.
    expect(
      renderReview(panel, { ...banded, detail: detail() }, 100, 1, theme)
        .subject,
    ).toBeUndefined();
  });

  it("waits for the detail, and says on its last rows when GitHub has more than one page", () => {
    const waiting = review(panel, banded).map(words).filter(Boolean);
    expect(waiting.slice(0, 2)).toEqual([
      "┌ #128 feat: add auth ┐",
      "Reading the review…",
    ]);
    const more = review(panel, {
      ...banded,
      detail: detail({ truncated: true }),
    }).map(words);
    expect(more.at(-3)).toBe(
      "GitHub has more than one page shows · b opens it in the browser",
    );
    // Not where `b` does nothing: at the bare root the browser is not offered.
    const bare = review(
      {
        ...panel,
        snapshot: { ...panel.snapshot, active: undefined },
      } as GitPanel,
      { ...banded, detail: detail({ truncated: true }) },
    ).map(words);
    expect(bare.at(-3)).toBe("GitHub has more than one page shows");
    expect(bare.at(-1)).not.toContain("browser");
    // What was read is not all there is: the title does not say so.
    const first = review(panel, {
      ...banded,
      showAll: true,
      detail: detail({ truncated: true }),
    }).map(words);
    expect(first[0]).toMatch(
      /^┌ #128 feat: add auth · the first \d+ threads ┐$/,
    );
    expect(review(undefined, banded).map(words).filter(Boolean)).toEqual([
      "┌ Git ┐",
      "Reading the worktrees…",
      "└┘",
      "? keys · esc back",
    ]);
    expect(
      review({ snapshot: undefined, status: [], log: [] }, banded)
        .map(words)
        .filter(Boolean)[1],
    ).toBe("Not in a bare-repo worktree layout.");
    expect(
      review(undefined, { ...banded, failed: "git is gone" })
        .map(words)
        .filter(Boolean)[1],
    ).toBe("The repository could not be read: git is gone");
  });

  it("scrolls: every thread is drawn whole, and the border says how much is below", () => {
    const { theme } = themeWithSpies();
    const threads = Array.from({ length: 12 }, (_, i) =>
      thread({ id: `T_${i}`, line: i }),
    );
    const view = { ...banded, detail: detail({ threads }) };
    const at = (offset: number) =>
      renderReview(panel, { ...view, offset }, 100, 20, theme);
    const first = at(0);
    expect(first.lines).toHaveLength(20);
    expect(first.lines[0]).toContain("12 threads are open");
    expect(first.room).toBe(17);
    expect(first.offset).toBe(0);
    const top = first.lines.join("\n");
    expect(top).toContain("line 3  bob");
    expect(top).not.toContain("line 11  bob");
    expect(top).toMatch(/ \d+ more below ─┘/);
    expect(top).not.toContain("more threads");
    // A page further down the next ones are there.
    const next = at(15).lines.join("\n");
    expect(next).not.toContain("line 0  bob");
    expect(next).toContain("line 8  bob");
    // The end is as far as it goes, and says so.
    const end = at(9999);
    expect(end.offset).toBeGreaterThan(15);
    expect(end.offset).toBeLessThan(9999);
    const bottom = end.lines.join("\n");
    expect(bottom).toContain("line 11  bob");
    expect(bottom).toContain("bob  asked for changes");
    expect(bottom).not.toContain("more below");
    // Every thread is somewhere between the two.
    const seen = new Set<string>();
    for (let offset = 0; offset <= end.offset; offset++)
      for (const [, line] of at(offset)
        .lines.join("\n")
        .matchAll(/line (\d+) {2}bob/g))
        seen.add(line ?? "");
    expect(seen.size).toBe(12);
  });

  it("scrolls within one thread that is longer than the screen", () => {
    const { theme } = themeWithSpies();
    const body = Array.from({ length: 120 }, (_, i) => `paragraph ${i}.`).join(
      "\n",
    );
    const view = {
      ...banded,
      detail: detail({
        threads: [
          thread({ comments: [{ ...thread().comments[0], body }] as never }),
        ],
      }),
    };
    const at = (offset: number) =>
      renderReview(panel, { ...view, offset }, 100, 20, theme);
    expect(at(0).lines.join("\n")).toContain("paragraph 5.");
    expect(at(0).lines.join("\n")).not.toContain("paragraph 60.");
    expect(at(60).lines.join("\n")).toContain("paragraph 60.");
    const end = at(9999);
    expect(end.lines.join("\n")).toContain("paragraph 119.");
    expect(end.offset).toBeGreaterThan(100);
  });

  it("hides resolved and bot threads until A, and counts what it hid on its last row", () => {
    const { theme } = themeWithSpies();
    const hidden = detail({
      threads: [
        thread({ id: "T_2", isResolved: true }),
        thread({
          id: "T_3",
          path: "src/bot.ts",
          comments: [
            {
              author: "dependabot[bot]",
              isBot: true,
              body: "Bumped.",
              createdAt: "2026-09-01T00:00:00Z",
              url: "https://github.com/o/r/pull/128#discussion_r2",
            },
          ],
        }),
      ],
    });
    const quiet = renderReview(
      panel,
      { ...banded, detail: hidden },
      100,
      HEIGHT,
      theme,
    ).lines.map(words);
    // Left out is not closed: the title says only that none is shown.
    expect(quiet[0]).toBe("┌ #128 feat: add auth · no thread is shown ┐");
    expect(quiet.at(-3)).toBe("2 resolved or from bots · A shows them");
    expect(quiet.at(-1)).toBe(
      "b open in the browser · A show resolved and bots too ? keys · esc back",
    );
    const loud = renderReview(
      panel,
      { ...banded, detail: hidden, showAll: true },
      100,
      HEIGHT,
      theme,
    ).lines.map(words);
    // `A` must unhide both kinds. Showing bots while resolved threads stay
    // invisible is what makes the key look broken.
    expect(loud[0]).toBe("┌ #128 feat: add auth · 2 threads in all ┐");
    expect(loud.join("\n")).toContain("src/bot.ts");
    expect(loud.join("\n")).toContain("src/auth.ts");
    expect(loud.join("\n")).not.toContain("A shows them");
    expect(loud.at(-1)).toBe(
      "b open in the browser · A leave out resolved and bots ? keys · esc back",
    );
  });
});
