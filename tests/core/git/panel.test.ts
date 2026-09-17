import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { GitPanel } from "../../../core/git/mode.ts";
import { renderPanel } from "../../../core/git/panel.ts";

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

describe("git sections", () => {
  it("borders Worktrees on the left and Status above Log on the right", () => {
    const { theme, fg, inverse } = themeWithSpies();
    const lines = renderPanel(panel, overview, 100, theme);
    expect(lines[0]).toMatch(/^┌ Worktrees .*┐ ┌ Status .*┐$/);
    expect(lines.find((line) => line.includes("Log"))).toMatch(
      /^│ +│ ┌ Log .*┐$/,
    );
    expect(lines[1]).toContain("main *  default");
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
    expect(renderPanel(undefined, overview, 100, theme)[0]).toBe("loading…");
    expect(
      renderPanel(
        { snapshot: undefined, status: [], log: [] },
        overview,
        100,
        theme,
      )[0],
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
    const limited = renderPanel(
      { ...panel, status },
      overview,
      100,
      theme,
    ).join("\n");
    expect(limited).toContain("f11.ts");
    expect(limited).not.toContain("f12.ts");
    expect(limited).toContain("… 3 more");
  });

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
