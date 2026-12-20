import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  type PanelView,
  renderOverview,
  renderTranscript,
} from "../../../src/modes/obj/panel.ts";
import { styleThrough } from "../../core/theme/stub.ts";
import {
  agent,
  NOW,
  OBJECTIVE_KEY,
  objectiveList,
  objectivePanel,
  panel,
} from "./fixture.ts";

function themeWithSpies(ansi = false) {
  const fg = vi.fn((_role: string, text: string) =>
    ansi ? `\x1b[36m${text}\x1b[39m` : text,
  );
  const bg = vi.fn((_role: string, text: string) =>
    ansi ? `\x1b[7m${text}\x1b[27m` : text,
  );
  // A light theme, so every mode color draws as its pi fallback.
  const bold = (text: string) => text;
  return {
    theme: {
      fg,
      bg,
      bold,
      style: styleThrough(fg),
      appearance: "light",
    } as unknown as Theme,
    fg,
    bg,
  };
}
const overview: PanelView = { now: NOW };
/** The screen is a fixed 40 rows unless a test is about its height. */
const HEIGHT = 40;
const draw = (
  view: Partial<PanelView>,
  over = panel(),
  width = 100,
  height = HEIGHT,
) => {
  const { theme } = themeWithSpies();
  return renderOverview(
    over,
    { ...overview, ...view },
    width,
    height,
    theme,
  ).join("\n");
};
const drawTranscript = (
  view: Partial<PanelView>,
  over = panel(),
  width = 100,
  height = HEIGHT,
) =>
  renderTranscript(
    over,
    { ...overview, ...view },
    width,
    height,
    themeWithSpies().theme,
  ).join("\n");

it("waits for the replay, says when it is empty, and draws its rows as given", () => {
  const view: Partial<PanelView> = {
    focus: "agents",
    selectedAgent: "20260901-100000-implement-abc123",
  };
  expect(drawTranscript(view)).toContain("Transcript · implement");
  expect(drawTranscript(view)).toContain("loading…");
  expect(
    drawTranscript({ ...view, transcript: { agent: "other", lines: ["x"] } }),
  ).toContain("loading…");
  const agentId = "20260901-100000-implement-abc123";
  expect(
    drawTranscript({ ...view, transcript: { agent: agentId, lines: [] } }),
  ).toContain("(empty)");
  // The rows come drawn to fit from the transcript view.
  const lines = renderTranscript(
    panel(),
    {
      ...overview,
      ...view,
      transcript: { agent: agentId, lines: ["a reply", "", "end"] },
    },
    60,
    HEIGHT,
    themeWithSpies().theme,
  );
  expect(lines).toHaveLength(HEIGHT);
  expect(lines.some((line) => line.includes("a reply"))).toBe(true);
  expect(lines.some((line) => line.includes("end"))).toBe(true);
  for (const line of lines) expect(visibleWidth(line)).toBe(60);
  // Without a selected agent the screen says so; without a run it loads.
  expect(drawTranscript({})).toContain("(no agent selected)");
  expect(drawTranscript({}, {}).trimEnd()).toBe("loading…");
});

it("keeps the end of a tail that is taller than the screen", () => {
  const agentId = "20260901-100000-implement-abc123";
  const lines = renderTranscript(
    panel(),
    {
      ...overview,
      selectedAgent: agentId,
      transcript: {
        agent: agentId,
        lines: Array.from({ length: 50 }, (_, i) => `line ${i}`),
      },
    },
    100,
    10,
    themeWithSpies().theme,
  );
  expect(lines).toHaveLength(10);
  expect(lines[1]).toContain("line 42");
  expect(lines[8]).toContain("line 49");
  expect(lines[9]).toMatch(/^└─+┘$/);
});
describe("objective screens", () => {
  it.each([
    [80, 11],
    [100, 19],
    [80, 16],
    [100, 24],
  ])(
    "keeps the active phase and question visible at %ix%i",
    (width, height) => {
      const text = draw({}, objectivePanel(), width, height);
      expect(text).toContain("P2");
      expect(text).toContain("D7  Which format?");
      expect(text.split("\n").length).toBeLessThanOrEqual(height);
    },
  );
  it("keeps a blocked phase in view above the editor at 80×16", () => {
    const fixture = objectivePanel();
    const phases = fixture.objective?.view.phases.filter(
      (p) => p.state !== "active",
    );
    const text = draw(
      {},
      objectivePanel({ phases, state: "blocked", executor: undefined }),
      80,
      11,
    );
    expect(text).toContain("P4");
    expect(text).toContain("D7  Which format?");
  });
  it("stacks Objective, Phases, Open decisions, and the executor's Agents", () => {
    const text = draw({}, objectivePanel());
    const order = [
      "┌ Objective",
      "Two files  ·  active",
      "branch feature/two-files  ·  base main (aaaaaaa)",
      "worktree /r/orca-two-files",
      "tokens ",
      "deliverable verified",
      "executor loop running",
      "┌ Phases",
      "┌ Open decisions",
      "D7  Which format?",
      "┌ Agents · loop",
      "implement  running  3m12s",
    ].map((part) => text.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Each phase row form, with its dependencies.
    expect(text).toMatch(/P1 +✓ done bbbbbbb +Create a/);
    expect(text).toMatch(/P2 +● implement · review r2 · loop +Create b +← P1/);
    expect(text).toMatch(/P3 +◌ pending +Create c/);
    expect(text).toMatch(/P4 +✕ blocked on D7 +Create d/);
    expect(text).not.toContain("›");
  });

  it("shows an implementer session as one agent, with the turns it took", () => {
    const panel = objectivePanel();
    const closed = agent({
      status: "completed",
      endedAt: "2026-09-01T10:03:00.000Z",
      turns: 3,
    });
    if (!panel.objective) throw new Error("no objective");
    panel.objective.agents = [closed];
    const text = draw({}, panel);
    expect(text).toMatch(/implement +completed .*3 turns/);
    expect(text.match(/implement +completed/g)).toHaveLength(1);
    // A single turn reads as one; an open session's count is not known yet.
    panel.objective.agents = [{ ...closed, turns: 1 }];
    expect(draw({}, panel)).toMatch(/1 turn(?!s)/);
    expect(draw({}, objectivePanel())).not.toMatch(/\d turn/);
  });
  it("colors each phase by its state and the state by its own color", () => {
    const { theme, fg } = themeWithSpies();
    renderOverview(objectivePanel(), overview, 100, HEIGHT, theme);
    expect(fg).toHaveBeenCalledWith("success", "✓ done bbbbbbb");
    expect(fg).toHaveBeenCalledWith(
      "customMessageLabel",
      "● implement · review r2 · loop",
    );
    expect(fg).toHaveBeenCalledWith("dim", "◌ pending");
    expect(fg).toHaveBeenCalledWith("error", "✕ blocked on D7");
    expect(fg).toHaveBeenCalledWith("customMessageLabel", "active");
  });

  it("draws the phase cursor, an interrupted executor, no plan, and no executor", () => {
    expect(
      draw({ focus: "items", selectedItem: "P2" }, objectivePanel()),
    ).toMatch(/› P2 +● implement/);
    const interrupted = draw(
      {},
      objectivePanel({
        executor: {
          kind: "loop",
          label: "loop",
          running: false,
          agents: [],
        },
        deliverable: "unverified — P2 (bbbbbbbbbbbb) committed anyway",
      }),
    );
    expect(interrupted).toContain("executor loop interrupted");
    expect(interrupted).toContain(
      "deliverable unverified — P2 (bbbbbbbbbbbb) committed anyway",
    );
    // A recording that says running is stale once nobody runs the executor.
    expect(interrupted).toContain("stale");
    const fresh = draw(
      {},
      objectivePanel({
        state: "discussing",
        planned: false,
        phases: [],
        open: [],
        executor: undefined,
      }),
    );
    expect(fresh).toContain("(no plan yet · /obj plan writes one)");
    expect(fresh).not.toContain("deliverable");
    expect(fresh).not.toContain("spikes ");
    expect(
      draw({}, objectivePanel({ spikes: ["S1 yes", "S2 running"] })),
    ).toContain("spikes S1 yes, S2 running");
    expect(fresh).not.toContain("Open decisions");
    expect(fresh).not.toContain("runs ");
    expect(fresh).toContain("┌ Agents ");
  });

  it("lists the objectives under their state, counts the archived", () => {
    const text = draw(
      { focus: "runs", selectedRun: `objective:${OBJECTIVE_KEY}` },
      objectiveList(),
    );
    const lines = text
      .split("\n")
      .map((line) => line.replace(/^│ ?|\s*│$/g, ""));
    const rows = lines.slice(1, 8);
    expect(rows).toEqual([
      "active",
      "› Two files  feature/two-files · 1/4 phases done",
      "discussing",
      "  Retry  feature/retry · no plan",
      "2 archived · /obj archive --undo restores one",
      "",
      "",
    ]);
    expect(lines[0]).toContain("Orca objectives");
  });
});
