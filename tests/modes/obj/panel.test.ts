import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { LiveAgent } from "../../../src/core/subagents/api.ts";
import {
  firstPhase,
  type PanelView,
  renderOverview,
  renderTranscript,
  runningAgents,
} from "../../../src/modes/obj/panel.ts";
import { replyExcerpt, standingOf } from "../../../src/workflows/orca/api.ts";
import { styleThrough } from "../../core/theme/stub.ts";
import {
  agent,
  NOW,
  OBJECTIVE_KEY,
  objectiveList,
  objectivePanel,
  objectiveStatus,
  panel,
  RETRY_KEY,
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
const lines = Array.from({ length: 9 }, (_, n) => `D${n + 10} · P1: Carry on`);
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
  ).lines.join("\n");
};
/** Whose status the user has on screen then. */
const known = (
  over: Parameters<typeof renderOverview>[0],
  view: PanelView,
  width: number,
  height: number,
) => {
  const { theme } = themeWithSpies();
  const { status } = renderOverview(over, view, width, height, theme);
  return { status };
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
  expect(drawTranscript(view)).toContain("┌ Transcript · implement ─");
  expect(drawTranscript(view)).toContain("│ Reading its recording…");
  expect(
    drawTranscript({ ...view, transcript: { agent: "other", lines: ["x"] } }),
  ).toContain("│ Reading its recording…");
  const agentId = "20260901-100000-implement-abc123";
  expect(
    drawTranscript({ ...view, transcript: { agent: agentId, lines: [] } }),
  ).toContain("│ It has said nothing yet.");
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
  expect(drawTranscript({})).toContain("┌ Transcript ─");
  expect(drawTranscript({})).toContain("│ This agent is no longer listed.");
  // A recording that could not be read is not one that says nothing.
  expect(
    drawTranscript({
      ...view,
      transcript: { agent: agentId, lines: [], missing: true },
    }),
  ).toContain("│ Its recording could not be read.");
  // Each state is said in the box, over the row that keeps the way back.
  for (const [over, says] of [
    [panel(), "│ This agent is no longer listed."],
    [{}, "│ Reading the objective…"],
  ] as const) {
    const drawn = drawTranscript({}, over, 60, 6).split("\n");
    expect(drawn[0]).toMatch(/^┌ Transcript ─+┐$/);
    expect(drawn[1]).toContain(says);
    expect(drawn[4]).toMatch(/^└─+┘$/);
    expect(drawn[5]).toMatch(/\? keys · esc back $/);
  }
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
    /^ tab next agent · t thinking · ctrl\+o tools +\? keys · esc back $/,
  );
});
it.each([
  [80, " tab next agent · t thinking · ctrl+o tools", " ? keys · esc back "],
  [60, " tab next agent · t thinking", " ? keys · esc back "],
  [44, " tab next agent", " ? keys · esc back "],
  [30, "", " ? keys · esc back "],
  [12, "", " esc back "],
])(
  "offers the keys of a transcript that fit in %i columns whole, and always the way back",
  (width, keys, end) => {
    const id = agent().id;
    const last = drawTranscript({ selectedAgent: id }, panel(), width)
      .split("\n")
      .at(-1);
    expect(visibleWidth(last ?? "")).toBe(width);
    expect(last?.endsWith(end)).toBe(true);
    expect(last?.slice(0, -end.length).trimEnd()).toBe(keys);
  },
);
describe("objective screens", () => {
  it.each([
    [80, 11],
    [100, 19],
    [80, 16],
    [100, 24],
  ])(
    "keeps the phase under the cursor and the question visible at %ix%i",
    (width, height) => {
      const view = { focus: "items", selectedItem: "P2" } as const;
      const text = draw(view, objectivePanel(), width, height);
      expect(text).toMatch(/│ › P2 /);
      expect(text).toContain("D7  Which format?");
      const rows = text.split("\n");
      expect(rows).toHaveLength(height);
      for (const row of rows) expect(visibleWidth(row)).toBe(width);
      expect(rows.at(-1)).toMatch(/\? keys · esc back $/);
    },
  );
  it("keeps a blocked phase in view above the editor at 80×11", () => {
    const fixture = objectivePanel();
    const phases = fixture.objective?.view.phases.filter(
      (p) => p.state !== "active",
    );
    const text = draw(
      { focus: "items", selectedItem: "P4" },
      objectivePanel({ phases, state: "blocked", executor: undefined }),
      80,
      11,
    );
    expect(text).toMatch(/│ › P4 {2}Create d {2}✕ blocked on D7/);
    expect(text).toContain("D7  Which format?");
  });
  it("says how the last build ended and what was decided for the user", () => {
    const over = {
      ended: { says: "Finished, 2 checks unverified", level: "warning" },
      decided: { count: "9, and 1 more round of fixes", lines },
    } as const;
    const text = draw({}, objectivePanel(over));
    expect(text).toContain("last build Finished, 2 checks unverified");
    expect(text).toContain("│ Decided for you · 9, and 1 more round of fixes");
    expect(text).toContain("D10 · P1: Carry on");
    expect(text).toContain("D18 · P1: Carry on");
    // Where they do not all fit, what the user must decide stays, and the box says how much it leaves out.
    const short = draw({}, objectivePanel(over), 100, 20);
    expect(short).toContain("D7  Which format?");
    expect(short).not.toContain("D18 · P1: Carry on");
    expect(short).toMatch(/│ … \d+ more +│\n└/);
  });
  it("says that the next plan is approved already, and on which words", () => {
    const over = {
      ahead: { words: "go on up to P2", message: "m1", at: 1, limits: ["P2"] },
    };
    // Its box is beside the phases or under them: read by what is in it.
    for (const width of [100, 160]) {
      const box = draw({}, objectivePanel(over), width, 40)
        .split("\n")
        .map((row) => row.split("│").at(-2)?.trim())
        .join(" ");
      expect(box).toContain(
        "Approved in advance, on your word “go on up to P2”: the next plan is built as soon as it is ready, up to P2",
      );
    }
    expect(draw({}, objectivePanel())).not.toContain("Approved in advance");
  });
  it("counts no dropped phase, dims its row and begins on another", () => {
    const [p1, , p3] = objectiveStatus().view.phases;
    const gone = {
      ...p1,
      dropped: true as const,
      mark: "– dropped by D5",
    };
    const done = { ...p3, state: "done" as const, mark: "✓ done ccccccc" };
    const of = objectiveStatus({ phases: [gone, done] });
    const { theme, fg } = themeWithSpies();
    const { lines } = renderOverview(
      { objective: of },
      overview,
      100,
      HEIGHT,
      theme,
    );
    expect(lines.join("\n")).toContain("phases · 1 of 1 done ─");
    expect(fg).toHaveBeenCalledWith("dim", "– dropped by D5");
    expect(firstPhase(of.view)).toBe("P3");
    expect(firstPhase({ ...of.view, phases: [gone] })).toBe("P1");
  });
  it("stacks the phases, the agents and what is said of the objective, each in a box", () => {
    const text = draw({}, objectivePanel());
    const order = [
      "┌ Two files · phases · 1 of 4 done ─",
      "┌ Agents · 1 running ─",
      "implement  ● running  3m12s",
      "┌ Two files ─",
      "│ Open decision · 1",
      "D7  Which format?",
      "│ ● building P2 of 4 code-review round 2",
      "│ build running",
      "│ deliverable verified",
      "│ branch feature/two-files",
      "│ from main (aaaaaaa)",
      "│ worktree /r/orca-two-files",
      "│ tokens ",
    ].map((part) => text.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Each phase row form, with what it comes after.
    expect(text).toMatch(/P1 +Create a +✓ done bbbbbbb/);
    expect(text).toMatch(
      /P2 +Create b +● implement · code-review round 2 · loop +after P1/,
    );
    expect(text).toMatch(/P3 +Create c +◌ pending/);
    expect(text).toMatch(/P4 +Create d +✕ blocked on D7/);
    expect(text).not.toContain("›");
    expect(text.split("\n").at(-1)).toMatch(
      /^ tab agents · i go in · A archive +\? keys · esc back $/,
    );
  });

  it.each([
    [120, 30],
    [160, 24],
  ])(
    "has what is said of the objective beside its lists at %ix%i",
    (width, height) => {
      const view = { focus: "agents", selectedAgent: agent().id } as const;
      const rows = draw(view, objectivePanel(), width, height).split("\n");
      expect(rows).toHaveLength(height);
      for (const row of rows) expect(visibleWidth(row)).toBe(width);
      expect(rows[0]).toMatch(
        /^┌ Two files · phases · 1 of 4 done ─+┐┌ Two files ─+┐$/,
      );
      expect(rows[1]).toMatch(/^│ {3}P1 .*││ Open decision · 1 +│$/);
      expect(rows.some((row) => /^┌ Agents · 1 running ─+┐│/.test(row))).toBe(
        true,
      );
      expect(rows.some((row) => /^│ › implement {2}● running/.test(row))).toBe(
        true,
      );
      expect(rows.at(-2)).toMatch(/^└─+┘└─+┘$/);
      expect(rows.at(-1)).toMatch(
        /^ enter open the transcript · tab phases · i go in · A archive +\? keys · esc back $/,
      );
    },
  );

  it.each([
    [80, 5, "items"],
    [80, 5, "agents"],
    [80, 4, "items"],
    [30, 3, "agents"],
    [8, 2, "items"],
    [3, 1, "items"],
  ] as const)(
    "draws one box, of the list the keys work in, at %ix%i with them in the %s",
    (width, height, focus) => {
      const view = {
        focus,
        selectedItem: "P2",
        selectedAgent: agent().id,
      } as const;
      const { theme } = themeWithSpies();
      const frame = renderOverview(
        objectivePanel(),
        { ...overview, ...view },
        width,
        height,
        theme,
      );
      expect(frame.lines).toHaveLength(height);
      for (const row of frame.lines) expect(visibleWidth(row)).toBe(width);
      const text = frame.lines.join("\n");
      if (width >= 10) expect(frame.lines.at(-1)).toMatch(/esc back $/);
      // A row is acted on only where it was drawn.
      const drawn = focus === "items" ? /› P2/ : /› implement/;
      if (height >= 4 && width >= 30) {
        expect(text).toMatch(drawn);
        expect(text.match(/┌/g)).toHaveLength(1);
        expect(text).toContain("┌ Two files · ");
        expect(focus === "items" ? frame.item : frame.agent).toBeDefined();
      } else {
        expect(text).not.toContain("›");
        expect(frame.item).toBeUndefined();
        expect(frame.agent).toBeUndefined();
      }
    },
  );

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
    expect(text).toMatch(/implement +✓ completed .*3 turns/);
    expect(text.match(/implement +✓ completed/g)).toHaveLength(1);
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
      "● implement · code-review round 2 · loop",
    );
    expect(fg).toHaveBeenCalledWith("dim", "◌ pending");
    expect(fg).toHaveBeenCalledWith("error", "✕ blocked on D7");
    // An agent by how it stands too.
    expect(fg).toHaveBeenCalledWith("accent", "● running");
  });

  it("draws the phase cursor, an interrupted executor, no plan, and no executor", () => {
    expect(
      draw({ focus: "items", selectedItem: "P2" }, objectivePanel()),
    ).toMatch(/│ › P2 +Create b +● implement/);
    const interrupted = draw(
      {},
      objectivePanel({
        executor: {
          kind: "loop",
          label: "loop",
          running: false,
          agents: [agent().id],
        },
        deliverable: "not verified: 1 red check",
        unverified: ["Red checks: Check lint is red in P2"],
      }),
    );
    expect(interrupted).toContain("│ build interrupted");
    expect(interrupted).toMatch(
      /│ deliverable not verified: 1 red check +│\n│ {3}Red checks: Check lint is red in P2/,
    );
    // A recording that says running is stale once nobody runs the executor.
    expect(interrupted).toContain("◌ stale");
    expect(interrupted).toContain("┌ Agents · none running ─");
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
    expect(fresh).toContain("┌ Two files · phases ─");
    expect(fresh).toContain("│ No plan yet · /obj start plans it");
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
    expect(behind).toContain("│ 3 behind ");
    expect(behind).toContain("│ from main (aaaaaaa) ");
    expect(behind).toContain(
      "plans the same files as Sort (sort-list): a.ts, b.ts, c.ts, d.ts and 1 more",
    );
    expect(fresh).not.toContain("Open decision");
    expect(fresh).not.toContain("│ build ");
    expect(fresh).toContain("┌ Agents · 1 running ─");
    const nobody = objectivePanel({ executor: undefined });
    if (nobody.objective) nobody.objective.agents = [];
    expect(draw({}, nobody)).toContain("│ No agents yet.");
  });

  it("shows an agent as running only for the Pi that has the objective now", () => {
    const research = agent({ id: "r", name: "research" });
    const shown = (over: Parameters<typeof objectivePanel>[0]) => {
      const panel = objectivePanel(over);
      panel.objective?.agents.push(research);
      return draw({}, panel);
    };
    const live = /research +● running/;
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
      const lines = text.split("\n");
      expect(lines[0]).toMatch(/^┌ Objectives · 3 · 1 needs you ─/);
      const inBox = lines.map((line) => /^│ (.*?) *│/.exec(line)?.[1]);
      expect(inBox.slice(1, 4)).toEqual([
        "  Retry      ! needs you: Which format?    discussing",
        "› Two files  ● building P2 of 4 implement  active      1/4",
        "  Idle       · not running                 ready       0/2",
      ]);
      // What is true of the whole list is the last row of its box.
      const end = lines.findIndex((line) => line.startsWith("└"));
      expect(inBox[end - 1]).toBe(
        "2 archived · /obj archive --undo restores one",
      );
      expect(lines.at(-1)).toMatch(
        width === 80
          ? /^ enter go in · v details · X close session · A archive +\? keys · esc close $/
          : /^ enter go in · v details · X close session · A archive · c config +\? keys · esc close $/,
      );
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
      [draw({}, details, 80, 40), "│ ○ "],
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
  });
});

describe("what a small or a full screen still says", () => {
  it("names the objective in the one box that is left, whichever list it is", () => {
    for (const focus of ["items", "agents"] as const) {
      const view = { focus, selectedItem: "P2", selectedAgent: agent().id };
      const top = draw(view, objectivePanel(), 80, 5).split("\n")[0];
      expect(top).toMatch(
        focus === "items"
          ? /^┌ Two files · phases · 1 of 4 done ─/
          : /^┌ Two files · agents · 1 running ─/,
      );
    }
    // With both lists up, the first names it.
    expect(draw({}, objectivePanel(), 80, 24)).toContain(
      "┌ Agents · 1 running ─",
    );
  });

  it("keeps how every phase stands when one title is long", () => {
    const fixture = objectivePanel();
    const phases = fixture.objective?.view.phases.map((phase, index) =>
      index === 2
        ? { ...phase, title: `Create c ${"and a good deal more ".repeat(6)}` }
        : phase,
    );
    for (const [width, height] of [
      [120, 30],
      [80, 24],
    ] as const) {
      const text = draw({}, objectivePanel({ phases }), width, height);
      expect(text).toMatch(/P1 +Create a +✓ done bbbbbbb/);
      expect(text).toMatch(
        /P2 +Create b +● implement · code-review round 2 · loop +after P1/,
      );
      expect(text).toMatch(/P3 +Create c[^│]*… +◌ pending/);
      expect(text).toMatch(/P4 +Create d +✕ blocked on D7/);
      for (const row of text.split("\n")) expect(visibleWidth(row)).toBe(width);
    }
  });

  it("counts the open decisions it has no row for, and cuts none inside a word", () => {
    const open = Array.from({ length: 6 }, (_, index) => ({
      id: `D${index + 1}`,
      question: "Should we keep the existing configuration format everywhere?",
    }));
    const fixture = objectivePanel();
    const [phase] = fixture.objective?.view.phases ?? [];
    if (!phase) throw new Error("no phase");
    const phases = Array.from({ length: 10 }, (_, index) => ({
      ...phase,
      id: `P${index + 1}`,
    }));
    const many = objectivePanel({ open, phases });
    if (many.objective)
      many.objective.agents = Array.from({ length: 10 }, (_, index) =>
        agent({ id: `a${index}`, name: `agent-${index}` }),
      );
    const narrow = draw({}, many, 80, 24);
    expect(narrow).toContain("│ Open decisions · 6");
    expect(narrow).toContain("D4  Should we keep");
    expect(narrow).not.toContain("D6  Should");
    // What is left out is counted, the decisions it has no row for included.
    expect(narrow).toMatch(/│ … \d+ more +│\n└/);
    // Beside the lists a decision is cut after a whole word.
    const wide = draw({}, many, 120, 30);
    expect(wide).toMatch(/D1 {2}Should we keep the existing… +│/);
    expect(wide).not.toMatch(/configu…|configurat…|exist…/);
    // And so is what is said of the selected one beside the list.
    const status = draw(
      {
        focus: "objectives",
        selectedObjective: OBJECTIVE_KEY,
        status: { read: objectiveStatus({ open }) },
      },
      objectiveList(),
      120,
      30,
    );
    expect(status).toMatch(
      /D1 {2}Should we keep the existing configuration… +│/,
    );
  });

  it("says why the objectives could not be read, and what a key came to, in the box", () => {
    const failed = renderOverview(
      undefined,
      { ...overview, failed: "fatal: not\x1b[2J a repository\n" },
      80,
      8,
      themeWithSpies().theme,
    )
      .lines.join("\n")
      .split("\n")
      .map((row) => row.replace(/[│─]/g, "").trim())
      .filter(Boolean);
    expect(failed).toEqual([
      "┌ Objectives ┐",
      "The objectives could not be read: fatal: not a repository",
      "r reads them again",
      "└┘",
      "? keys · esc close",
    ]);
    const noted = draw(
      {
        focus: "objectives",
        selectedObjective: OBJECTIVE_KEY,
        note: "Its details could not be read: Corrupt plan",
      },
      objectiveList(),
      80,
      10,
    ).split("\n");
    const end = noted.findIndex((row) => row.startsWith("└"));
    expect(noted[end - 2]).toMatch(
      /^│ Its details could not be read: Corrupt plan +│$/,
    );
    expect(noted[end - 1]).toMatch(/^│ 2 archived/);
    // In the details it is the last row of the box the keys are in, with one phase or one agent too.
    const fixture = objectivePanel();
    const phases = fixture.objective?.view.phases.slice(0, 1);
    for (const focus of ["items", "agents"] as const) {
      const details = draw(
        {
          focus,
          selectedItem: "P1",
          selectedAgent: agent().id,
          note: "Its details could not be read: boom",
        },
        objectivePanel({ phases }),
        80,
        24,
      ).split("\n");
      const tops = details.flatMap((row, at) =>
        row.startsWith("┌") ? [at] : [],
      );
      const top = tops[focus === "items" ? 0 : 1] ?? 0;
      const foot = details.findIndex(
        (row, at) => at > top && row.startsWith("└"),
      );
      expect(details[foot - 1]).toMatch(
        /^│ Its details could not be read: boom +│$/,
      );
      expect(details.slice(top, foot).join("\n")).toContain("│ › ");
    }
    // Where the other list has the spare rows, one of them is the answer's.
    const tight = draw(
      {
        focus: "agents",
        selectedAgent: agent().id,
        note: "Its details could not be read: boom",
      },
      objectivePanel({ open: [] }),
      80,
      12,
    );
    expect(tight).toMatch(
      /┌ Agents[^└]*│ › [^└]*│ Its details could not be read: boom +│\n└/,
    );
    expect(tight.split("\n")).toHaveLength(12);
    // A list of one, with nothing else to say, still has a row for it.
    const one = objectiveList();
    if (one.objectives) {
      one.objectives.objectives = one.objectives.objectives.slice(1, 2);
      one.objectives.archived = 0;
    }
    const alone = draw(
      {
        focus: "objectives",
        selectedObjective: OBJECTIVE_KEY,
        note: "Its details could not be read: Corrupt plan",
        status: { read: objectiveStatus() },
      },
      one,
      80,
      24,
    ).split("\n");
    expect(alone[1]).toMatch(/^│ › Two files/);
    const foot = alone.findIndex((row) => row.startsWith("└"));
    expect(alone[foot - 1]).toMatch(
      /^│ Its details could not be read: Corrupt plan +│$/,
    );
    // And at the least height that has the status under it.
    const short = draw(
      {
        focus: "objectives",
        selectedObjective: OBJECTIVE_KEY,
        note: "Its details could not be read: Corrupt plan",
        status: { read: objectiveStatus() },
      },
      one,
      80,
      16,
    );
    expect(short).toMatch(
      /│ › Two files[^└]*│ Its details could not be read: Corrupt plan +│\n└/,
    );
  });

  it("offers no key while another screen is read, and esc as what it does then", () => {
    const list = {
      focus: "objectives",
      selectedObjective: OBJECTIVE_KEY,
    } as const;
    expect(
      draw({ ...list, opening: true }, objectiveList())
        .split("\n")
        .at(-1),
    ).toMatch(/^ +\? keys · esc close $/);
    expect(
      draw(
        { focus: "items", selectedItem: "P2", opening: true },
        objectivePanel(),
      )
        .split("\n")
        .at(-1),
    ).toMatch(/^ +\? keys · esc close $/);
  });
});

describe("at every size", () => {
  it("draws exactly the screen, keeps the way back, and says a cursor is drawn only where its row is", () => {
    const { theme } = themeWithSpies(true);
    const id = agent().id;
    const long = objectiveList(
      Array.from({ length: 40 }, (_, i) =>
        row({ key: `k${i}`, title: `Objective ${i} ${"long ".repeat(30)}` }),
      ),
    );
    const cases: [Parameters<typeof renderOverview>[0], PanelView][] = [
      [{}, overview],
      [objectiveList([]), overview],
      [
        objectiveList(),
        { ...overview, focus: "objectives", selectedObjective: OBJECTIVE_KEY },
      ],
      [
        objectiveList(),
        {
          ...overview,
          focus: "objectives",
          selectedObjective: OBJECTIVE_KEY,
          status: { read: objectiveStatus() },
        },
      ],
      [long, { ...overview, focus: "objectives", selectedObjective: "k33" }],
      [objectivePanel(), { ...overview, focus: "items", selectedItem: "P3" }],
      [objectivePanel(), { ...overview, focus: "agents", selectedAgent: id }],
      [objectivePanel(), overview],
    ];
    for (const height of [0, 1, 2, 3, 4, 5, 8, 13, 24, 30, 50])
      for (const width of [0, 1, 3, 5, 12, 40, 80, 119, 120, 200])
        for (const [over, view] of cases) {
          const drawn = renderOverview(over, view, width, height, theme);
          const transcript = renderTranscript(
            over,
            { ...view, selectedAgent: id },
            width,
            height,
            theme,
          );
          for (const lines of [drawn.lines, transcript]) {
            expect(lines).toHaveLength(height);
            for (const line of lines) expect(visibleWidth(line)).toBe(width);
            if (height > 0 && width >= 3) expect(lines.at(-1)).toContain("esc");
          }
          const text = drawn.lines.join("\n");
          const acted = [drawn.objective, drawn.item, drawn.agent].filter(
            (shown) => shown !== undefined,
          );
          // In its details the objective is the one its boxes are titled with.
          const cursor = over?.objective
            ? (drawn.item ?? drawn.agent)
            : drawn.objective;
          if (cursor !== undefined) expect(text).toContain("›");
          else if (acted.length) expect(text).toContain("┌");
          // A list of nothing but its borders has no row to act on.
          if (height <= 3 || width < 6) expect(acted).toEqual([]);
        }
  });

  it("names in the hint row only keys for the row that is selected, the same ones as its keys", () => {
    const hint = (
      over: Parameters<typeof renderOverview>[0],
      view: PanelView,
    ) =>
      renderOverview(over, view, 160, 30, themeWithSpies().theme)
        .lines.at(-1)
        ?.trim();
    const list = { ...overview, focus: "objectives" } as const;
    expect(
      hint(objectiveList(), { ...list, selectedObjective: RETRY_KEY }),
    ).toMatch(
      /^enter go in · v details · X close session · A archive · c config +\? keys · esc close$/,
    );
    const idle = objectiveList().objectives?.objectives[2];
    expect(
      hint(objectiveList(), { ...list, selectedObjective: idle?.key }),
    ).toMatch(/^enter go in · v details · A archive · c config +\? keys/);
    expect(hint(objectiveList(), list)).toMatch(/^c config +\? keys/);
    expect(hint(undefined, overview)).toBe("? keys · esc close");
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

describe("the status of the selected objective", () => {
  const up = { state: { name: "ready" }, over: false, up: true } as const;
  const question =
    "Which format?\n\nBoth are read today.\n\n1. CSV, which 日本語 breaks\n2. JSON";
  /** The list with the cursor on Two files, whose row says what was read of it. */
  const drawn = (
    status: PanelView["status"],
    [width, height]: [number, number] = [100, 40],
    standing = status?.read?.view.standing ?? row().standing,
    others: ReturnType<typeof row>[] = [],
  ) => {
    const list = objectiveList([row({ standing }), ...others]);
    const view: PanelView = {
      now: NOW,
      focus: "objectives",
      selectedObjective: OBJECTIVE_KEY,
      ...(status ? { status } : {}),
    };
    const text = draw(view, list, width, height);
    const lines = text.split("\n");
    expect(lines).toHaveLength(height);
    for (const line of lines) expect(visibleWidth(line)).toBe(width);
    return { text, lines, view, list };
  };
  /** Where each of `parts` is in `text`, which has them in that order. */
  const inOrder = (text: string, parts: string[]) => {
    const at = parts.map((part) => text.lastIndexOf(part));
    expect(parts.filter((_, index) => (at[index] ?? -1) < 0)).toEqual([]);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  };

  it("says what it does now, then its phases, decisions, last reply and branch", () => {
    const build = { phase: "P2", total: 4, stage: "code-review", round: 2 };
    const read = objectiveStatus({
      standing: standingOf({
        session: { ...up, busy: true },
        question: "Which format?",
        build,
      }),
      says: question,
      work: { build, since: "2026-09-01T10:01:00.000Z" },
      beside: ["spike S2: Is it fast?"],
      lastReply: { at: "2026-09-01T08:00:00.000Z", text: "I began.\n\nMore." },
      behind: 3,
    });
    const running = [{ agent: agent(), step: "Read a.ts" }];
    const { text } = drawn({ read, running });
    // What waits for the user is first, then what it does, and last where it lives.
    inOrder(text, [
      "┌ Two files ─",
      "│ Open decision · 1",
      "D7  Which format?",
      "│ ! needs you  ",
      "Both are read today.",
      "2. JSON",
      "● building P2 of 4 code-review round 2  ·  2m12s",
      "│   Create b",
      "implement  3m12s  Read a.ts",
      "● spike S2: Is it fast?",
      "Phases · 1 of 4 done",
      "P4  Create d  ✕ blocked on D7",
      "Last reply · 2h ago",
      "I began.",
      "branch feature/two-files  ·  3 behind  ·  from main (aaaaaaa)",
      "tokens ",
      "deliverable verified",
    ]);
    // One that ended comes with how, and what it decided before the phases.
    inOrder(
      drawn({
        read: objectiveStatus({
          ended: { says: "Finished", level: "success" },
          decided: { count: "9", lines },
        }),
      }).text,
      [
        "last build Finished",
        "Decided for you · 9",
        "D10 · P1: Carry on",
        "Phases · 1 of 4 done",
      ],
    );
    // What the user approved before it is there: nothing else asks about it.
    const ahead = {
      words: "go on up to P2",
      message: "m1",
      at: 1,
      limits: ["P2"],
    };
    expect(
      drawn({ read: objectiveStatus({ ahead }) }).text.replace(/[│\s]+/g, " "),
    ).toContain(
      "Approved in advance, on your word “go on up to P2”: the next plan is built as soon as it is ready, up to P2",
    );
    // One with nothing but its branch has no other heading.
    const bare = drawn({
      read: objectiveStatus({
        standing: standingOf({}),
        planned: false,
        phases: [],
        open: [],
        executor: undefined,
      }),
    }).text;
    expect(bare).toContain("· not running");
    expect(bare).not.toMatch(/Phases|decision|Last reply|deliverable/);
  });

  it("tells a planning pass, why a session ended and an interrupted build", () => {
    const planning = objectiveStatus({
      standing: standingOf({ planning: true }),
      work: { since: "2026-09-01T10:03:00.000Z" },
    });
    expect(drawn({ read: planning }).text).toContain("● planning  ·  12s");
    const reason = `Pi ended with 1: ${"no such model ".repeat(12)}`.trim();
    const executor = objectiveStatus().view.executor;
    const ended = objectiveStatus({
      standing: standingOf({
        session: {
          ...up,
          up: false,
          busy: false,
          state: { name: "exited", reason },
        },
      }),
      says: reason,
      executor: executor && { ...executor, running: false },
    });
    const { text } = drawn({ read: ended });
    expect(text).toContain("│ ✕ ended ");
    // All of it, over as many rows as that takes.
    expect(text.split("Two files ─")[1]?.match(/model/g)).toHaveLength(12);
    expect(text).toContain("│ ✕ ended ");
  });

  it("shows a finished reply once: whole, or its last line where it has no room", () => {
    const text = `${"It is done.\n".repeat(12)}Shall I land it?`;
    const read = objectiveStatus({
      standing: standingOf({
        session: { ...up, busy: false },
        reply: { says: "Shall I land it?", read: false },
      }),
      says: "Shall I land it?",
      lastReply: { at: "2026-09-01T10:03:00.000Z", text },
    });
    const said = (size: [number, number]) =>
      drawn({ read }, size)
        .text.split("Two files ─")[1]
        ?.match(/Shall I land it\?/g);
    const tall = drawn({ read }).text;
    expect(said([100, 40])).toHaveLength(1);
    expect(tall).toContain("Last reply · just now");
    expect(tall.match(/It is done/g)).toHaveLength(12);
    const short = drawn({ read }, [80, 16]).text;
    expect(short).not.toContain("Last reply");
    expect(said([80, 16])).toHaveLength(1);
    // Between the two it is cut from its start, for its end is where it asks.
    const cut = drawn({ read }, [80, 24]).text;
    expect(cut).toMatch(
      /Last reply · just now[\s\S]*… \d+ more[\s\S]*Shall I land it/,
    );
  });

  it("knows the line the row shows in a reply that marks it with Markdown", () => {
    const text = "Both work.\n\n**2. Shall I _land_ it?** It is small.";
    const says = replyExcerpt({
      stopReason: "stop",
      content: [{ type: "text", text }],
    });
    expect(says).toBe("Shall I land it?");
    const read = objectiveStatus({
      standing: standingOf({
        session: { ...up, busy: false },
        reply: { says: says as string, read: false },
      }),
      says,
      lastReply: { at: "2026-09-01T10:03:00.000Z", text },
    });
    // The reply has all of it: it is not said a second time above.
    const tall = drawn({ read }, [100, 40]).text.split("Two files ─")[1];
    expect(tall).toContain("**2. Shall I _land_ it?** It is small.");
    expect(tall).not.toContain("Shall I land it?");
  });

  it("is beside the list from 120 columns, below it when narrower, and gone when short", () => {
    const read = objectiveStatus();
    const wide = drawn({ read }, [120, 30]).lines;
    expect(wide[0]).toMatch(/^┌ Objectives .*┐┌ Two files ─+┐$/);
    const narrow = drawn({ read }, [119, 30]).lines;
    expect(narrow[0]).toMatch(/^┌ Objectives [^┐]*┐$/);
    expect(narrow.some((line) => /^┌ Two files ─+┐$/.test(line))).toBe(true);
    for (const size of [
      [100, 12],
      [160, 9],
    ] as [number, number][]) {
      const { text, list, view } = drawn({ read }, size);
      expect(text).not.toContain("┌ Two files");
      expect(known(list, view, ...size).status).toBeUndefined();
    }
  });

  it("leaves the list its rows first, and knows whose status is on screen", () => {
    const others = Array.from({ length: 30 }, (_, i) =>
      row({ key: `k${i}`, title: `Objective ${i}` }),
    );
    const read = objectiveStatus();
    for (const size of [
      [80, 24],
      [100, 40],
      [160, 20],
      [80, 5],
      [80, 3],
      [80, 2],
    ] as [number, number][]) {
      const { list, view } = drawn({ read }, size, undefined, others);
      const { status: shown } = known(list, view, ...size);
      expect(shown).toBe(size[1] >= 20 ? OBJECTIVE_KEY : undefined);
    }
  });

  it("leaves the question out only where the reply that is drawn has all of it", () => {
    const asks = `Shall I land it ${"with every one of its phases ".repeat(3)}now?`;
    const read = objectiveStatus({
      standing: standingOf({
        session: { ...up, busy: false },
        reply: { says: asks, read: false },
      }),
      says: asks,
      lastReply: { at: "2026-09-01T10:03:00.000Z", text: `Done.\n\n${asks}` },
    });
    for (const height of [12, 14, 16, 20, 40]) {
      const { lines } = drawn({ read }, [120, height]);
      const status = lines.map((line) => line.slice(67, -1).trim()).join(" ");
      expect(status).toContain(asks);
      if (height === 40) expect(status.split(asks)).toHaveLength(2);
    }
  });

  it("leaves the time out where it would cut off what the objective does", () => {
    const build = { phase: "P2", index: 2, total: 4, stage: "code-review" };
    const read = objectiveStatus({
      standing: standingOf({ build }),
      work: { build, since: new Date(NOW - 60_000).toISOString() },
    });
    const { word } = read.view.standing;
    const at = (width: number) => drawn({ read }, [width, 40]).lines.join("\n");
    expect(at(80)).toContain(`● ${word}  ·  1m`);
    const tight = at(visibleWidth(`● ${word}`) + 4);
    expect(tight).toContain(`● ${word} │`);
  });

  it("has how far the branch is behind before its base, on a row of their own where it is narrow", () => {
    const read = objectiveStatus({ behind: 3 });
    const { lines } = drawn({ read }, [120, 40]);
    expect(
      lines.some((line) =>
        /│ 3 behind {2}· {2}from main \(aaaaaaa\) +│$/.test(line),
      ),
    ).toBe(true);
  });

  it("keeps a title of several lines on one", () => {
    const [phase] = objectiveStatus().view.phases;
    if (!phase) throw new Error("no phase");
    const phases = [{ ...phase, title: "Handle input\nvalidation" }];
    const { lines } = drawn({ read: objectiveStatus({ phases }) }, [120, 22]);
    for (const text of [lines.join("\n"), draw({}, objectivePanel({ phases }))])
      expect(text).toContain("Handle input validation");
  });

  it("has what its row says before it is read, when that is newer, and when it does not read", () => {
    const standing = standingOf({
      session: { ...up, busy: true },
      question: "Which format?",
    });
    const before = drawn(undefined, [100, 40], standing).text;
    inOrder(before, [
      "┌ Two files",
      "│ ! needs you ",
      "Which format?",
      "│ Reading…",
    ]);
    const read = objectiveStatus({
      work: { build: { phase: "P2", total: 4 } },
      beside: ["spike S2: Is it fast?"],
    });
    const running = [{ agent: agent(), step: "Read a.ts" }];
    const behind = drawn({ read, running, behind: true }, [100, 40], standing);
    expect(behind.text).toContain("│ ! needs you ");
    expect(behind.text).not.toMatch(/● building|Read a\.ts|spike S2/);
    expect(behind.text).toContain("Phases · 1 of 4 done");
    const failed = drawn({ failed: "Corrupt plan" }).text;
    inOrder(failed, ["┌ Two files", "● building", "Corrupt plan"]);
    expect(failed).not.toContain("Reading");
  });

  it("says that none is selected, and does without a status when there are no objectives", () => {
    const list = objectiveList();
    const none = draw({ focus: "objectives" }, list);
    expect(none).toContain("┌ Nothing is selected ─");
    // And no key is offered that needs one.
    expect(none.split("\n").at(-1)).toMatch(
      /^ c config +\? keys · esc close $/,
    );
    expect(known(list, overview, 100, 40).status).toBeUndefined();
    const empty = draw({ focus: "objectives" }, objectiveList([]));
    expect(empty.match(/┌/g)).toHaveLength(1);
    expect(empty).toContain("│ No objectives yet · /obj new <idea> starts one");
    const other = { ...overview, selectedObjective: RETRY_KEY };
    expect(known(list, other, 100, 40).status).toBe(RETRY_KEY);
  });
});
