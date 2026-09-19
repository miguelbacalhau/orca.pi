import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  elapsed,
  eventDetail,
  type PanelView,
  renderPanel,
  statusWord,
} from "../../../src/modes/orca/panel.ts";
import {
  agent,
  event,
  item,
  NOW,
  panel,
  RUN_ID,
  runList,
  state,
} from "./fixture.ts";

function themeWithSpies(ansi = false) {
  const fg = vi.fn((_role: string, text: string) =>
    ansi ? `\x1b[36m${text}\x1b[39m` : text,
  );
  const inverse = vi.fn((text: string) =>
    ansi ? `\x1b[7m${text}\x1b[27m` : text,
  );
  return { theme: { fg, inverse } as unknown as Theme, fg, inverse };
}
const overview: PanelView = { band: "agents", now: NOW };
const draw = (view: Partial<PanelView>, over = panel(), width = 100) => {
  const { theme } = themeWithSpies();
  return renderPanel(over, { ...overview, ...view }, width, theme).join("\n");
};

describe("orca sections", () => {
  it("stacks Run, Work items, and Agents with the header facts", () => {
    const { theme, fg, inverse } = themeWithSpies();
    const lines = renderPanel(panel(), overview, 100, theme);
    expect(lines[0]).toMatch(/^┌ Run .*┐$/);
    const text = lines.join("\n");
    expect(text).toContain(
      "Two files  ·  456789ab  ·  running  ·  Implementation",
    );
    expect(text).toContain("target feature/two-files  ·  base 0b1a40e");
    expect(text).toContain("worktree /r/orca-two-files");
    expect(text).toContain(
      "concurrency 2 · repair 2 · attempts 2 · publication 3 · checks 1",
    );
    expect(text).toContain(
      "fake/model  research, spec, plan, reconcile, review, verify",
    );
    expect(text).toContain("fake/coder (high)  implement, repair");
    expect(text).toMatch(/W1 {2}implement +feature\/two-files-W1/);
    expect(text).toMatch(/W2 {2}planned +← W1/);
    expect(text).toContain(
      "implement  running 3m12s  fake/coder  Implementation",
    );
    expect(text).toContain("plan       completed 45s  fake/model  Planning");
    for (const title of ["Run", "Work items", "Agents"]) {
      expect(fg).toHaveBeenCalledWith("mdHeading", ` ${title} `);
    }
    expect(fg).toHaveBeenCalledWith("success", "running");
    expect(fg).toHaveBeenCalledWith("success", "running 3m12s");
    expect(fg).toHaveBeenCalledWith("dim", "completed 45s");
    expect(text).not.toContain("›");
    expect(inverse).not.toHaveBeenCalled();
    expect(fg.mock.calls.some(([role]) => role === "borderAccent")).toBe(false);
  });

  it("draws the cursor and accent border only in the focused section", () => {
    const { theme, fg, inverse } = themeWithSpies(true);
    const lines = renderPanel(
      panel(),
      { ...overview, focus: "items", selectedItem: "W2", selectedAgent: "x" },
      100,
      theme,
    );
    expect(inverse).toHaveBeenCalledTimes(1);
    const selected = stripTerminalSequences(inverse.mock.calls[0]?.[0] ?? "");
    expect(selected).toContain("› W2");
    // One section carries the accent border: one top-left corner in accent.
    expect(
      fg.mock.calls.filter(
        ([role, text]) => role === "borderAccent" && text === "┌",
      ),
    ).toHaveLength(1);
    expect(stripTerminalSequences(lines.join("\n"))).not.toContain(
      "› implement",
    );
  });

  it("names cancellation, pending resolutions, and a worktree problem", () => {
    const text = draw(
      {},
      panel({
        state: state({
          status: "awaiting-resolution",
          cancellation: "cancelling",
          resolutions: [
            {
              id: "spec-0",
              phase: "Specification",
              reason: "R1: Missing coverage",
              file: "/f",
            },
          ],
        }),
        worktree: undefined,
        worktreeProblem: "Run base worktree identity changed",
      }),
    );
    expect(text).toContain("needs input");
    expect(text).toContain("cancelling");
    expect(text).toContain("awaiting spec-0  R1: Missing coverage");
    expect(text).toContain("worktree Run base worktree identity changed");
    expect(draw({}, panel({ worktree: undefined }))).toContain(
      "worktree none yet",
    );
  });

  it("marks findings, blockers, and a detached conflict worktree on an item", () => {
    const text = draw(
      {},
      panel({
        state: state({
          items: [
            item({
              stage: "blocked",
              findings: 2,
              blocker: "W0 failed",
              branch: "",
              worktree: "/r/orca-x-W1-conflict-0",
            }),
            item({ id: "W2", findings: 1, stage: "succeeded" }),
          ],
        }),
      }),
    );
    expect(text).toContain("2 findings  W0 failed  orca-x-W1-conflict-0");
    expect(text).toContain("1 finding");
    expect(draw({}, panel({ state: state({ items: [] }) }))).toContain(
      "(no work items yet)",
    );
  });

  it("draws a sidecar that still says running as stale once the run is unobserved", () => {
    const { theme, fg } = themeWithSpies();
    const text = renderPanel(
      panel({ state: state({ status: "interrupted" }) }),
      overview,
      100,
      theme,
    ).join("\n");
    expect(text).toContain("implement  stale 3m12s");
    expect(fg).toHaveBeenCalledWith("warning", "stale 3m12s");
    expect(fg).toHaveBeenCalledWith("error", "interrupted");
  });

  it("puts running agents first and windows the list around the cursor", () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      agent({
        id: `a-${i}`,
        name: `agent-${i}`,
        status: i === 14 ? "running" : "completed",
        startedAt: `2026-09-01T09:${String(59 - i).padStart(2, "0")}:00.000Z`,
        endedAt: i === 14 ? undefined : "2026-09-01T10:00:00.000Z",
      }),
    );
    const { theme, inverse } = themeWithSpies();
    const lines = renderPanel(
      panel({ agents: many }),
      { ...overview, focus: "agents", selectedAgent: "a-5" },
      100,
      theme,
    );
    const band = lines.slice(
      lines.findIndex((line) => line.includes("Agents")),
    );
    // Fifteen rows, the running one first: the window of ten starts one
    // row in, so the cursor sits mid-window, and four rows follow it.
    expect(band[1]).toContain("… 1 more");
    expect(band.at(-2)).toContain("… 4 more");
    expect(band.join("\n")).toContain("› agent-5");
    expect(inverse).toHaveBeenCalledOnce();
    expect(inverse.mock.calls[0]?.[0]).toContain("› agent-5");
    const top = renderPanel(panel({ agents: many }), overview, 100, theme);
    const first = top.find((line) => line.includes("agent-"));
    expect(first).toContain("agent-14  running");
    expect(top.join("\n")).not.toContain("…  more");
    expect(draw({}, panel({ agents: [] }))).toContain("(no agents yet)");
  });

  it("lists the recent events oldest first with their details", () => {
    const text = draw({ band: "events" });
    expect(text).toContain("Events");
    expect(text).not.toContain("Agents");
    expect(text).toContain("10:00:00  phase  Implementation");
    expect(text).toContain("10:20:30  stage  W1/implement in w1");
    expect(
      draw({ band: "events" }, panel({ state: state({ recent: [] }) })),
    ).toContain("(no events yet)");
  });

  it("summarizes each event type in a few words", () => {
    expect(eventDetail(event("item", { id: "W1", type: "started" }))).toBe(
      "W1 started",
    );
    expect(
      eventDetail(
        event("item", {
          id: "W2",
          type: "settled",
          status: "blocked",
          detail: "W1",
        }),
      ),
    ).toBe("W2 blocked: W1");
    expect(
      eventDetail(event("review", { key: "W1", round: 1, findings: [{}, {}] })),
    ).toBe("W1 round 1: 2 findings");
    expect(eventDetail(event("terminal", { status: "complete" }))).toBe(
      "complete",
    );
    expect(
      eventDetail(event("resolution-required", { id: "spec-0", reason: "R1" })),
    ).toBe("spec-0: R1");
    expect(
      eventDetail(event("retained-worktree", { key: "base", cwd: "/r/b" })),
    ).toBe("base → /r/b");
    expect(eventDetail(event("delivered", { item: "W1" }))).toBe("W1");
    expect(eventDetail(event("owner", { token: "secret" }))).toBe("");
    expect(eventDetail(event("committed", { key: "W1", commit: "c" }))).toBe(
      "W1",
    );
    expect(eventDetail(event("something-new", { x: 1 }))).toBe("");
  });

  it("waits for the tail, says when it is empty, and wraps it to the band", () => {
    const view: Partial<PanelView> = {
      band: "transcript",
      focus: "agents",
      selectedAgent: "20260901-100000-implement-abc123",
    };
    expect(draw(view)).toContain("Transcript · implement");
    expect(draw(view)).toContain("loading…");
    expect(
      draw({ ...view, transcript: { agent: "other", lines: ["x"] } }),
    ).toContain("loading…");
    const agentId = "20260901-100000-implement-abc123";
    expect(
      draw({ ...view, transcript: { agent: agentId, lines: [] } }),
    ).toContain("(empty)");
    const long = "word ".repeat(40).trim();
    const lines = renderPanel(
      panel(),
      {
        ...overview,
        ...view,
        transcript: { agent: agentId, lines: [long, "", "end"] },
      },
      60,
      themeWithSpies().theme,
    );
    expect(
      lines.filter((line) => line.includes("word")).length,
    ).toBeGreaterThan(3);
    expect(lines.at(-2)).toContain("end");
    for (const line of lines) expect(visibleWidth(line)).toBe(60);
    // Without a selected agent the transcript band is the agents band.
    expect(draw({ band: "transcript" })).toContain("Agents");
  });

  it("lists the runs in the empty state, and says when there are none", () => {
    const text = draw({ focus: "runs", selectedRun: RUN_ID }, runList());
    expect(text).toContain("Orca runs");
    expect(text).toContain(
      "› Two files  running-recently-observed · Implementation",
    );
    expect(text).toContain("  Other run  complete · Verification");
    expect(draw({}, { runs: [] })).toContain(
      "No runs. /orca new <description> starts one.",
    );
    expect(
      renderPanel(undefined, overview, 80, themeWithSpies().theme),
    ).toEqual(["loading…"]);
  });

  it.each([0, 1, 4, 10, 30, 60, 80, 120])(
    "fills exactly %d columns on every line",
    (width) => {
      const { theme } = themeWithSpies(true);
      for (const view of [
        overview,
        { ...overview, band: "events" as const },
        { ...overview, focus: "items" as const, selectedItem: "W1" },
      ]) {
        for (const line of renderPanel(panel(), view, width, theme)) {
          expect(visibleWidth(line)).toBe(width);
        }
      }
      for (const line of renderPanel(runList(), overview, width, theme)) {
        expect(visibleWidth(line)).toBe(width);
      }
    },
  );
});

describe("status words and elapsed times", () => {
  it.each([
    [state(), "running", "success"],
    [state({ status: "awaiting-resolution" }), "needs input", "warning"],
    [state({ status: "owned-or-uncertain" }), "unobserved", "warning"],
    [state({ status: "interrupted" }), "interrupted", "error"],
    [
      state({ status: "finished", outcome: { status: "complete" } }),
      "complete",
      "success",
    ],
    [
      state({ status: "finished", outcome: { status: "blocked" } }),
      "blocked",
      "error",
    ],
  ])("names %#", (run, word, color) => {
    expect(statusWord(run)).toEqual([word, color]);
  });

  it("formats seconds, minutes, and hours", () => {
    expect(elapsed(42_000)).toBe("42s");
    expect(elapsed(192_000)).toBe("3m12s");
    expect(elapsed(3_900_000)).toBe("1h05m");
    expect(elapsed(-5)).toBe("0s");
  });
});
