import { describe, expect, it } from "vitest";
import {
  commandIdentity,
  commandLine,
  phaseMark,
  renderDecisions,
  renderDigest,
  renderObjective,
  renderPhases,
  renderReport,
  renderSpec,
  renderSpike,
} from "../../../src/workflows/orca/documents.ts";
import { emptyReport } from "../../../src/workflows/orca/objective.ts";
import {
  decision,
  draft,
  installed,
  objective,
  phase,
  SHA,
} from "./objective-fixture.ts";

describe("what a command is", () => {
  const of = (command: string, ...args: string[]) =>
    commandIdentity({ id: "x", command, args, timeout: 1 });

  it("is the same for a shell that is given one command of plain words", () => {
    expect(of("bash", "-c", " make  art-test\t")).toBe(of("make", "art-test"));
    expect(of("sh", "-c", "bun run test -- a/b.ts")).toBe(
      of("bun", "run", "test", "--", "a/b.ts"),
    );
  });

  it.each([
    "make 'art-test'",
    "make $T",
    "make art-*",
    "make a; make b",
    "make a\nmake b",
    "make a &",
    "make ~/a",
    "make {a,b}",
    "A=1 make",
    "test -f",
    "time make",
    "make a #b",
  ])("is only itself for a line that a shell reads otherwise: %s", (line) => {
    expect(of("bash", "-c", line)).not.toBe(of(...split(line)));
    expect(of("bash", "-c", line)).not.toBe(of("sh", "-c", line));
    expect(of("bash", "-c", line)).toBe(of("bash", "-c", line));
  });

  it("tells arguments apart that only look alike", () => {
    expect(of("make", "a b")).not.toBe(of("make", "a", "b"));
    expect(of("bash", "-c", "make a", "b")).not.toBe(of("make", "a"));
    expect(of("bash", "-lc", "make a")).not.toBe(of("make", "a"));
  });
});
const split = (line: string) => line.split(/\s+/) as [string, ...string[]];

describe("objective documents", () => {
  it("renders the objective as its identity and the idea, kept as given", () => {
    const markdown = renderObjective(objective());
    expect(markdown).toContain("# Two files");
    expect(markdown).toContain(
      "Objective `20261106-120000-two-files` · branch `feature/two-files`",
    );
    expect(markdown).toContain("Base: `main` (aaaaaaa)");
    expect(markdown).toContain("## Idea\n\nTwo files, please\n");
    // The spec is its own document.
    expect(markdown).not.toContain("## Outcome");
    expect(markdown).not.toContain("R1");
    expect(markdown).not.toContain("## Design");
    expect(
      renderObjective(
        objective({
          archive: {
            outcome: "set-aside",
            at: "2026-11-07",
            ref: "refs/orca/archive/two-files",
          },
        }),
      ),
    ).toContain(
      "Archived: set aside, 2026-11-07; tip kept at `refs/orca/archive/two-files`",
    );
  });
  it("renders the spec with its ids, and what is not written yet", () => {
    const markdown = renderSpec(objective());
    expect(markdown).toContain("# Spec: Two files");
    expect(markdown).toContain("## Outcome\n\nDeliver two independent files");
    expect(markdown).toContain(
      "## Requirements\n\n- R1: Deliver a.txt\n- R2: Deliver b.txt",
    );
    expect(markdown).toContain("## Non-goals\n\n- No UI");
    expect(markdown).toContain("- C1: Write nothing outside a.txt and b.txt");
    expect(markdown).toContain(
      "## Design\n\n### G1: Own name\n\nWrite each file's own name into it",
    );
    expect(markdown).not.toContain("Direction");
    expect(markdown).not.toContain("Two files, please");
    const fresh = renderSpec(
      objective({ outcome: "", requirements: [], constraints: [], design: [] }),
    );
    expect(fresh).toContain("## Outcome\n\nNot written yet.");
    expect(fresh).toContain("## Requirements\n\nNone yet.");
    expect(fresh).toContain("## Design\n\nNone yet.");
  });
  it("groups decisions by state", () => {
    const markdown = renderDecisions([
      decision(),
      decision({
        id: "D2",
        question: "Tabs?",
        state: "open",
        decision: undefined,
        why: undefined,
        options: [],
        source: "P3 round 2 (dispute)",
      }),
    ]);
    expect(markdown).toBe(
      [
        "# Decisions\n",
        "## Open\n\n### D2: Tabs?\n\nSource: P3 round 2 (dispute)\n",
        "## Decided\n\n### D1: Which line ending?\n\nSource: discussion\n\nOptions:\n- LF\n- CRLF\n\nDecision: LF\n\nWhy: The repository uses LF\n",
        "## Deferred\n\nNone.\n",
      ].join("\n"),
    );
  });
  it("says which decisions are Orca's own", () => {
    const own = { by: "default" as const, behavior: true, instead: [] };
    expect(renderDecisions([decision({ own })])).toContain(
      "Decision: LF\n\nDecided by Orca, by default; it changes behavior.\n\nWhy:",
    );
  });
  it("opens the report and the digest with what was decided for the user", () => {
    const own = { by: "default" as const, behavior: false, instead: ["CRLF"] };
    const decisions = [
      decision({
        id: "D2",
        source: "P1 round 1 (check)",
        question: "P1 round 1: lint is red",
        own: { ...own, about: "check", commit: SHA },
      }),
      decision({
        id: "D3",
        source: "P3 round 1 (stall)",
        question: "P3 is blocked: it goes on and on",
        state: "open",
        decision: undefined,
        own: { ...own, about: "aside", ref: "refs/orca/k/P3" },
      }),
      decision({
        id: "D4",
        source: "P2 round 1 (stall)",
        own: { ...own, about: "round" },
      }),
      decision({
        id: "D5",
        source: "P2 (question)",
        options: [],
        own: { by: "agent", behavior: true, instead: [] },
      }),
      decision(),
    ];
    const sources = {
      objective: objective(),
      decisions,
      lastBuild: {
        ended: { says: "Stopped: P3 set aside", level: "warning" as const },
        earlier: ["D2"],
      },
    };
    const markdown = renderReport(emptyReport(), sources);
    expect(markdown.slice(0, markdown.indexOf("## Delivery"))).toBe(
      [
        "# Report: Two files\n",
        "The last build: Stopped: P3 set aside\n",
        "## Decided for you\n",
        "Decided while it was built, without asking you: 3, and 1 more round of fixes. To change one, say in the objective's conversation what you want instead.\n",
        "- **D5** (P2, changes behavior) Which line ending? → LF\n  - Why: The repository uses LF",
        "- **D3** (P3) Set aside\n  - About: P3 is blocked: it goes on and on\n  - Why: The repository uses LF\n  - Not taken: CRLF\n  - Its work is on `refs/orca/k/P3`\n",
        "And only 1 more round of fixes: D4.\n",
        "In earlier builds:\n",
        "- **D2** (P1) LF\n  - About: P1 round 1: lint is red\n  - Why: The repository uses LF\n  - Not taken: CRLF\n  - In commit bbbbbbb\n\n",
      ].join("\n"),
    );
    expect(renderDigest(sources, "idle").split("\n").slice(2, 7)).toEqual([
      "Last build: Stopped: P3 set aside",
      "Decided for you: 3, and 1 more round of fixes",
      "  D5 · P2 · changes behavior: Which line ending? → LF · The repository uses LF",
      "  D3 · P3: Set aside · The repository uses LF",
      "  D2 · earlier build · P1: LF · The repository uses LF",
    ]);
    // Nothing of the kind, nothing said.
    for (const text of [
      renderReport(emptyReport(), {
        objective: objective(),
        decisions: [decision()],
      }),
      renderDigest({ objective: objective(), decisions: [decision()] }, "idle"),
    ])
      expect(text).not.toMatch(/Decided for you|ast build/);
  });
  it("says of a dropped phase which decision dropped it, and counts it apart", () => {
    const done = { state: "done", commit: SHA } as const;
    const gone = phase(2, { ...done, dropped: "D5" });
    expect(phaseMark(gone)).toBe("– dropped by D5");
    const plan = installed([phase(1, done), gone]);
    expect(renderPhases(plan)).toContain(
      "## Phases\n\n1 phases: 1 done, 1 dropped.\n",
    );
    const line = (id: string) => ({
      id,
      executor: { kind: "loop" as const },
      commit: SHA,
      decisions: [],
      rounds: 1,
      repairs: 0,
      declines: [],
      unresolved: [],
      checks: [],
    });
    const report = { ...emptyReport(), phases: [line("P1"), line("P2")] };
    const sources = { objective: objective(), decisions: [decision()], plan };
    const text = renderReport(report, sources);
    expect(text).toContain("### P1 Create a (loop) bbbbbbb\n");
    expect(text).toContain(
      "### P2 Create b (loop) bbbbbbb · dropped by D5\n\nNo part of the delivery: what is below is of the work as it was built.\n",
    );
    const verification = { pending: true };
    const digest = renderDigest({ ...sources, verification }, "verify");
    expect(digest).toContain("Phases: 1/1 done, 1 dropped\n");
    expect(digest).toContain("  P2 Create b · – dropped by D5\n");
    expect(digest).toContain("Final acceptance: has not run yet");
  });
  it("marks each phase's state as the surfaces do", () => {
    expect(phaseMark(phase(1, { state: "done", commit: SHA }))).toBe(
      "✓ done bbbbbbb",
    );
    expect(
      phaseMark(phase(1, { state: "active", executor: { kind: "loop" } })),
    ).toBe("● active · loop");
    expect(
      phaseMark(
        phase(1, {
          state: "active",
          executor: { kind: "loop" },
        }),
      ),
    ).toBe("● active · loop");
    expect(phaseMark(phase(1))).toBe("◌ pending");
    expect(phaseMark(phase(1, { state: "blocked", blockedOn: "D7" }))).toBe(
      "✕ blocked on D7",
    );
  });
  it("renders an installed plan or a proposal", () => {
    const markdown = renderPhases(
      installed([
        phase(1, { state: "done", commit: SHA }),
        phase(2, { dependencies: ["P1"] }),
      ]),
    );
    expect(markdown).toContain(
      "Installed 2026-11-06T13:00:00.000Z from proposal 1.",
    );
    // A phase names the design points it is bound to beside what it realizes.
    expect(
      renderPhases(installed([phase(1, { design: ["G1", "G3"] })])),
    ).toContain("Realizes: R1, G1, G3");
    expect(markdown).toContain("2 phases: 1 done.");
    expect(markdown).toContain(
      "### P2: Create b\n\n◌ pending\n\nb.txt exists\n\nDepends on: P1\n\nRealizes: R2",
    );
    expect(markdown).toContain("- `A2`: `test -f b.txt`");
    expect(markdown).toContain("## Interfaces\n\n- Each file holds one line");
    expect(markdown).toContain(
      "## Constraints\n\n- P1 writes a.txt, P2 b.txt (C1)",
    );
    expect(renderPhases(draft(), "Proposed plan 2")).toContain(
      "# Proposed plan 2\n\nProposed; not installed.",
    );
    expect(renderPhases(undefined)).toBe(
      "# Phases\n\nNo plan installed yet.\n",
    );
  });
  it("quotes command arguments that need it", () => {
    expect(
      commandLine({
        id: "x",
        command: "bash",
        args: ["-c", "bun run ci"],
        timeout: 1,
      }),
    ).toBe('bash -c "bun run ci"');
  });
  it("says which checks passed only when run again, also while the fix phase of that acceptance is to build", () => {
    const intermittent = [
      {
        id: "e2e",
        first: "ended with exit code 3",
        output: "loop/f/final.json",
      },
    ];
    const said =
      "Passed only when run again: e2e (the first run ended with exit code 3)";
    const failure = {
      commit: SHA,
      failure: "check art",
      evidence: "e",
      intermittent,
    };
    const of = (state: "done" | "pending") =>
      renderReport(emptyReport(), {
        objective: objective(),
        decisions: [],
        plan: installed([
          phase(1, { state: "done", commit: SHA, executor: { kind: "loop" } }),
          phase(2, { state }),
        ]),
        verification: { pending: true, failure },
      });
    const link = "[e2e first run](<loop/f/final.json>)";
    expect(of("done")).toContain(`\n${said}\n\n${link}`);
    // A pass that is still said, over a phase added since that has not begun.
    const kept = renderReport(emptyReport(), {
      objective: objective(),
      decisions: [],
      plan: installed([
        phase(1, { state: "done", commit: SHA, executor: { kind: "loop" } }),
        phase(2),
      ]),
      verification: {
        pending: false,
        last: { commit: SHA, passed: true, intermittent },
      },
    });
    expect(kept).toContain(
      `: verified on ${SHA.slice(0, 7)}\n\n${said}\n\n${link}`,
    );
    // Its fix phase waits: nothing else here speaks of that acceptance.
    expect(of("pending")).toContain(
      `\nFinal acceptance failed on ${SHA.slice(0, 7)}. ${said}\n\n${link}`,
    );
  });
  it("renders the report with the deliverable, phases, blocked and follow-ups", () => {
    const plan = installed([
      phase(1, { state: "done", commit: SHA, executor: { kind: "loop" } }),
      phase(2, {
        state: "blocked",
        blockedOn: "D2",
        executor: { kind: "loop" },
      }),
    ]);
    const decisions = [
      decision(),
      decision({
        id: "D2",
        question: "Tabs?",
        state: "open",
        decision: undefined,
      }),
    ];
    const markdown = renderReport(
      {
        ...emptyReport(),
        deliverable: {
          state: "unverified",
          phase: "P1",
          commit: SHA,
          why: "committed anyway",
        },
        phases: [
          {
            id: "P1",
            executor: { kind: "loop" },
            commit: SHA,
            decisions: ["D1"],
            rounds: 2,
            repairs: 1,
            declines: [{ finding: "F-1", reason: "Out of scope" }],
            unresolved: [],
            checks: [
              { id: "typecheck", passed: true },
              { id: "test", passed: false },
            ],
            usage: {
              input: 1200,
              output: 300,
              cacheRead: 0,
              cacheWrite: 0,
            },
          },
        ],
        followUps: [{ id: "F1", text: "Tidy names", source: "P1 review r2" }],
      },
      { objective: objective(), decisions, plan },
    );
    expect(markdown).toContain(
      "Deliverable `feature/two-files`: unverified — P1 (bbbbbbb) committed anyway",
    );
    expect(markdown).toContain("### P1 Create a (loop) bbbbbbb");
    expect(markdown).toContain("Checks: typecheck ✓, test ✕");
    expect(markdown).toContain("- F-1: Out of scope");
    expect(markdown).toContain(
      "## Blocked\n\n- P2 Create b: waits on D2 (Tabs?)",
    );
    expect(markdown).toContain(
      "## Follow-ups\n\n- F1: Tidy names (P1 review r2)",
    );
    const empty = renderReport(emptyReport(), {
      objective: objective(),
      decisions: [],
    });
    expect(empty).toContain("Deliverable `feature/two-files`: pending");
    expect(empty).toContain("## Phases\n\nNone built yet.");
    expect(empty).toContain("## Blocked\n\nNone.");
  });
  it("renders the digest: identity and state, scope, open decisions, phase marks", () => {
    const fresh = renderDigest(
      {
        objective: objective({
          outcome: "",
          requirements: [],
          constraints: [],
          nonGoals: [],
          design: [],
        }),
        decisions: [],
      },
      "discussing",
    );
    expect(fresh).toBe(
      [
        "Two files · discussing",
        "feature/two-files from main (aaaaaaa) · /repo/orca-two-files",
        "Outcome: not written yet",
        "Scope: 0 requirements, 0 constraints, 0 non-goals, 0 design points",
        "Decisions: 0 open, 0 decided, 0 deferred",
        "Phases: no plan installed",
      ].join("\n"),
    );
    const spike = {
      version: 5 as const,
      id: "S1",
      state: "done" as const,
      question: "Does it stream?",
      minutes: 5,
      commit: SHA,
      startedAt: "2026-11-06T12:00:00.000Z",
      verdict: "partial" as const,
      answer: "Only under 1 MB",
      tried: ["ran probe"],
      learned: [],
      limits: ["no big bodies"],
    };
    expect(
      renderDigest(
        {
          objective: objective(),
          decisions: [],
          spikes: [
            spike,
            { ...spike, id: "S2", state: "running", verdict: undefined },
            { ...spike, id: "S3", state: "abandoned", verdict: undefined },
            { ...spike, id: "S4", state: "waiting", judge: true },
          ],
        },
        "discussing",
      ).split("\n")[5],
    ).toBe("Spikes: S1 partial, S2 running, S3 abandoned, S4 waits for you");
    const waiting = renderSpike({
      ...spike,
      state: "waiting",
      judge: true,
      turns: 2,
      worktree: "/w/s",
      feedback: ["bluer"],
      error: "agent crashed",
    });
    expect(waiting).toContain(
      "Waits for your judgement · Verdict: partial · 5 min timebox",
    );
    expect(waiting).toContain("Look at it in /w/s.");
    expect(waiting).toContain(
      "Its last turn came to nothing (agent crashed): this is what it had found before.",
    );
    expect(waiting).toContain("## Your feedback\n\n- bluer\n");
    expect(waiting).not.toContain("not removed yet");
    expect(
      renderSpike({ ...spike, judge: true, judgement: "Ship it" }),
    ).toContain("## Your judgement\n\nShip it\n");
    expect(renderSpike({ ...spike, judge: true })).toContain(
      "It was ended without your judgement.",
    );
    expect(renderSpike(spike)).toBe(
      [
        "# Spike S1\n",
        `Verdict: partial · 5 min timebox · at ${SHA.slice(0, 7)}\n`,
        "## Question\n\nDoes it stream?\n",
        "## Answer\n\nOnly under 1 MB\n",
        "## Tried\n\n- ran probe\n",
        "## Learned\n\nNone.\n",
        "## Limits\n\n- no big bodies\n",
      ].join("\n"),
    );
    // What was named for it, and nothing of the row's.
    expect(
      renderSpike({
        ...spike,
        runs: { harness: "claude", model: "claude-opus-5-6", thinking: "high" },
      }),
    ).toContain("claude-opus-5-6 on Claude Code, high thinking");
    const kept = renderSpike({
      ...spike,
      ref: "refs/orca/k/S1",
      refCommit: SHA,
      faked: ["the user list is hardcoded"],
      look: "open mock.html",
    });
    expect(kept).toContain(
      "Its code is kept on refs/orca/k/S1, for reference only: git show refs/orca/k/S1\n",
    );
    expect(kept).toContain("## Look\n\nopen mock.html\n");
    expect(kept).toContain("## Faked\n\n- the user list is hardcoded\n");
    expect(
      renderSpike({ ...spike, worktree: "/w/s", unsaved: "nested repo" }),
    ).toContain(
      "Its scratch worktree is kept, because its code could not be saved (nested repo): /w/s",
    );
    expect(
      renderSpike({
        ...spike,
        worktree: "/w/s",
        undrained: "pid 7",
        unsaved: "nested repo",
      }),
    ).toContain(
      "remove /w/s once they are gone. Its code could not be saved (nested repo): removing it gives the code up",
    );
    expect(
      renderSpike({
        ...spike,
        state: "abandoned",
        verdict: undefined,
        answer: undefined,
        error: "agent crashed",
      }),
    ).toContain("Abandoned: agent crashed · 5 min timebox");
    const planned = renderDigest(
      {
        objective: objective(),
        decisions: [
          decision(),
          decision({
            id: "D2",
            question: "Retry budget?",
            state: "open",
            decision: undefined,
          }),
        ],
        plan: installed([
          phase(1, { state: "done", commit: SHA, executor: { kind: "loop" } }),
          phase(2, { state: "blocked", blockedOn: "D2" }),
        ]),
        proposal: 2,
      },
      "planning",
    );
    expect(planned).toBe(
      [
        "Two files · planning",
        "feature/two-files from main (aaaaaaa) · /repo/orca-two-files",
        "Outcome: Deliver two independent files",
        "Scope: 2 requirements, 1 constraint, 1 non-goal, 1 design point",
        "Decisions: 1 open, 1 decided, 0 deferred",
        "  D2: Retry budget?",
        "Phases: 1/2 done",
        "  P1 Create a · ✓ done bbbbbbb",
        "  P2 Create b · ✕ blocked on D2",
        "Proposed plan 2 is not installed; /obj start builds it while it waits, or plans again when the objective changed",
      ].join("\n"),
    );
  });
  it("shows the approval in advance in the user's own words, short and on one line", () => {
    const shown = (words: string, ...limits: string[]) =>
      renderDigest(
        {
          objective: objective(),
          decisions: [],
          ahead: { words, limits },
        },
        "discussing",
      )
        .split("\n")
        .at(-1);
    expect(shown("plan it\nand build it", "P2")).toBe(
      "Approved in advance, on your word “plan it and build it”: the next plan is built as soon as it is ready, up to P2",
    );
    expect(shown("go ".repeat(100))?.length).toBeLessThan(230);
  });
});
