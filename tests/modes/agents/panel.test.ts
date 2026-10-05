import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  agentLabel,
  box,
  compact,
  PANE_MIN_HEIGHT,
  PANE_MIN_WIDTH,
  paneTitle,
  renderRoster,
  rosterOrder,
  split,
  tile,
} from "../../../src/modes/agents/panel.ts";
import { elapsed } from "../../../src/session/agents/api.ts";
import { liveAgent } from "./fixture.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  inverse: (text: string) => text,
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
    expect(paneTitle(agent, 252_000, true)).toMatch(
      /^. implement · W3 · scripted · 4m12s · 2k$/,
    );
    const done = { ...agent, status: "completed" as const, endedAt: 9_000 };
    expect(paneTitle(done, 252_000, false)).toBe(
      "✓ implement · W3 · scripted · 9s · 2k · scrolled",
    );
    expect(paneTitle({ ...agent, status: "aborted" }, 0, true)).toMatch(/^■/);
    expect(paneTitle({ ...agent, status: "failed" }, 0, true)).toMatch(/^✕/);
  });

  it("formats times and counts compactly", () => {
    expect(elapsed(9_400)).toBe("9s");
    expect(elapsed(3_780_000)).toBe("1h03m");
    expect(compact(950)).toBe("950");
    expect(compact(38_200)).toBe("38k");
    expect(compact(1_250_000)).toBe("1.3M");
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
  });
});

describe("the roster", () => {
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

  it("marks the cursor's row in inverse video, which dim text survives", () => {
    const inverse = vi.fn((text: string) => text);
    const rows = ["a", "b"].map((id) => ({
      agent: liveAgent(id),
      mark: "hidden" as const,
    }));
    renderRoster(rows, "b", true, 40, 10, {
      ...theme,
      inverse,
    } as unknown as Theme);
    expect(inverse).toHaveBeenCalledOnce();
    expect(inverse.mock.calls[0]?.[0]).toContain("○ b");
  });
});
