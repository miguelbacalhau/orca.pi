import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { GitPanel } from "../../../src/modes/git/mode.ts";
import {
  type PanelView,
  renderOverview,
  renderReview,
} from "../../../src/modes/git/panel.ts";
import { detail, index, pullRequest, thread } from "./fixture.ts";

function themeWithSpies(ansi = false) {
  const fg = vi.fn((_role: string, text: string) =>
    ansi ? `\x1b[36m${text}\x1b[39m` : text,
  );
  const inverse = vi.fn((text: string) =>
    ansi ? `\x1b[7m${text}\x1b[27m` : text,
  );
  return { theme: { fg, inverse } as unknown as Theme, fg, inverse };
}
const panel: GitPanel = {
  snapshot: {
    root: "/r",
    commonDir: "/r/.bare",
    active: "/r/main",
    default: "/r/main",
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
const overview = { focused: false };
/** The screen is a fixed 40 rows unless a test is about its height. */
const HEIGHT = 40;
const renderPanel = (
  over: GitPanel | undefined,
  view: PanelView,
  width: number,
  theme: Theme,
  height = HEIGHT,
) => renderOverview(over, view, width, height, theme);

describe("git sections", () => {
  it("borders Worktrees on the left and Status above Log on the right", () => {
    const { theme, fg, inverse } = themeWithSpies();
    const lines = renderPanel(panel, overview, 100, theme);
    expect(lines).toHaveLength(HEIGHT);
    expect(lines[0]).toMatch(/^┌ Worktrees .*┐ ┌ Status .*┐$/);
    expect(lines.find((line) => line.includes("Log"))).toMatch(
      /^│ +│ ┌ Log .*┐$/,
    );
    // Two status lines: a four-row box, a gap, and the log takes the rest.
    expect(lines[4]).toMatch(/^│ +│ +$/);
    expect(lines[5]).toMatch(/^│ +│ ┌ Log .*┐$/);
    expect(lines[1]).toContain("main *   main");
    for (const title of ["Worktrees", "Status", "Log"]) {
      expect(fg).toHaveBeenCalledWith("mdHeading", ` ${title} `);
    }
    expect(lines.at(-1)).toMatch(/^└.*┘ └.*┘$/);
    expect(lines.join("\n")).not.toContain("›");
    expect(fg.mock.calls.some(([role]) => role === "borderAccent")).toBe(false);
    expect(inverse).not.toHaveBeenCalled();
    expect(fg).toHaveBeenCalledWith("success", "*");
    expect(fg).toHaveBeenCalledWith("text", "feature");
    expect(fg).toHaveBeenCalledWith("accent", "feature/x");
  });

  it("confines selection to Worktrees and keeps simple titles while selecting elsewhere", () => {
    const { theme, fg, inverse } = themeWithSpies(true);
    const lines = renderPanel(
      panel,
      { focused: true, selectedPath: "/r/feature" },
      100,
      theme,
    );
    expect(inverse).toHaveBeenCalledTimes(1);
    const selected = stripTerminalSequences(inverse.mock.calls[0]?.[0] ?? "");
    expect(selected).toContain("› feature");
    expect(selected).not.toContain("notes.md");
    expect(selected).not.toContain("│");
    const rendered = lines.map(stripTerminalSequences).join("\n");
    expect(rendered).toContain("Status");
    expect(rendered).toContain("Log");
    expect(rendered).not.toContain("Status ·");
    expect(rendered).not.toContain("Log ·");
    expect(rendered).not.toContain("esc clear focus");
    expect(fg).toHaveBeenCalledWith("accent", "feature/x");
    expect(fg).toHaveBeenCalledWith("accent", "abc1234");
    expect(
      fg.mock.calls
        .filter(([role]) => role === "borderAccent")
        .every(([, text]) => !text.includes("Status") && !text.includes("Log")),
    ).toBe(true);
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
    const lines = renderPanel({ ...panel, status }, overview, 120, theme).join(
      "\n",
    );
    for (const line of status) expect(lines).toContain(`│ ${line}`);
    expect(fg).toHaveBeenCalledWith("toolDiffAdded", "A");
    for (const code of ["M", "T"])
      expect(fg).toHaveBeenCalledWith("warning", code);
    expect(fg).toHaveBeenCalledWith("toolDiffRemoved", "D");
    for (const code of ["?", "R", "C"])
      expect(fg).toHaveBeenCalledWith("accent", code);
    expect(fg).not.toHaveBeenCalledWith("warning", "mixed.ts");
  });

  it.each(["DD", "AU", "UD", "UA", "DU", "AA", "UU"])(
    "colors %s as a conflict before interpreting individual letters",
    (pair) => {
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
    },
  );

  it("retains loading, unsupported, clean, no-commits, and elision states", () => {
    const { theme } = themeWithSpies();
    expect(renderPanel(undefined, overview, 100, theme)[0]?.trimEnd()).toBe(
      "loading…",
    );
    expect(
      renderPanel(
        { snapshot: undefined, status: [], log: [] },
        overview,
        100,
        theme,
      )[0]?.trimEnd(),
    ).toBe("not in a bare-repo worktree layout");
    const empty = renderPanel(
      { ...panel, status: [], log: [] },
      overview,
      100,
      theme,
    ).join("\n");
    expect(empty).toContain("clean");
    expect(empty).toContain("(no commits)");
    const status = Array.from({ length: 15 }, (_, index) => ` M f${index}.ts`);
    // Forty rows hold all fifteen; thirty give status fourteen rows: eleven
    // lines and the count of the rest.
    expect(
      renderPanel({ ...panel, status }, overview, 100, theme).join("\n"),
    ).toContain("f14.ts");
    const limited = renderPanel(
      { ...panel, status },
      overview,
      100,
      theme,
      30,
    ).join("\n");
    expect(limited).toContain("f10.ts");
    expect(limited).not.toContain("f11.ts");
    expect(limited).toContain("… 4 more");
  });

  it("gives the log every row the status does not need", () => {
    const { theme } = themeWithSpies();
    const log = Array.from({ length: 60 }, (_, i) => `c${i} commit ${i}`);
    const lines = renderPanel({ ...panel, log }, overview, 100, theme);
    const first = lines.findIndex((line) => line.includes("┌ Log"));
    // Status (4) + gap (1): the log box is rows 5..39, 33 commits inside.
    expect(first).toBe(5);
    expect(lines[6]).toContain("c0 commit 0");
    expect(lines[38]).toContain("c32 commit 32");
    expect(lines[39]).toMatch(/^└─+┘ └─+┘$/);
    expect(lines.join("\n")).not.toContain("c33 ");
  });

  it.each([0, 1, 2, 3, 5, 8, 13, 41, 100])(
    "fills exactly %d rows on both screens",
    (height) => {
      const { theme } = themeWithSpies(true);
      const busy: GitPanel = {
        ...panel,
        status: Array.from({ length: 30 }, (_, i) => ` M f${i}.ts`),
        log: Array.from({ length: 30 }, (_, i) => `c${i} commit`),
      };
      const views: PanelView[] = [
        overview,
        { focused: true, selectedPath: "/r/feature", prs: index() },
        {
          focused: true,
          selectedPath: "/r/feature",
          prs: index(),
          detail: detail({
            threads: Array.from({ length: 20 }, (_, i) =>
              thread({ id: `T_${i}`, line: i }),
            ),
          }),
        },
      ];
      for (const render of [renderOverview, renderReview]) {
        for (const over of [panel, busy, undefined]) {
          for (const view of views) {
            const lines = render(over, view, 100, height, theme);
            expect(lines).toHaveLength(height);
            for (const line of lines) expect(visibleWidth(line)).toBe(100);
          }
        }
      }
    },
  );

  it.each([0, 1, 4, 10, 30, 60, 80, 120])(
    "fits ANSI and Unicode content within %i columns without stacking",
    (width) => {
      const { theme } = themeWithSpies(true);
      const unicode: GitPanel = {
        ...panel,
        status: ["AM 界👩‍💻é".repeat(20)],
        log: ["abc1234 界👩‍💻é".repeat(20)],
      };
      const lines = renderPanel(
        unicode,
        { focused: true, selectedPath: "/r/main" },
        width,
        theme,
      );
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      // Stripping terminal sequences must not leave partial CSI or surrogate bytes.
      for (const line of lines) {
        const plain = stripTerminalSequences(line);
        expect(plain).not.toContain("\x1b");
        expect(plain.isWellFormed()).toBe(true);
      }
      if (width >= 60) {
        expect(stripTerminalSequences(lines[0] ?? "")).toMatch(
          /Worktrees.*Status/,
        );
        expect(lines.every((line) => visibleWidth(line) === width)).toBe(true);
      }
    },
  );
});

describe("the pull-request cell", () => {
  /** The row as the terminal shows it, with the link escapes taken out. */
  const row = (view: PanelView, width: number, name = "feature") => {
    const { theme } = themeWithSpies();
    return stripTerminalSequences(
      renderPanel(panel, view, width, theme).find((line) =>
        line.includes(` ${name}`),
      ) ?? "",
    );
  };

  it("is blank with no index, a dim ellipsis while one is in flight", () => {
    expect(row(overview, 100)).not.toContain("#");
    expect(row({ ...overview, prsPending: true }, 100)).toContain("…");
    // The worktree with no pull request never gets a placeholder once the
    // index has landed.
    expect(row({ ...overview, prs: index() }, 100, "main")).not.toContain("#");
    expect(row({ ...overview, prs: index() }, 100, "main")).not.toContain("…");
  });

  it("shows the number and verdict, and the decision when the width allows", () => {
    expect(row({ ...overview, prs: index() }, 100)).toContain(
      "#128 ✓ approved",
    );
    const narrow = row({ ...overview, prs: index() }, 70);
    expect(narrow).toContain("#128 ✓");
    expect(narrow).not.toContain("approved");
    // Below four columns the cell is dropped, not stubbed.
    expect(row({ ...overview, prs: index() }, 60)).not.toContain("#");
  });

  it("lines every row up in columns, cutting names and branches only when crowded", () => {
    const { theme } = themeWithSpies();
    const entry = panel.snapshot?.entries[1];
    if (entry === undefined) throw new Error("fixture");
    const wide: GitPanel = {
      ...panel,
      snapshot: {
        ...(panel.snapshot as NonNullable<GitPanel["snapshot"]>),
        entries: [
          ...(panel.snapshot?.entries ?? []),
          { ...entry, path: "/r/fix", name: "fix", branch: "fix/y" },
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
    const prs: PanelView["prs"] = {
      prs: [
        { ...pullRequest, number: 7, branch: "fix/y", checks: "failing" },
        pullRequest,
      ],
      ahead: new Map(),
    };
    const render = (width: number) => {
      const lines = renderPanel(wide, { ...overview, prs }, width, theme).map(
        stripTerminalSequences,
      );
      return ["main", "feature", "fix", "a-very", "spike"].map(
        (name) => lines.find((l) => l.includes(` ${name}`)) ?? "",
      );
    };
    // With room, nothing is cut.
    const roomy = render(300)[3];
    expect(roomy).toContain("a-very-long-worktree-name-indeed  ");
    expect(roomy).toContain(
      "someone/an-extremely-long-branch-name-for-a-feature",
    );
    // Crowded, the wider column gives up just enough for the pull request.
    const crowded = render(200)[3];
    expect(crowded).toContain("a-very-long-worktree-name-indeed  ");
    expect(crowded).toContain("someone/an-extremely-long-branch-name-…");
    // Cramped, the branch stops at its cap, the name gives up the rest, and
    // the decision goes.
    const cramped = render(160);
    expect(cramped[3]).toContain("a-very-long-worktree-name-in…");
    expect(cramped[3]).toContain("someone/an-extremely-long-branc…");
    expect(cramped[1]).toContain("#128 ✓");
    expect(cramped.join("\n")).not.toContain("approved");

    const rows = render(200);
    // Branches start in one column, even where they match the name.
    const branchAt = rows.map((row, i) =>
      row.indexOf(
        ["main", "feature/x", "fix/y", "someone/", "(detached)"][i] ?? "",
        6,
      ),
    );
    expect(new Set(branchAt).size).toBe(1);
    // Pull-request numbers, verdicts, and decisions share their columns.
    expect(rows[1]?.indexOf("#128")).toBe(rows[2]?.indexOf("#7"));
    expect(rows[1]?.indexOf("✓")).toBe(rows[2]?.indexOf("✗"));
    expect(rows[1]).toContain("#128 ✓ approved");
    expect(rows[2]).toContain("#7   ✗ approved");
    expect(rows[0]).not.toContain("#");
  });

  it("drops the decision on every row when one row's does not fit", () => {
    const lines = renderPanel(
      panel,
      { ...overview, prs: index() },
      70,
      themeWithSpies().theme,
    ).map(stripTerminalSequences);
    expect(lines.join("\n")).not.toContain("approved");
  });

  it("replaces the verdict with an ahead marker when the head is unpushed", () => {
    expect(row({ ...overview, prs: index(2) }, 100)).toContain("#128 ↑2");
    expect(row({ ...overview, prs: index(-1) }, 100)).toContain("#128 ↑?");
  });

  it("wraps the number in an OSC 8 hyperlink and dims a draft", () => {
    const { theme, fg } = themeWithSpies();
    const lines = renderPanel(
      panel,
      { ...overview, prs: index(0, { isDraft: true }) },
      100,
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
    focused: true,
    selectedPath: "/r/feature",
    prs: index(),
  };
  const review = (
    over: GitPanel | undefined,
    view: PanelView,
    width = 100,
    height = HEIGHT,
  ) => renderReview(over, view, width, height, themeWithSpies().theme);

  it("is one full-screen box describing the selected worktree's pull request", () => {
    const { theme, fg } = themeWithSpies();
    const lines = renderReview(
      panel,
      { ...banded, detail: detail() },
      100,
      HEIGHT,
      theme,
    );
    expect(lines).toHaveLength(HEIGHT);
    expect(lines[0]).toMatch(/^┌ Pull request .*┐$/);
    expect(fg).not.toHaveBeenCalledWith("mdHeading", " Log ");
    expect(fg).not.toHaveBeenCalledWith("mdHeading", " Worktrees ");
    expect(lines.at(-1)).toMatch(/^└─+┘$/);
    const text = lines.join("\n");
    expect(text).toContain("#128 feat: add auth");
    expect(text).toContain("feature/x → main");
    expect(text).toContain("src/auth.ts");
    expect(text).toContain("@@ -40,6 +40,9 @@");
    expect(text).toContain(":42  bob");
    expect(text).toContain("Handle the null case here.");
    expect(text).toContain("Reviews");
    expect(text).toContain("bob  changes-requested");
  });

  it("describes the active checkout when nothing is selected", () => {
    // `main` is active and has no pull request.
    expect(
      review(panel, { focused: false, prs: index() }).join("\n"),
    ).toContain("No pull request for this worktree");
    const active = {
      ...panel,
      snapshot: { ...panel.snapshot, active: "/r/feature" },
    } as GitPanel;
    expect(
      review(active, { focused: false, prs: index(), detail: detail() }).join(
        "\n",
      ),
    ).toContain("#128 feat: add auth");
  });

  it("waits for the detail, and says when GitHub has more than one page", () => {
    expect(review(panel, banded).join("\n")).toContain("│ loading…");
    expect(
      review(panel, { ...banded, detail: detail({ truncated: true }) }).join(
        "\n",
      ),
    ).toContain("more on GitHub than one page shows");
    expect(review(undefined, banded)[0]?.trimEnd()).toBe("loading…");
    expect(
      review(
        { snapshot: undefined, status: [], log: [] },
        banded,
      )[0]?.trimEnd(),
    ).toBe("not in a bare-repo worktree layout");
  });

  it("draws whole threads while they fit and counts the rest", () => {
    const threads = Array.from({ length: 12 }, (_, i) =>
      thread({ id: `T_${i}`, line: i }),
    );
    // Each thread is three rows; 20 rows hold the two header rows, the
    // file row, and four threads.
    const lines = review(
      panel,
      { ...banded, detail: detail({ threads }) },
      100,
      20,
    );
    expect(lines).toHaveLength(20);
    const text = lines.join("\n");
    expect(text).toContain(":3  bob");
    expect(text).not.toContain(":4  bob");
    expect(text).toContain("… 8 more threads");
    // Taller, every thread is drawn.
    expect(
      review(panel, { ...banded, detail: detail({ threads }) }, 100, 60).join(
        "\n",
      ),
    ).not.toContain("more threads");
  });

  it("hides resolved and bot threads until A, and counts what it hid", () => {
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
    ).join("\n");
    expect(quiet).toContain("No unresolved review threads");
    expect(quiet).toContain("2 resolved or from bots (A to show)");
    const loud = renderReview(
      panel,
      { ...banded, detail: hidden, showAll: true },
      100,
      HEIGHT,
      theme,
    ).join("\n");
    // `A` must unhide both kinds. Showing bots while resolved threads stay
    // invisible is what makes the key look broken.
    expect(loud).toContain("src/bot.ts");
    expect(loud).toContain("src/auth.ts");
    expect(loud).not.toContain("(A to show)");
  });

  it.each([0, 4, 30, 60, 80, 120])(
    "keeps every line inside %i columns, links and colours included",
    (width) => {
      const { theme } = themeWithSpies(true);
      for (const [render, view] of [
        [renderOverview, { ...overview, prs: index(3) }],
        [renderReview, { ...banded, detail: detail() }],
      ] as const) {
        const lines = render(panel, view, width, HEIGHT, theme);
        expect(lines).toHaveLength(HEIGHT);
        expect(lines.every((line) => visibleWidth(line) === width)).toBe(true);
      }
    },
  );
});
