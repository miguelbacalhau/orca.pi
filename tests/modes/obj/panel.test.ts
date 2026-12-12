import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  eventDetail,
  type PanelView,
  panelStatus,
  renderEvents,
  renderOverview,
  renderTranscript,
} from "../../../src/modes/obj/panel.ts";
import { styleThrough } from "../../core/theme/stub.ts";
import {
  agent,
  event,
  item,
  NOW,
  OBJECTIVE_KEY,
  objectiveList,
  objectivePanel,
  panel,
  RUN_ID,
  runList,
  state,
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
const drawEvents = (over = panel(), width = 100, height = HEIGHT) =>
  renderEvents(over, overview, width, height, themeWithSpies().theme).join(
    "\n",
  );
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

describe("orca sections", () => {
  it("stacks Run, Work items, and Agents with the header facts", () => {
    const { theme, fg, bg } = themeWithSpies();
    const lines = renderOverview(panel(), overview, 100, HEIGHT, theme);
    expect(lines).toHaveLength(HEIGHT);
    expect(lines[0]).toMatch(/^┌ Run .*┐$/);
    // The agents box takes every row that is left.
    expect(lines.at(-1)).toMatch(/^└─+┘$/);
    const text = lines.join("\n");
    expect(text).toMatch(
      /Two files {2}· {2}456789ab {2}· {2}. running {2}· {2}implement/,
    );
    expect(fg).toHaveBeenCalledWith(
      "accent",
      expect.stringMatching(/^. running$/),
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
    // Every column starts at the same offset on every row.
    expect(text).toContain(
      "W1  implement  Write the first file         feature/two-files-W1",
    );
    expect(text).toContain("W2  pending    Write the second file  ← W1");
    expect(text).toContain(
      "implement  running    3m12s  fake/coder  implement",
    );
    expect(text).toContain("plan       completed  45s    fake/model  plan");
    for (const title of ["Run", "Work items", "Agents"]) {
      expect(fg).toHaveBeenCalledWith("text", ` ${title} `);
    }
    expect(fg).toHaveBeenCalledWith("accent", "running");
    expect(fg).toHaveBeenCalledWith("accent", "3m12s");
    expect(fg).toHaveBeenCalledWith("dim", "completed");
    expect(text).not.toContain("›");
    expect(bg).not.toHaveBeenCalled();
    expect(
      fg.mock.calls.some(
        ([role]) => role === "customMessageLabel" && text === "┌",
      ),
    ).toBe(false);
  });

  it("draws the cursor and accent border only in the focused section", () => {
    const { theme, fg, bg } = themeWithSpies(true);
    const lines = renderOverview(
      panel(),
      { ...overview, focus: "items", selectedItem: "W2", selectedAgent: "x" },
      100,
      HEIGHT,
      theme,
    );
    expect(bg).toHaveBeenCalledTimes(1);
    const selected = stripTerminalSequences(bg.mock.calls[0]?.[1] ?? "");
    expect(selected).toContain("› W2");
    // One section carries orca's purple accent border: one top-left corner.
    expect(
      fg.mock.calls.filter(
        ([role, text]) => role === "customMessageLabel" && text === "┌",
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
    expect(text).toContain("orca-x-W1-conflict-0  2 findings  W0 failed");
    expect(text).toContain("1 finding");
    expect(draw({}, panel({ state: state({ items: [] }) }))).toContain(
      "(no work items yet)",
    );
  });

  it("draws a sidecar that still says running as stale once the run is unobserved", () => {
    const { theme, fg } = themeWithSpies();
    const text = renderOverview(
      panel({ state: state({ status: "interrupted" }) }),
      overview,
      100,
      HEIGHT,
      theme,
    ).join("\n");
    expect(text).toContain("implement  stale      3m12s");
    expect(fg).toHaveBeenCalledWith("warning", "stale");
    expect(fg).toHaveBeenCalledWith("warning", "■ interrupted");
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
    const { theme, bg } = themeWithSpies();
    // Run (9 rows) and Work items (4) leave a 14-row agents box: 12 rows.
    const lines = renderOverview(
      panel({ agents: many }),
      { ...overview, focus: "agents", selectedAgent: "a-5" },
      100,
      27,
      theme,
    );
    expect(lines).toHaveLength(27);
    const band = lines.slice(
      lines.findIndex((line) => line.includes("Agents")),
    );
    expect(band).toHaveLength(14);
    // Fifteen rows, the running one first: a window of ten starts one row
    // in, so the cursor sits mid-window, four rows follow it, and the two
    // elision rows fit inside the box.
    expect(band[1]).toContain("… 1 more");
    expect(band.at(-2)).toContain("… 4 more");
    expect(band.join("\n")).toContain("› agent-5");
    expect(bg).toHaveBeenCalledOnce();
    expect(bg.mock.calls[0]?.[1]).toContain("› agent-5");
    const top = renderOverview(
      panel({ agents: many }),
      overview,
      100,
      HEIGHT,
      theme,
    );
    const first = top.find((line) => line.includes("agent-"));
    expect(first).toContain("agent-14  running");
    // Forty rows hold all fifteen, so nothing is elided.
    expect(top.join("\n")).not.toContain("more");
    expect(draw({}, panel({ agents: [] }))).toContain("(no agents yet)");
  });

  it("lists the recent events oldest first with their details", () => {
    const text = drawEvents();
    expect(text).toContain("Events");
    expect(text).not.toContain("Agents");
    expect(text).toContain("10:00:00  phase  Implementation");
    expect(text).toContain("10:20:30  stage  W1/implement in w1");
    expect(drawEvents(panel({ state: state({ recent: [] }) }))).toContain(
      "(no events yet)",
    );
    expect(drawEvents({ runs: [] }).trimEnd()).toBe("loading…");
  });

  it("keeps the newest events when the screen is shorter than the log", () => {
    const recent = Array.from({ length: 30 }, (_, i) =>
      event(
        "phase",
        { phase: `Phase ${i}` },
        `2026-09-01T10:${String(i).padStart(2, "0")}:00.000Z`,
      ),
    );
    const lines = renderEvents(
      panel({ state: state({ recent }) }),
      overview,
      100,
      12,
      themeWithSpies().theme,
    );
    expect(lines).toHaveLength(12);
    expect(lines[1]).toContain("Phase 20");
    expect(lines[10]).toContain("Phase 29");
    expect(lines.join("\n")).not.toContain("Phase 19");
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
    expect(
      eventDetail(
        event("reclaimed", {
          previous: { token: "t", pid: 4242, host: "h", at: "" },
          pid: 7,
        }),
      ),
    ).toBe("from crashed pid 4242");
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

  it("waits for the tail, says when it is empty, and wraps it to the screen", () => {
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
    const long = "word ".repeat(40).trim();
    const lines = renderTranscript(
      panel(),
      {
        ...overview,
        ...view,
        transcript: { agent: agentId, lines: [long, "", "end"] },
      },
      60,
      HEIGHT,
      themeWithSpies().theme,
    );
    expect(lines).toHaveLength(HEIGHT);
    expect(
      lines.filter((line) => line.includes("word")).length,
    ).toBeGreaterThan(3);
    expect(
      lines[lines.findIndex((line) => line.includes("end"))],
    ).toBeDefined();
    for (const line of lines) expect(visibleWidth(line)).toBe(60);
    // Without a selected agent the screen says so; without a run it loads.
    expect(drawTranscript({})).toContain("(no agent selected)");
    expect(drawTranscript({}, { runs: [] }).trimEnd()).toBe("loading…");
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

  it("lists the runs in the empty state, and says when there are none", () => {
    const text = draw({ focus: "runs", selectedRun: RUN_ID }, runList());
    expect(text).toContain("Orca objectives");
    expect(text).toContain("(no objectives · /obj new <idea> starts one)");
    expect(text).toContain("Legacy runs");
    expect(text).toContain(
      "› Two files  running-recently-observed · Implementation",
    );
    expect(text).toContain("  Other run  complete · Verification");
    expect(draw({}, { runs: [] })).toContain(
      "(no objectives · /obj new <idea> starts one)",
    );
    expect(draw({}, { runs: [] })).not.toContain("Legacy runs");
    // Unfocused and empty, the lone list still draws its border purple.
    const { theme, fg } = themeWithSpies();
    renderOverview({ runs: [] }, overview, 80, HEIGHT, theme);
    expect(fg).toHaveBeenCalledWith("customMessageLabel", "┌");
    expect(fg).not.toHaveBeenCalledWith("borderMuted", "┌");
    const loading = renderOverview(
      undefined,
      overview,
      80,
      5,
      themeWithSpies().theme,
    );
    expect(loading).toHaveLength(5);
    expect(loading[0]?.trimEnd()).toBe("loading…");
    // The run list fills the screen on its own.
    const listed = renderOverview(
      runList(),
      overview,
      80,
      HEIGHT,
      themeWithSpies().theme,
    );
    expect(listed).toHaveLength(HEIGHT);
    expect(listed.at(-1)).toMatch(/^└─+┘$/);
  });

  it("keeps the selected run and its cursor on screen in a long list", () => {
    const runs = Array.from({ length: 15 }, (_, i) => ({
      value: `run-${i}`,
      label: `Run ${i}`,
    }));
    const lines = draw(
      { focus: "runs", selectedRun: "run-14" },
      { runs },
      80,
      10,
    ).split("\n");
    expect(lines).toHaveLength(10);
    expect(lines.join("\n")).toContain("› Run 14");
    // The empty objectives row and the Legacy runs heading come first.
    expect(lines[1]).toContain("… 11 more");
    expect(lines.at(-1)).toMatch(/^└─+┘$/);
  });

  it("keeps the selected last work item and the agents box on screen", () => {
    const items = Array.from({ length: 20 }, (_, i) =>
      item({ id: `W${i + 1}`, title: `Item ${i + 1}` }),
    );
    const lines = draw(
      { focus: "items", selectedItem: "W20" },
      panel({ state: state({ items }) }),
      100,
      24,
    ).split("\n");
    const text = lines.join("\n");
    expect(lines).toHaveLength(24);
    expect(text).toContain("› W20");
    expect(text).toContain("… ");
    // The agents box still shows, with at least one agent in it.
    expect(text).toContain("Agents");
    expect(text).toContain("implement  running");
    expect(lines.at(-1)).toMatch(/^└─+┘$/);
  });

  const agentId = "20260901-100000-implement-abc123";
  const views: PanelView[] = [
    overview,
    { ...overview, focus: "items", selectedItem: "W1" },
    { ...overview, focus: "agents", selectedAgent: agentId },
    {
      ...overview,
      selectedAgent: agentId,
      transcript: { agent: agentId, lines: ["a", "b", "c"] },
    },
  ];
  const renderers = [renderOverview, renderTranscript, renderEvents];

  it.each([0, 4, 30, 120])(
    "fills exactly %d columns on every line of every screen",
    (width) => {
      const { theme } = themeWithSpies(true);
      for (const render of renderers) {
        for (const view of views) {
          for (const line of render(panel(), view, width, HEIGHT, theme)) {
            expect(visibleWidth(line)).toBe(width);
          }
        }
        for (const listed of [runList(), objectivePanel(), objectiveList()])
          for (const line of render(listed, overview, width, HEIGHT, theme)) {
            expect(visibleWidth(line)).toBe(width);
          }
        for (const line of render(undefined, overview, width, HEIGHT, theme)) {
          expect(visibleWidth(line)).toBe(width);
        }
      }
    },
  );

  it.each([0, 1, 3, 13])("fills exactly %d rows on every screen", (height) => {
    const { theme } = themeWithSpies(true);
    const tall = panel({
      agents: Array.from({ length: 30 }, (_, i) =>
        agent({ id: `a-${i}`, name: `agent-${i}` }),
      ),
      state: state({
        recent: Array.from({ length: 30 }, (_, i) =>
          event("phase", { phase: `P${i}` }),
        ),
      }),
    });
    for (const render of renderers) {
      for (const over of [
        panel(),
        tall,
        runList(),
        objectivePanel(),
        objectiveList(),
        undefined,
      ]) {
        for (const view of views) {
          const lines = render(over, view, 100, height, theme);
          expect(lines).toHaveLength(height);
          for (const line of lines) expect(visibleWidth(line)).toBe(100);
        }
      }
    }
  });
});

describe("run status", () => {
  it("draws the status table's symbol and word, the spinner turning with the clock", () => {
    const done = state({ status: "finished", outcome: { status: "complete" } });
    expect(panelStatus(done, overview)).toMatchObject({
      symbol: "✓",
      word: "done",
      color: "success",
    });
    const running = state({ status: "running-recently-observed" });
    expect(panelStatus(running, { ...overview, now: 0 }).symbol).toBe("⠋");
    expect(panelStatus(running, { ...overview, now: 250 }).symbol).toBe("⠙");
  });
});

describe("objective screens", () => {
  it("stacks Objective, Phases, Open decisions, and the executor's Agents", () => {
    const text = draw({}, objectivePanel());
    const order = [
      "┌ Objective",
      "Two files  ·  active",
      "branch feature/two-files  ·  base main (aaaaaaa)",
      "worktree /r/orca-two-files",
      "spend ",
      "deliverable verified",
      "executor run R1 running",
      "runs R1 ⠋ running",
      "┌ Phases",
      "┌ Open decisions",
      "D7  Which format?",
      "┌ Agents · run R1",
      "implement  running  3m12s",
    ].map((part) => text.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Each phase row form, with its dependencies.
    expect(text).toMatch(/P1 +✓ done bbbbbbb +Create a/);
    expect(text).toMatch(
      /P2 +● implement · review r2 · run R1 +Create b +← P1/,
    );
    expect(text).toMatch(/P3 +◌ pending +Create c/);
    expect(text).toMatch(/P4 +✕ blocked on D7 +Create d/);
    expect(text).not.toContain("›");
  });

  it("colors each phase by its state and the state by its own color", () => {
    const { theme, fg } = themeWithSpies();
    renderOverview(objectivePanel(), overview, 100, HEIGHT, theme);
    expect(fg).toHaveBeenCalledWith("success", "✓ done bbbbbbb");
    expect(fg).toHaveBeenCalledWith(
      "customMessageLabel",
      "● implement · review r2 · run R1",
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
          agents: "/a",
        },
        deliverable: "unverified — P2 (bbbbbbbbbbbb) committed anyway",
      }),
    );
    expect(interrupted).toContain("executor loop interrupted");
    expect(interrupted).toContain(
      "deliverable unverified — P2 (bbbbbbbbbbbb) committed anyway",
    );
    // A sidecar that says running is stale once nobody runs the executor.
    expect(interrupted).toContain("stale");
    const fresh = draw(
      {},
      objectivePanel({
        state: "discussing",
        planned: false,
        phases: [],
        open: [],
        runs: [],
        executor: undefined,
      }),
    );
    expect(fresh).toContain("(no plan yet · /obj plan writes one)");
    expect(fresh).not.toContain("deliverable");
    expect(fresh).not.toContain("Open decisions");
    expect(fresh).not.toContain("runs ");
    expect(fresh).toContain("┌ Agents ");
  });

  it("lists the objectives under their state, counts the archived, then the legacy runs", () => {
    const text = draw(
      { focus: "runs", selectedRun: `objective:${OBJECTIVE_KEY}` },
      objectiveList(),
    );
    const lines = text
      .split("\n")
      .map((line) => line.replace(/^│ ?|\s*│$/g, ""));
    const rows = lines.slice(1, 10);
    expect(rows).toEqual([
      "active",
      "› Two files  feature/two-files · 1/4 phases done",
      "discussing",
      "  Retry  feature/retry · no plan",
      "2 archived · /obj archive --undo restores one",
      "",
      "Legacy runs",
      "  Two files run  ✓ done · verify",
      "",
    ]);
    expect(lines[0]).toContain("Orca objectives");
  });
});
