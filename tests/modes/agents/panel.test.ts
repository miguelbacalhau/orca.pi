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
  paneTitle,
  ROSTER_WIDTH,
  type RosterMark,
  renderRoster,
  rosterOrder,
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
    expect(paneTitle(agent, 0, true)[1]).toBe("scripted · 9s · ↑1.0k ↓500");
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
    const title = (...args: Parameters<typeof paneTitle>) =>
      paneTitle(...args).join(" · ");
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
      for (const line of box(
        "✓ name",
        ["x"],
        width,
        3,
        theme,
        false,
        "W3 · 9s",
      ))
        expect(visibleWidth(line)).toBe(width);
    // Cut once, though a wide character leaves a column free.
    const [top = ""] = box("✓ 計画を見直す人", [], 16, 2, theme, false, "9s");
    expect(visibleWidth(top)).toBe(16);
    expect(top.match(/…/g)).toHaveLength(1);
  });

  it("draws a pane's name bold, in the accent with focus, and the rest muted", () => {
    const top = (focused: boolean) =>
      box("✓ plan", [], 60, 2, inked, focused, "scrolled · W3")[0];
    expect(top(false)).toContain(
      "<text:<bold: ✓ plan>><muted: · scrolled · W3 >",
    );
    expect(top(true)).toContain(
      "<accent:<bold: ✓ plan>><muted: · scrolled · W3 >",
    );
  });
});

describe("the roster", () => {
  /** The one row of a roster as wide as the mode's, without its borders. */
  const row = (
    name: string,
    cwd: string,
    options: {
      status?: LiveAgent["status"];
      mark?: RosterMark;
      cursor?: boolean;
      theme?: Theme;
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
        ROSTER_WIDTH,
        3,
        options.theme ?? theme,
      )[1] ?? ""
    );
  };

  it("gives the name its columns first, and the label what is left", () => {
    for (const name of [
      "orca-research",
      "orca-planner",
      "orca-plan-review",
      "orca-implement",
      "orca-code-review",
      "orca-verify",
      "orca-doctor",
    ]) {
      const only = `│ ● ${name.padEnd(19)}│`;
      expect(row(name, "/r/orca..research-snapshot-1b2c")).toBe(only);
      // Of a long directory, too little would be left to tell it by.
      expect(row(name, "/r/orca-add-rate-limiting")).toBe(only);
      expect(row(name, "/r/orca-add-rate-limiting-W3")).toBe(
        `│ ● ${name.padEnd(17)}W3│`,
      );
    }
    expect(row("scout", "/r/orca-add-rate-limiting")).toBe(
      "│ ● scout orca-add-rat…│",
    );
    expect(row("scout", "/r/main")).toBe("│ ● scout          main│");
    expect(row("a-name-beyond-every-column", "/r/x-W3")).toBe(
      "│ ● a-name-beyond-ever…│",
    );
    for (const name of ["計画を見直す人", "計画を見直す人と書く人"])
      expect(visibleWidth(row(name, "/r/orca-x-W3"))).toBe(ROSTER_WIDTH);
  });

  it("keeps a row's colors to its end, on the cursor and with a cut name too", () => {
    const codes: Record<string, number> = { error: 31, dim: 32, muted: 33 };
    const colored = {
      ...theme,
      fg: (color: string, text: string) =>
        `\x1b[${codes[color] ?? 34}m${text}\x1b[39m`,
      bg: (_color: string, text: string) => `\x1b[44m${text}\x1b[49m`,
    } as unknown as Theme;
    const name = "a-name-beyond-every-column";
    const cut = "a-name-beyond-ever…";
    const drawn = (options: Parameters<typeof row>[2]) =>
      row(name, "/r/x", { ...options, theme: colored });
    for (const cursor of [false, true]) {
      const [on, off] = cursor ? ["\x1b[44m", "\x1b[49m"] : ["", ""];
      // No reset within: a cut name's `…` would bring one.
      expect(drawn({ status: "failed", cursor })).toContain(
        `${on} \x1b[31m✕ ${cut}\x1b[39m\x1b[33m\x1b[39m${off}`,
      );
      expect(drawn({ mark: "hidden", cursor })).toContain(
        `${on} \x1b[32m○ ${cut}\x1b[39m\x1b[32m\x1b[39m${off}`,
      );
    }
    // The label is muted, and as dim as its name when the agent is hidden.
    const short = (mark: RosterMark) =>
      row("plan", "/r/orca-x-W3", { mark, theme: colored });
    expect(short("shown")).toContain("\x1b[33mW3\x1b[39m");
    expect(short("hidden")).toContain("\x1b[32mW3\x1b[39m");
  });

  it("keeps the cursor's agent on screen in a long roster", () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({
      agent: liveAgent(`agent-${i}`),
      mark: "shown" as const,
    }));
    const lines = renderRoster(rows, "agent-14", true, 40, 10, theme);
    expect(lines).toHaveLength(10);
    expect(lines.join("\n")).toContain("agent-14");
    expect(lines[1]).toContain("… 8 more");
  });

  it("marks the cursor's row with the theme's selection background", () => {
    const bg = vi.fn((_role: string, text: string) => text);
    const rows = ["a", "b"].map((id) => ({
      agent: liveAgent(id),
      mark: "hidden" as const,
    }));
    renderRoster(rows, "b", true, 40, 10, {
      ...theme,
      bg,
    } as unknown as Theme);
    expect(bg).toHaveBeenCalledOnce();
    expect(bg.mock.calls[0]?.[0]).toBe("selectedBg");
    expect(bg.mock.calls[0]?.[1]).toContain("○ b");
  });
});
