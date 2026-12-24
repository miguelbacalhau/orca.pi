import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { LiveAgent } from "../../../src/core/subagents/api.ts";
import {
  type PanelView,
  renderOverview,
  renderTranscript,
  runningAgents,
  visibleRows,
} from "../../../src/modes/obj/panel.ts";
import { standingOf } from "../../../src/workflows/orca/status.ts";
import { styleThrough } from "../../core/theme/stub.ts";
import {
  agent,
  NOW,
  OBJECTIVE_KEY,
  objectiveList,
  objectivePanel,
  panel,
  row,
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
  expect(lines[1]).toContain("line 43");
  expect(lines[7]).toContain("line 49");
  expect(lines[8]).toMatch(/^└─+┘$/);
  expect(lines[9]).toMatch(
    /^ j\/k ctrl\+u\/d pgup\/dn g\/G scroll .* esc back *$/,
  );
});
it.each([
  [
    80,
    " j/k ctrl+u/d pgup/dn g/G scroll · tab next · ctrl+o tools · t think · esc back",
  ],
  [60, " j/k ctrl+u/d pgup/dn g/G scroll · tab next · ctrl+o tools"],
])(
  "names the keys of a transcript that fit in %i columns, whole",
  (width, keys) => {
    const last = drawTranscript({}, panel(), width).split("\n").at(-1);
    expect(last?.trimEnd()).toBe(keys);
  },
);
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
      "Two files  ·  active  ·  building P2/4 code-review r2",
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
    expect(text).toMatch(
      /P2 +● implement · code-review r2 · loop +Create b +← P1/,
    );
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
      "● implement · code-review r2 · loop",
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
          agents: [agent().id],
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
    expect(fresh).toContain("(no plan yet · /obj start plans it)");
    expect(fresh).not.toContain("deliverable");
    expect(fresh).not.toContain("spikes ");
    expect(
      draw({}, objectivePanel({ spikes: ["S1 yes", "S2 running"] })),
    ).toContain("spikes S1 yes, S2 running");
    const behind = draw(
      {},
      objectivePanel({
        behind: 3,
        overlaps: [
          {
            key: "k",
            slug: "sort-list",
            title: "Sort",
            files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
          },
        ],
      }),
    );
    expect(behind).toContain("base main (aaaaaaa) · 3 behind");
    expect(behind).toContain(
      "plans the same files as Sort (sort-list): a.ts, b.ts, c.ts, d.ts and 1 more",
    );
    expect(fresh).not.toContain("Open decisions");
    expect(fresh).not.toContain("runs ");
    expect(fresh).toContain("┌ Agents ");
  });

  it("shows an agent as running only for the Pi that has the objective now", () => {
    const research = agent({ id: "r", name: "research" });
    const shown = (over: Parameters<typeof objectivePanel>[0]) => {
      const panel = objectivePanel(over);
      panel.objective?.agents.push(research);
      return draw({}, panel);
    };
    const live = /research +running/;
    expect(shown({ executor: undefined })).toMatch(live);
    expect(shown({ ownedSince: "2026-09-01T10:01:00.000Z" })).not.toMatch(live);
    expect(shown({ ownedSince: undefined })).not.toMatch(live);
  });

  it.each([80, 200])(
    "lists each objective with what it does at %i columns",
    (width) => {
      const text = draw(
        { focus: "objectives", selectedObjective: OBJECTIVE_KEY },
        objectiveList(),
        width,
      );
      const lines = text
        .split("\n")
        .map((line) => line.replace(/^│ ?|\s*│$/g, ""));
      expect(lines[0]).toContain("Objectives · 1 needs you");
      expect(lines.slice(1, 6).map((line) => line.trimEnd())).toEqual([
        "  Retry      ! needs you: Which format?  discussing",
        "› Two files  ● building P2/4 implement   active      1/4",
        "  Idle       · not running               ready       0/2",
        "2 archived · /obj archive --undo restores one",
        "",
      ]);
      expect(text).toContain("enter go in · d details · x stop");
    },
  );

  it("shows the last line of a reply, cut to the width, in the row and in the details", () => {
    const session = { state: { name: "ready" }, over: false } as const;
    const standing = standingOf({
      session: { ...session, up: true, busy: false },
      reply: { says: `Which ${"long ".repeat(50)}`, read: true },
    });
    const details = objectivePanel({ standing });
    for (const [text, said] of [
      [draw(overview, objectiveList([row({ standing })]), 80, 12), "○ "],
      [draw({}, details, 80, 40), "session "],
    ]) {
      expect(text).toContain(`${said}your turn: Which long`);
      for (const line of text.split("\n"))
        expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    }
  });

  it("cuts what is long, never the state, and scrolls to the cursor", () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      row({
        key: `k${i}`,
        title: `Objective ${i} ${"long ".repeat(20)}`,
        standing: standingOf({ owner: `pid 1, in /${"deep/".repeat(20)}` }),
      }),
    );
    const view = {
      ...overview,
      focus: "objectives",
      selectedObjective: "k20",
    } as const;
    const text = draw(view, objectiveList(rows), 80, 12);
    for (const line of text.split("\n"))
      expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    expect(text).toMatch(
      /› Objective 20 .*… +◇ in another Pi.*… +active +1\/4/,
    );
    // Just what is on screen is known to the user.
    const keys = visibleRows(objectiveList(rows), view, 80, 12);
    expect(keys).toContain("k20");
    expect(
      keys.map((key) => text.includes(`Objective ${key.slice(1)} `)),
    ).toEqual(keys.map(() => true));
    expect(text.match(/Objective \d+/g)).toHaveLength(keys.length);
  });
});

describe("the agents that run", () => {
  it("say what they do now where they are live, and else what they last recorded", () => {
    const at = "2026-09-01T10:01:00.000Z";
    const activity = { text: "Read a.ts", at };
    const { objective } = panel({
      agents: [
        agent({ id: "here", activity }),
        agent({ id: "elsewhere", activity }),
        agent({ id: "silent" }),
        // Its Pi is gone, and one that ended.
        agent({ id: "dead", startedAt: "2026-09-01T08:00:00.000Z", activity }),
        agent({ id: "over", status: "completed" }),
      ],
    });
    if (!objective) throw new Error("no objective");
    const live = {
      ...{ id: "here", status: "running", cwd: "/r" },
      transcript: {
        entries: [
          {
            kind: "assistant",
            streaming: true,
            message: { content: [{ type: "text", text: "So" }] },
          },
        ],
      },
    } as unknown as LiveAgent;
    const running = runningAgents(objective, (id) =>
      id === "here" ? live : undefined,
    );
    expect(running.map(({ agent: { id }, step }) => [id, step])).toEqual([
      ["here", "writing a reply"],
      ["elsewhere", "Read a.ts"],
      ["silent", undefined],
    ]);
  });
});
