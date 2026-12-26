import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { LiveAgent } from "../../../src/core/subagents/api.ts";
import { scratchName } from "../../../src/core/worktree/api.ts";
import {
  agentLabel,
  box,
  PANE_MIN_HEIGHT,
  PANE_MIN_WIDTH,
  paneInk,
  paneTitle,
  ROSTER_WIDTH,
  type RosterMark,
  renderRoster,
  rosterLine,
  rosterOrder,
  rosterTitle,
  split,
  tile,
} from "../../../src/modes/agents/panel.ts";
import { elapsed } from "../../../src/session/agents/api.ts";
import { liveAgent } from "../../session/agents/fixture.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
  style: (text: string) => text,
} as unknown as Theme;

/** Shows what is drawn in which ink: `<error:…>`. */
const inked = {
  fg: (color: string, text: string) => `<${color}:${text}>`,
  bg: (color: string, text: string) => `<${color}:${text}>`,
  bold: (text: string) => `<bold:${text}>`,
  style: (text: string) => `<accent:${text}>`,
} as unknown as Theme;

describe("tiling", () => {
  it("fits as many panes of the minimum size as the area holds", () => {
    const tiled = tile(["a", "b", "c"], undefined, false, 200, 40);
    expect(tiled).toMatchObject({
      kind: "tiles",
      cols: 3,
      rows: 1,
      tiled: ["a", "b", "c"],
      overflow: [],
    });
    expect(
      tile(["a", "b", "c", "d", "e"], undefined, false, 100, 40),
    ).toMatchObject({ cols: 2, rows: 3, tiled: ["a", "b", "c", "d", "e"] });
  });

  it("drops to one pane when not even one fits", () => {
    for (const [width, height] of [
      [PANE_MIN_WIDTH - 1, 40],
      [200, PANE_MIN_HEIGHT - 1],
      [0, 0],
    ] as const) {
      expect(tile(["a", "b"], "b", false, width, height)).toMatchObject({
        kind: "single",
        tiled: ["b"],
        overflow: ["a"],
      });
    }
    expect(tile(["a", "b"], undefined, false, 10, 3).tiled).toEqual(["a"]);
  });

  it("splits sizes with the remainder on the left", () => {
    expect(split(101, 3)).toEqual([34, 34, 33]);
    expect(split(10, 0)).toEqual([]);
  });
});

describe("labels and titles", () => {
  it("names an Orca item agent by its work item, anything else by its directory", () => {
    const workflow = { runId: "run", phase: "implement" };
    expect(
      agentLabel(liveAgent("a", { cwd: "/r/orca-two-files-W3", workflow })),
    ).toBe("W3");
    expect(
      agentLabel(liveAgent("a", { cwd: "/r/orca-two-files", workflow })),
    ).toBe("orca-two-files");
    expect(agentLabel(liveAgent("a", { cwd: "/r/orca-x-W3" }))).toBe(
      "orca-x-W3",
    );
  });

  it("has no label for an agent in a temporary checkout", () => {
    const agent = liveAgent("a", {
      cwd: `/r/${scratchName("research-snapshot-1b2c")}`,
      endedAt: 9_000,
      status: "completed",
    });
    expect(agentLabel(agent)).toBeUndefined();
    expect(paneTitle(agent, 0, true)[1]).toEqual([
      "scripted",
      "9s",
      "↑1.0k ↓500",
    ]);
  });

  it("gathers a run's agents where its first one started", () => {
    const run = { runId: "r1", phase: "p" };
    const order = rosterOrder([
      liveAgent("a", { workflow: run }),
      liveAgent("b"),
      liveAgent("c", { workflow: run }),
      liveAgent("d", { workflow: { runId: "r2", phase: "p" } }),
    ]).map((agent) => agent.id);
    expect(order).toEqual(["a", "c", "b", "d"]);
  });

  it("titles a pane with status, name, label, model, time, and tokens", () => {
    const agent = liveAgent("implement", {
      cwd: "/r/orca-x-W3",
      workflow: { runId: "r", phase: "implement" },
      startedAt: 0,
    });
    const title = (...args: Parameters<typeof paneTitle>) => {
      const [name, parts] = paneTitle(...args);
      return [name, ...parts].join(" · ");
    };
    expect(title(agent, 252_000, true)).toMatch(
      /^. implement · W3 · scripted · 4m12s · ↑1\.0k ↓500$/,
    );
    const done = { ...agent, status: "completed" as const, endedAt: 9_000 };
    expect(title(done, 252_000, false)).toBe(
      "✓ implement · scrolled · W3 · scripted · 9s · ↑1.0k ↓500",
    );
    // Nothing reported yet is not zero tokens; a reported zero is.
    const nothing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const quiet = { ...done.transcript, usage: nothing };
    expect(
      title(
        { ...done, transcript: { ...quiet, usageReported: false } },
        0,
        true,
      ),
    ).toBe("✓ implement · W3 · scripted · 9s");
    expect(
      title(
        { ...done, transcript: { ...quiet, usageReported: true } },
        0,
        true,
      ),
    ).toBe("✓ implement · W3 · scripted · 9s · ↑0 ↓0");
    expect(title({ ...agent, status: "aborted" }, 0, true)).toMatch(/^■/);
    expect(title({ ...agent, status: "failed" }, 0, true)).toMatch(/^✕/);
  });

  it("formats times compactly", () => {
    expect(elapsed(9_400)).toBe("9s");
    expect(elapsed(3_780_000)).toBe("1h03m");
  });

  it("boxes exactly its size, whatever the title", () => {
    const lines = box(
      "a very long title ".repeat(10),
      ["x"],
      30,
      5,
      theme,
      true,
    );
    expect(lines).toHaveLength(5);
    for (const line of lines) expect(visibleWidth(line)).toBe(30);
    for (const width of [2, 3, 5, 14, 15, 16, 17, 30, 60])
      for (const line of box("✓ name", ["x"], width, 3, theme, false, [
        "W3",
        "9s",
      ]))
        expect(visibleWidth(line)).toBe(width);
    // Cut once, though a wide character leaves a column free.
    const [top = ""] = box("✓ 計画を見直す人", [], 16, 2, theme, false, ["9s"]);
    expect(visibleWidth(top)).toBe(16);
    expect(top.match(/…/g)).toHaveLength(1);
  });

  it("gives up whole parts of a title from the end where the pane is narrow, never half of one", () => {
    const parts = ["orca-two-files", "scripted", "3m20s", "↑1.0k ↓500"];
    const top = (width: number) =>
      box("⠧ implement", [], width, 2, theme, false, parts)[0];
    expect(top(70)).toMatch(
      /^┌ ⠧ implement · orca-two-files · scripted · 3m20s · ↑1\.0k ↓500 ─+┐$/,
    );
    expect(top(54)).toMatch(
      /^┌ ⠧ implement · orca-two-files · scripted · 3m20s ─+┐$/,
    );
    expect(top(40)).toMatch(/^┌ ⠧ implement · orca-two-files ─+┐$/);
    expect(top(20)).toMatch(/^┌ ⠧ implement ─+┐$/);
    for (const width of [70, 54, 40, 20, 12])
      expect(visibleWidth(top(width) ?? "")).toBe(width);
  });

  it("draws a pane's name bold in the ink of what its agent does, the rest muted, and the border in the accent with the keys", () => {
    const top = (focused: boolean, ink?: "error" | "accent" | "text") =>
      box("✓ plan", [], 60, 2, inked, focused, ["scrolled", "W3"], ink)[0];
    expect(top(false)).toContain(
      "<text:<bold: ✓ plan>><muted: · scrolled · W3 >",
    );
    expect(top(false, "error")).toContain("<error:<bold: ✓ plan>>");
    expect(top(false, "accent")).toContain("<accent:<bold: ✓ plan>>");
    expect(top(false)).toMatch(/^<borderMuted:┌>/);
    expect(top(true)).toMatch(/^<accent:┌>/);
    expect(paneInk(liveAgent("a"))).toBe("accent");
    expect(paneInk(liveAgent("a", { status: "failed" }))).toBe("error");
    expect(paneInk(liveAgent("a", { status: "completed" }))).toBe("text");
  });
});

describe("the roster", () => {
  const NOW = 200_000;
  /** The one row of a roster as wide as the mode's, without its borders. */
  const row = (
    name: string,
    cwd: string,
    options: {
      status?: LiveAgent["status"];
      mark?: RosterMark;
      cursor?: boolean;
      theme?: Theme;
      width?: number;
    } = {},
  ) => {
    const agent = liveAgent("a", {
      name,
      cwd,
      status: options.status ?? "running",
      workflow: { runId: "r", phase: "p" },
    });
    return (
      renderRoster(
        [{ agent, mark: options.mark ?? "shown" }],
        options.cursor ? "a" : undefined,
        true,
        options.width ?? ROSTER_WIDTH,
        3,
        options.theme ?? theme,
        NOW,
      ).lines[1] ?? ""
    );
  };

  it("gives the name its columns first, with how long it runs at the right edge, and the label only where it fits whole", () => {
    expect(row("implement", "/r/orca-two-files")).toBe(
      "│   ● implement    3m20s │",
    );
    expect(row("implement", "/r/orca-two-files", { cursor: true })).toBe(
      "│ › ● implement    3m20s │",
    );
    expect(row("web-research", "/r/x", { status: "failed" })).toBe(
      "│   ✕ web-research 3m20s │",
    );
    expect(row("a-name-beyond-every-column", "/r/x-W3")).toBe(
      "│   ● a-name-beyo… 3m20s │",
    );
    expect(row("plan", "/r/orca-add-rate-limiting-W3")).toBe(
      "│   ● plan  W3     3m20s │",
    );
    // With the screen to itself there is room for where it works.
    expect(row("plan", "/r/orca-two-files", { width: 50 })).toBe(
      `│   ● plan  orca-two-files${" ".repeat(17)}3m20s │`,
    );
    // An agent in a temporary checkout has no label.
    expect(row("plan", `/r/${scratchName("snapshot")}`, { width: 50 })).toBe(
      `│   ● plan${" ".repeat(33)}3m20s │`,
    );
    for (const name of ["計画を見直す人", "計画を見直す人と書く人"])
      for (const width of [ROSTER_WIDTH, 12, 9, 6, 4])
        expect(visibleWidth(row(name, "/r/orca-x-W3", { width }))).toBe(width);
  });

  it("says in its title how many run, and on its last row what is true of all", () => {
    const rows = (marks: RosterMark[], status: LiveAgent["status"][] = []) =>
      marks.map((mark, index) => ({
        agent: liveAgent(`a${index}`, {
          status: status[index] ?? "running",
        }),
        mark,
      }));
    const draw = (list: ReturnType<typeof rows>) =>
      renderRoster(list, "a0", true, 50, 8, theme, NOW).lines;
    expect(draw(rows(["shown", "shown"]))[0]).toMatch(
      /^┌ Agents · 2 running ─+┐$/,
    );
    expect(draw(rows(["shown", "overflow", "overflow"])).at(-2)).toMatch(
      /^│ 2 more have no room +│$/,
    );
    expect(draw(rows(["shown", "overflow"])).at(-2)).toMatch(
      /^│ 1 more has no room +│$/,
    );
    expect(draw(rows(["hidden", "hidden"])).at(-2)).toMatch(
      /^│ All that run are hidden · space shows one +│$/,
    );
    const ended = draw(rows(["hidden"], ["completed"]));
    expect(ended[0]).toMatch(/^┌ Agents · none running ─+┐$/);
    expect(ended.at(-2)).toMatch(/^│ None runs · enter opens one +│$/);
    expect(rosterTitle(rows(["shown"], ["failed"]))).toBe(
      "Agents · none running",
    );
  });

  it("draws a failure in the error ink, a hidden agent dim, and the time muted", () => {
    const line = (status: LiveAgent["status"], mark: RosterMark) =>
      rosterLine(
        { agent: liveAgent("a", { status, endedAt: 1000 }), mark },
        20,
        inked,
        NOW,
      );
    expect(line("failed", "shown")).toMatch(
      /^<error:✕ a><muted: {2}a> +<muted:1s>$/,
    );
    expect(line("completed", "hidden")).toMatch(
      /^<dim:✓ a><dim: {2}a> +<dim:1s>$/,
    );
    expect(line("completed", "shown")).toMatch(
      /^<success:✓> a<muted: {2}a> +<muted:1s>$/,
    );
  });

  it("keeps the cursor's agent on screen in a long roster, and says which row was drawn with it", () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({
      agent: liveAgent(`agent-${i}`),
      mark: "shown" as const,
    }));
    const frame = renderRoster(rows, "agent-14", true, 40, 10, theme, NOW);
    expect(frame.lines).toHaveLength(10);
    expect(frame.lines.join("\n")).toContain("› ● agent-14");
    expect(frame.lines[1]).toContain("… 8 more");
    expect(frame.shown).toBe(14);
    // A box of borders alone drew no row.
    expect(renderRoster(rows, "agent-14", true, 40, 2, theme, NOW).shown).toBe(
      -1,
    );
  });

  it("marks the cursor's row with the theme's selection background", () => {
    const bg = vi.fn((_role: string, text: string) => text);
    const rows = ["a", "b"].map((id) => ({
      agent: liveAgent(id),
      mark: "hidden" as const,
    }));
    renderRoster(
      rows,
      "b",
      true,
      40,
      10,
      {
        ...theme,
        bg,
      } as unknown as Theme,
      NOW,
    );
    expect(bg).toHaveBeenCalledOnce();
    expect(bg.mock.calls[0]?.[0]).toBe("selectedBg");
    expect(bg.mock.calls[0]?.[1]).toContain("○ b");
  });
});
