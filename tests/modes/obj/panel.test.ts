import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { LiveAgent } from "../../../src/core/subagents/api.ts";
import {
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
/** Whose standing and whose status the user has on screen then. */
const known = (
  over: Parameters<typeof renderOverview>[0],
  view: PanelView,
  width: number,
  height: number,
) => {
  const { theme } = themeWithSpies();
  const { standing, status } = renderOverview(over, view, width, height, theme);
  return { standing, status };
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
  it("says how the last build ended and what was decided for the user", () => {
    const over = {
      ended: { says: "Finished, 2 checks unverified", level: "warning" },
      decided: { count: "9, and 1 more round of fixes", lines },
    } as const;
    const text = draw({}, objectivePanel(over));
    expect(text).toContain("last build Finished, 2 checks unverified");
    expect(text).toContain("┌ Decided for you · 9, and 1 more round of fixes");
    expect(text).toContain("D10 · P1: Carry on");
    // What does not fit is counted.
    expect(text).not.toContain("D18 · P1: Carry on");
    expect(text).toMatch(/… \d more/);
  });
  it("stacks Objective, Open decisions, Phases, and the executor's Agents", () => {
    const text = draw({}, objectivePanel());
    const order = [
      "┌ Objective",
      "Two files  ·  active  ·  building P2 of 4 code-review round 2",
      "branch feature/two-files  ·  base main (aaaaaaa)",
      "worktree /r/orca-two-files",
      "tokens ",
      "deliverable verified",
      "executor loop running",
      "┌ Open decisions",
      "D7  Which format?",
      "┌ Phases",
      "┌ Agents · loop",
      "implement  running  3m12s",
    ].map((part) => text.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Each phase row form, with its dependencies.
    expect(text).toMatch(/P1 +✓ done bbbbbbb +Create a/);
    expect(text).toMatch(
      /P2 +● implement · code-review round 2 · loop +Create b +← P1/,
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
      "● implement · code-review round 2 · loop",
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
      const lines = text.split("\n");
      expect(lines[0]).toContain("Objectives · 1 needs you");
      expect(
        lines.slice(1, 5).map((line) => /^│ (.*?) *│/.exec(line)?.[1]),
      ).toEqual([
        "  Retry      ! needs you: Which format?    discussing",
        "› Two files  ● building P2 of 4 implement  active      1/4",
        "  Idle       · not running                 ready       0/2",
        "2 archived · /obj archive --undo restores one",
      ]);
      expect(text).toContain("enter go in · d details · x close session");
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
    const keys = known(objectiveList(rows), view, 80, 12).standing;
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
    inOrder(text, [
      "┌ Two files ─",
      "│ ! needs you  ",
      "Both are read today.",
      "2. JSON",
      "● building P2 of 4 code-review round 2  ·  2m12s",
      "│   Create b",
      "implement  3m12s  Read a.ts",
      "● spike S2: Is it fast?",
      "Phases · 1/4",
      "P4  ✕ blocked on D7",
      "Open decisions · 1",
      "D7  Which format?",
      "Last reply · 2h ago",
      "I began.",
      "branch feature/two-files  ·  3 behind  ·  base main (aaaaaaa)",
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
        "Phases · 1/4",
      ],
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
    expect(bare).not.toMatch(/Phases|decisions|Last reply|deliverable/);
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
    expect(text).toContain("executor loop interrupted");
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
    const short = drawn({ read }, [80, 14]).text;
    expect(short).not.toContain("Last reply");
    expect(said([80, 14])).toHaveLength(1);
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

  it("leaves the list its rows first, and knows which of them are on screen", () => {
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
      const { lines, list, view } = drawn({ read }, size, undefined, others);
      const { standing: keys, status: shown } = known(list, view, ...size);
      expect(keys).toHaveLength(
        lines.filter((line) => / active {2}1\/4/.test(line)).length,
      );
      expect(shown).toBe(size[1] >= 20 ? OBJECTIVE_KEY : undefined);
      if (shown) expect(keys).toContain(shown);
    }
  });

  it("counts no standing as known that was clipped away", () => {
    const list = objectiveList();
    const view = { ...overview, selectedObjective: OBJECTIVE_KEY };
    // Too narrow for what they do; then wide enough for the shortest, and the
    // one that the status below says too.
    expect(draw(view, list, 22, 12)).not.toMatch(/needs|building/);
    expect(known(list, view, 22, 12).standing).toEqual([]);
    expect(known(list, view, 34, 40).standing).toEqual([
      "20261106-140000-idle",
      OBJECTIVE_KEY,
    ]);
    expect(known(list, view, 80, 40).standing).toHaveLength(3);
    // In the details a phase may be called what the session does.
    const working = objectivePanel({
      standing: standingOf({ session: { ...up, busy: true } }),
      phases: [
        {
          ...{ id: "P1", title: "Restore working tree", state: "active" },
          ...{ dependencies: [], mark: "●", worktree: "/r" },
        },
      ],
    });
    expect(draw({}, working, 80, 7)).toContain("working");
    expect(known(working, overview, 80, 7).standing).toEqual([]);
    expect(known(working, overview, 80, 40).standing).toEqual([OBJECTIVE_KEY]);
    // A long title has the first row alone, which is all a low screen shows.
    const long = objectivePanel({ title: "long ".repeat(20) });
    expect(known(long, overview, 80, 16).standing).toEqual([]);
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
        /│ 3 behind {2}· {2}base main \(aaaaaaa\) +│$/.test(line),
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
      "loading…",
    ]);
    const read = objectiveStatus({
      work: { build: { phase: "P2", total: 4 } },
      beside: ["spike S2: Is it fast?"],
    });
    const running = [{ agent: agent(), step: "Read a.ts" }];
    const behind = drawn({ read, running, behind: true }, [100, 40], standing);
    expect(behind.text).toContain("│ ! needs you ");
    expect(behind.text).not.toMatch(/● building|Read a\.ts|spike S2/);
    expect(behind.text).toContain("Phases · 1/4");
    const failed = drawn({ failed: "Corrupt plan" }).text;
    inOrder(failed, ["┌ Two files", "● building", "Corrupt plan"]);
    expect(failed).not.toContain("loading");
  });

  it("says that none is selected, and does without a status when there are no objectives", () => {
    const list = objectiveList();
    expect(draw({ focus: "objectives" }, list)).toContain(
      "(no objective selected)",
    );
    expect(known(list, overview, 100, 40).status).toBeUndefined();
    expect(draw({ focus: "objectives" }, objectiveList([]))).not.toContain(
      "Status",
    );
    const other = { ...overview, selectedObjective: RETRY_KEY };
    expect(known(list, other, 100, 40).status).toBe(RETRY_KEY);
  });
});
