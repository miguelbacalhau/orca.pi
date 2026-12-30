import { describe, expect, it } from "vitest";
import { VERSION } from "../../../src/workflows/orca/contracts.ts";
import {
  addPhase,
  assertDecisions,
  assertInstalledPlan,
  atTip,
  citedDigests,
  degrade,
  deliverableLine,
  emptyReport,
  followUpCandidates,
  idNumber,
  intentDigest,
  intermittentAt,
  nextId,
  nextPhaseId,
  notRunAt,
  notRunOf,
  objectiveKey,
  objectiveState,
  phaseStateProblems,
  type ReportPhase,
  recordPhase,
  refreshFollowUps,
  restore,
  type StateFacts,
  staleDesign,
  staleDesignLine,
  takenFollowUps,
  transitionPhase,
  validateJournalEvent,
  verdict,
  verificationLine,
  verificationOf,
} from "../../../src/workflows/orca/objective.ts";
import { digest } from "../../../src/workflows/orca/store.ts";
import {
  decision,
  installed,
  objective,
  phase,
  SHA,
} from "./objective-fixture.ts";

describe("objective ids", () => {
  it("keys an objective by its UTC creation time and slug", () => {
    expect(
      objectiveKey("two-files", new Date("2026-11-06T09:08:07.123Z")),
    ).toBe("20261106-090807-two-files");
    expect(() => objectiveKey("Not A Slug", new Date())).toThrow(
      "Invalid objective slug",
    );
  });
  it("continues past the highest id given", () => {
    expect(idNumber("P12")).toBe(12);
    expect(() => idNumber("P01")).toThrow("Not a sequenced id");
    expect(nextId("D", [])).toBe("D1");
    expect(nextId("D", ["D1", "D7", "D3"])).toBe("D8");
    expect(nextPhaseId(undefined)).toBe("P1");
    // P3 was dropped by a replan: the sequence remembers it.
    expect(nextPhaseId(installed([phase(1), phase(2)], { sequence: 3 }))).toBe(
      "P4",
    );
  });
});

describe("phase states", () => {
  it("names the fields a state lacks or should not carry", () => {
    expect(phaseStateProblems(phase(1))).toEqual([]);
    expect(phaseStateProblems(phase(1, { state: "done" }))).toEqual([
      "P1 is done without a commit",
    ]);
    expect(phaseStateProblems(phase(1, { commit: SHA }))).toEqual([
      "P1 is pending but carries a commit",
    ]);
    expect(phaseStateProblems(phase(1, { state: "blocked" }))).toEqual([
      "P1 is blocked on no decision",
    ]);
    expect(phaseStateProblems(phase(1, { state: "active" }))).toEqual([
      "P1 is active without an executor",
    ]);
  });
  it("moves pending → active → done, blocked or back to pending, keeping the executor", () => {
    const active = transitionPhase(phase(1), {
      state: "active",
      executor: { kind: "loop" },
    });
    expect(active).toMatchObject({
      state: "active",
      executor: { kind: "loop" },
    });
    expect(transitionPhase(active, { state: "done", commit: SHA })).toEqual({
      ...active,
      state: "done",
      commit: SHA,
    });
    expect(
      transitionPhase(active, { state: "blocked", blockedOn: "D7" }),
    ).toMatchObject({
      state: "blocked",
      blockedOn: "D7",
      executor: { kind: "loop" },
    });
    expect(transitionPhase(active, { state: "pending" })).toEqual({
      ...active,
      state: "pending",
    });
  });
  it("refuses every other transition and malformed values", () => {
    const done = phase(1, { state: "done", commit: SHA });
    expect(() => transitionPhase(done, { state: "pending" })).toThrow(
      "cannot go from done to pending",
    );
    expect(() =>
      transitionPhase(phase(1), { state: "done", commit: SHA }),
    ).toThrow("cannot go from pending to done");
    const blocked = phase(1, {
      state: "blocked",
      blockedOn: "D2",
      executor: { kind: "loop" },
    });
    expect(() =>
      transitionPhase(blocked, { state: "active", executor: { kind: "loop" } }),
    ).toThrow("cannot go from blocked to active");
    const active = phase(1, { state: "active", executor: { kind: "loop" } });
    expect(() =>
      transitionPhase(active, { state: "done", commit: "nope" }),
    ).toThrow("Invalid commit");
  });
  it("adds an ad-hoc phase under the next id, before the first pending one", () => {
    const plan = installed(
      [phase(1, { state: "done", commit: SHA }), phase(2)],
      { sequence: 4 },
    );
    const { plan: next, phase: added } = addPhase(
      plan,
      {
        title: "Fix the typo",
        goal: "README spells Orca right",
        design: [],
        acceptance: [
          {
            id: "typo",
            command: "grep",
            args: ["Orca", "README.md"],
            timeout: 1000,
          },
        ],
      },
      "loop",
      [],
    );
    expect(added).toMatchObject({
      id: "P5",
      state: "pending",
      source: "loop",
      dependencies: [],
      files: [],
    });
    expect(next.phases.map((p) => p.id)).toEqual(["P1", "P5", "P2"]);
    expect(next.sequence).toBe(5);
    assertInstalledPlan(next);
    expect(
      addPhase(
        installed([phase(1, { state: "done", commit: SHA })]),
        {
          title: "Last",
          goal: "Appended",
          design: [],
          acceptance: phase(2).acceptance,
        },
        "loop",
        [],
      ).plan.phases.map((p) => p.id),
    ).toEqual(["P1", "P2"]);
  });
});

describe("record integrity", () => {
  it("checks an installed plan's ids, states, order and sequence", () => {
    expect(() => assertInstalledPlan(installed())).not.toThrow();
    expect(() =>
      assertInstalledPlan(
        installed([phase(2, { dependencies: ["P1"] }), phase(1)]),
      ),
    ).toThrow("P2 depends on P1, not earlier");
    expect(() =>
      assertInstalledPlan(
        installed([phase(1)], { sequence: 1, phases: [phase(1), phase(1)] }),
      ),
    ).toThrow("Duplicate phase ids");
    expect(() =>
      assertInstalledPlan(installed([phase(1), phase(2)], { sequence: 1 })),
    ).toThrow("P2 is past the plan's sequence");
    expect(() =>
      assertInstalledPlan(installed([phase(1, { state: "done" })])),
    ).toThrow("P1 is done without a commit");
  });
  it("requires a decided decision to say what was decided", () => {
    expect(() => assertDecisions([decision()])).not.toThrow();
    expect(() => assertDecisions([decision({ decision: undefined })])).toThrow(
      "D1 is decided without a decision",
    );
    expect(() => assertDecisions([decision(), decision()])).toThrow(
      "Duplicate decision ids",
    );
  });
  it("journals only known event types with their payloads", () => {
    const at = "2026-11-06T12:00:00.000Z";
    expect(
      validateJournalEvent(
        {
          version: VERSION,
          at,
          type: "decision",
          data: { id: "D1", state: "open" },
        },
        "event",
      ).type,
    ).toBe("decision");
    expect(() =>
      validateJournalEvent(
        { version: VERSION, at, type: "nope", data: {} },
        "event",
      ),
    ).toThrow("Corrupt objective event type: nope");
    expect(() =>
      validateJournalEvent(
        { version: VERSION, at, type: "decision", data: { id: "X1" } },
        "event",
      ),
    ).toThrow("Invalid event: decision");
  });
});

describe("report", () => {
  it("lets the deliverable only go down", () => {
    const down = {
      state: "unverified" as const,
      phase: "P2",
      why: "acceptance failed",
    };
    expect(degrade({ state: "verified" }, down)).toEqual(down);
    expect(degrade(down, { state: "verified" })).toEqual(down);
    expect(
      degrade(down, { state: "unverified", phase: "P3", why: "later" }),
    ).toEqual(down);
  });
  it("restores only what every reason lets a final acceptance restore", () => {
    const tip = "c".repeat(40);
    const carried = {
      state: "unverified" as const,
      phase: "P2",
      why: "check lint red",
      restorable: true as const,
    };
    const permanent = {
      state: "unverified" as const,
      phase: "P3",
      why: "committed anyway",
    };
    // The first reason stays, but where a permanent one comes after it.
    expect(degrade(carried, { ...carried, phase: "P3" })).toEqual(carried);
    expect(degrade(carried, permanent)).toEqual(permanent);
    expect(degrade(permanent, carried)).toEqual(permanent);
    expect(restore(carried, tip)).toEqual({
      state: "verified",
      restored: { phase: "P2", why: "check lint red", by: tip },
    });
    expect(restore(permanent, tip)).toBe(permanent);
    expect(restore(permanent, tip, true)).toEqual({
      state: "verified",
      restored: { phase: "P3", why: "committed anyway", by: tip },
    });
    expect(deliverableLine(restore(carried, tip))).toBe(
      "verified (was unverified — P2 check lint red; restored by final acceptance on ccccccc)",
    );
  });
  it("keeps one line per phase, the latest", () => {
    const line: ReportPhase = {
      id: "P1",
      executor: { kind: "loop" },
      decisions: [],
      rounds: 1,
      repairs: 0,
      declines: [],
      unresolved: [],
      checks: [],
    };
    const once = recordPhase(emptyReport(), line);
    const twice = recordPhase(once, { ...line, rounds: 2 });
    expect(twice.phases).toEqual([{ ...line, rounds: 2 }]);
    expect(recordPhase(twice, { ...line, id: "P2" }).phases).toHaveLength(2);
  });
});

describe("follow-ups", () => {
  const followUps = [
    { id: "F1", text: "one", source: "P1 finding a" },
    { id: "F2", text: "two", source: "P1 finding b" },
    { id: "F10", text: "ten", source: "P2 finding c" },
  ];
  it("are taken by an open or decided decision naming F<n>, not a deferred one or F1 inside F10", () => {
    const taken = takenFollowUps(followUps, [
      decision({ id: "D1", question: "Handle F10 now?" }),
      decision({
        id: "D2",
        question: "Rename?",
        state: "open",
        decision: undefined,
        why: "F2: the names drift",
      }),
      decision({ id: "D3", question: "F1 later?", state: "deferred" }),
      // Its F1 is a finding of that phase's review.
      decision({
        id: "D4",
        question: "The review still found: F1",
        source: "P3 round 1 (stall)",
      }),
    ]);
    expect([...taken]).toEqual([
      ["F2", "D2"],
      ["F10", "D1"],
    ]);
  });
  it("come from open medium or low findings and findings that belong elsewhere", () => {
    const entry: ReportPhase = {
      id: "P4",
      executor: { kind: "loop" },
      decisions: [],
      rounds: 1,
      repairs: 0,
      declines: [],
      unresolved: [
        {
          id: "x",
          severity: "critical",
          location: "a.ts",
          rationale: "Broken",
          disposition: "open",
          evidence: "e",
          fixLocation: "plan-approach",
        },
        {
          id: "y",
          severity: "high",
          location: "b.ts",
          rationale: "Wrong",
          disposition: "open",
          evidence: "e",
        },
        {
          id: "z",
          severity: "low",
          location: "c.ts",
          rationale: "Nit",
          disposition: "open",
          evidence: "e",
        },
      ],
      checks: [],
    };
    expect(followUpCandidates(entry)).toEqual([
      {
        text: "critical · a.ts — Broken (out of scope: plan-approach)",
        source: "P4 finding x",
      },
      { text: "low · c.ts — Nit", source: "P4 finding z" },
    ]);
    const report = refreshFollowUps({ ...emptyReport(), phases: [entry] }, []);
    expect(report.followUps.map((f) => f.id)).toEqual(["F1", "F2"]);
    expect(report.followUpSequence).toBe(2);
  });
});

describe("derived objective state", () => {
  const facts = (overrides: Partial<StateFacts> = {}): StateFacts => ({
    objective: objective(),
    decisions: [decision()],
    plan: installed(),
    proposed: false,
    merged: false,
    ...overrides,
  });
  const open = decision({ id: "D2", state: "open", decision: undefined });
  const done = phase(1, { state: "done", commit: SHA });
  const active = phase(2, { state: "active", executor: { kind: "loop" } });
  const blocked = phase(2, {
    state: "blocked",
    blockedOn: "D2",
    executor: { kind: "loop" },
  });
  it.each([
    [
      "archived",
      { objective: objective({ archive: { outcome: "landed", at: "now" } }) },
    ],
    [
      "abandoned",
      {
        objective: objective({ archive: { outcome: "set-aside", at: "now" } }),
        plan: installed([done, active]),
      },
    ],
    ["active", { plan: installed([done, active]), proposed: true }],
    ["planning", { proposed: true, plan: installed([done, blocked]) }],
    [
      "blocked",
      {
        proposed: true,
        decisions: [decision(), open],
        plan: installed([done, blocked]),
      },
    ],
    ["discussing", { decisions: [decision(), open] }],
    ["discussing", { plan: undefined, decisions: [] }],
    // A live process holds the lock, and no plan is installed yet.
    ["researching", { plan: undefined, decisions: [], researching: true }],
    ["researching", { plan: undefined, decisions: [open], researching: true }],
    ["planning", { plan: undefined, decisions: [], planning: true }],
    ["planning", { plan: undefined, decisions: [open], planning: true }],
    ["planning", { plan: undefined, planning: true, researching: true }],
    // With a plan, a pass that plans again changes nothing of the state.
    [
      "ready",
      { plan: installed([done, phase(2)]), planning: true, researching: true },
    ],
    [
      "discussing",
      { decisions: [decision(), open], planning: true, researching: true },
    ],
    [
      "blocked",
      {
        decisions: [decision(), open],
        plan: installed([done, blocked]),
        planning: true,
      },
    ],
    [
      "abandoned",
      {
        objective: objective({ archive: { outcome: "set-aside", at: "now" } }),
        plan: undefined,
        researching: true,
      },
    ],
    ["ready", { plan: installed([done, phase(2)]) }],
    ["landed", { plan: installed([done]), merged: true }],
    ["landed", { plan: installed([done]), merged: true, verify: true }],
    ["verify", { plan: installed([done]), verify: true }],
    ["idle", { plan: installed([done]) }],
  ] as const)(
    "is %s when its rule is the first that holds",
    (state, overrides) => {
      expect(objectiveState(facts(overrides as Partial<StateFacts>))).toBe(
        state,
      );
    },
  );
});

describe("a phase's design digests", () => {
  const design = objective().design;
  const reworded = [{ ...design[0], text: "Name each file inside it" }];
  const plan = installed([
    phase(1, { state: "done", commit: SHA, design: ["G1"] }),
    phase(2, { design: ["G1"] }),
    phase(3),
  ]);
  it("digests each cited point's title and text, and none for a point the spec lacks", () => {
    const digests = citedDigests({ design: ["G1", "G9"] }, design);
    expect(Object.keys(digests)).toEqual(["G1"]);
    expect(citedDigests({ design: ["G1"] }, reworded).G1).not.toBe(digests.G1);
    expect(
      citedDigests({ design: ["G1"] }, [{ ...design[0], title: "Names" }]).G1,
    ).not.toBe(digests.G1);
    expect(citedDigests({ design: [] }, design)).toEqual({});
  });
  it("finds the pending phases whose cited points changed or were removed, and no done one", () => {
    expect(staleDesign(plan, design)).toEqual([]);
    // A point no phase cites, added or changed, makes nothing stale.
    expect(
      staleDesign(plan, [...design, { id: "G2", title: "x", text: "y" }]),
    ).toEqual([]);
    const changed = staleDesign(plan, reworded);
    expect(changed).toEqual([{ phase: "P2", changed: ["G1"], removed: [] }]);
    expect(staleDesignLine(changed[0])).toBe("G1 changed under P2");
    const removed = staleDesign(plan, []);
    expect(removed).toEqual([{ phase: "P2", changed: [], removed: ["G1"] }]);
    expect(staleDesignLine(removed[0])).toBe("G1 removed under P2");
    expect(
      staleDesignLine({ phase: "P2", changed: ["G1"], removed: ["G3"] }),
    ).toBe("G1 changed, G3 removed under P2");
    // Active and blocked phases are not the loop's to refuse here.
    expect(
      staleDesign(
        installed([
          phase(1, {
            state: "active",
            executor: { kind: "loop" },
            design: ["G1"],
          }),
        ]),
        reworded,
      ),
    ).toEqual([]);
  });
  it("gives an ad-hoc phase the digests of the design as it reads when it is added", () => {
    const { plan: next, phase: added } = addPhase(
      plan,
      {
        title: "Fix",
        goal: "Fixed",
        design: ["G1"],
        acceptance: phase(4).acceptance,
      },
      "loop",
      reworded,
    );
    expect(next.designDigests[added.id]).toEqual(
      citedDigests({ design: ["G1"] }, reworded),
    );
    // The new phase is current; P2, planned before, is still stale.
    expect(staleDesign(next, reworded).map((s) => s.phase)).toEqual(["P2"]);
    assertInstalledPlan(next);
    expect(() =>
      assertInstalledPlan({ ...next, designDigests: { P1: {} } }),
    ).toThrow("has no design digests");
    expect(() =>
      assertInstalledPlan({
        ...next,
        designDigests: { ...next.designDigests, P9: {} },
      }),
    ).toThrow("Design digests for unknown phase P9");
  });
});

describe("a phase that was dropped", () => {
  const done = phase(1, { state: "done", commit: SHA });
  const gone = { ...done, dropped: "D2" };
  const digests = { designDigests: { P1: {}, P2: {} } };
  it("is no part of the intent that was accepted, and a plan without one is as it was", () => {
    const of = (phases: Parameters<typeof installed>[0]) =>
      intentDigest(objective(), [decision()], installed(phases, digests));
    // As every Orca before the field made it: an acceptance it journaled
    // counts, and a plan it installed is the same one.
    const before =
      "2d9663acc927c9331488bbdd3dd27343ffbacd77557c964ac3e00334111f721a";
    expect(intentDigest(objective(), [decision()], installed())).toBe(before);
    expect(intentDigest(objective(), [decision()])).toBe(before);
    expect(of([done, phase(2)])).toBe(before);
    expect(digest(installed())).toBe(
      "c5663a7c39e1b0e2f413a925ff856341669111e9fbef1518974e4151034a7e9f",
    );
    expect(of([gone, phase(2)])).not.toBe(before);
  });
  it("is read by its state, and is done", () => {
    expect(phaseStateProblems(gone)).toEqual([]);
    expect(phaseStateProblems({ ...phase(2), dropped: "D2" })).toEqual([
      "P2 is pending but dropped by D2: only a done phase is marked so",
    ]);
    expect(() =>
      assertInstalledPlan(installed([gone, phase(2)], digests)),
    ).not.toThrow();
    expect(nextPhaseId(installed([gone], { sequence: 1 }))).toBe("P2");
    expect(() =>
      transitionPhase(gone, { state: "pending", retryDecision: "D2" }),
    ).toThrow("cannot go from done to pending");
  });
  it("leaves nothing for later, unless a decision took it", () => {
    const entry = {
      id: "P1",
      executor: { kind: "loop" as const },
      decisions: [],
      rounds: 1,
      repairs: 0,
      declines: [],
      checks: [],
      unresolved: [
        {
          id: "x",
          severity: "low" as const,
          location: "a.ts",
          rationale: "Nit",
          disposition: "open" as const,
          evidence: "e",
        },
      ],
    };
    const report = refreshFollowUps({ ...emptyReport(), phases: [entry] }, []);
    expect(report.followUps.map((f) => f.id)).toEqual(["F1"]);
    const plan = installed([gone, phase(2)]);
    const after = refreshFollowUps(report, [], plan);
    expect(after.followUps).toEqual([]);
    // Its line stays, and its number is given to no other.
    expect(after).toMatchObject({ phases: [entry], followUpSequence: 1 });
    const takes = [decision({ question: "Handle F1: yes?" })];
    expect(refreshFollowUps(report, takes, plan).followUps).toHaveLength(1);
  });
});

describe("intentDigest", () => {
  const base = intentDigest(objective(), [decision()]);
  it("changes with what final acceptance judges against", () => {
    for (const change of [
      { outcome: "Another outcome" },
      { requirements: [{ id: "R1", text: "Deliver a.txt, signed" }] },
      { nonGoals: [] },
      { constraints: [] },
      { design: [] },
    ])
      expect(intentDigest(objective(change), [decision()])).not.toBe(base);
    expect(
      intentDigest(objective(), [decision({ decision: "CRLF" })]),
    ).not.toBe(base);
    expect(
      intentDigest(objective(), [
        decision(),
        decision({ id: "D2", decision: "Yes" }),
      ]),
    ).not.toBe(base);
  });
  it("is unmoved by the order a record's keys are stored in", () => {
    const [g] = objective().design;
    const [r] = objective().requirements;
    expect(
      intentDigest(
        objective({
          design: [{ text: g.text, title: g.title, id: g.id }],
          requirements: [
            { text: r.text, id: r.id },
            ...objective().requirements.slice(1),
          ],
        }),
        [decision()],
      ),
    ).toBe(base);
  });
  it("is unmoved by what no stage is held to", () => {
    const byOrca = decision({
      id: "D5",
      source: "final acceptance after P2",
      decision: "Finish the build: the deliverable is unverified",
      why: "this build added its 2 fix phases already",
      own: { by: "default", behavior: false, instead: ["Add a fix phase"] },
    });
    expect(
      intentDigest(
        objective({ title: "Renamed", idea: "x", updatedAt: "later" }),
        [
          decision({ why: "Another reason", question: "Reworded?" }),
          decision({
            id: "D2",
            state: "open",
            decision: undefined,
            why: undefined,
          }),
          decision({ id: "D3", state: "deferred", decision: undefined }),
          // How a failed final acceptance was settled: by the user, as an
          // earlier build asked them, and by Orca.
          decision({
            id: "D4",
            source: "final acceptance after P2",
            decision: "Accept: the outcome is delivered as it stands",
            why: "Ruled by the user at final acceptance",
          }),
          byOrca,
        ],
      ),
    ).toBe(base);
    // Until the user has it say something: that is theirs, and direction.
    const { own: _, ...theirs } = byOrca;
    expect(
      intentDigest(objective(), [
        decision(),
        { ...theirs, decision: "R2 is fine as it is" },
      ]),
    ).not.toBe(base);
  });
});

describe("verificationOf", () => {
  const done = phase(1, { state: "done", commit: SHA });
  const moved = { type: "phase", data: { id: "P1", to: "done" } };
  const settled = (passed: boolean) => ({
    type: "final-acceptance",
    data: { commit: SHA, passed, intent: "i1" },
  });
  it("is pending while every phase is done and none was settled since the last phase changed", () => {
    expect(verificationOf(undefined, [], "i1")).toEqual({ pending: false });
    expect(verificationOf(installed([done, phase(2)]), [moved], "i1")).toEqual({
      pending: false,
    });
    const pending = verificationOf(installed([done]), [moved], "i1");
    expect(pending).toEqual({ pending: true });
    expect(verificationLine(pending)).toBe(
      "has not run yet. /obj start runs it",
    );
    const passed = verificationOf(
      installed([done]),
      [moved, settled(true)],
      "i1",
    );
    expect(passed).toEqual({
      pending: false,
      last: { commit: SHA, passed: true },
    });
    expect(verificationLine(passed)).toBe("passed on bbbbbbb");
    expect(
      verificationLine(
        verificationOf(installed([done]), [moved, settled(false)], "i1"),
      ),
    ).toBe("failed on bbbbbbb, unverified");
    // A phase done after it makes it stale.
    const stale = verificationOf(
      installed([done]),
      [moved, settled(false), moved],
      "i1",
    );
    expect(stale.pending).toBe(true);
    expect(verificationLine(stale)).toBe(
      "needs to run again (it last failed on bbbbbbb). /obj start runs it",
    );
  });
  it("has what an acceptance did not run with its own verdict, and none of an earlier one", () => {
    const notRun = [
      {
        id: "art",
        also: ["A1"],
        why: "nothing it reads changed since the base 0123",
      },
    ];
    const output = (check: string) => ({
      type: "check-output",
      data: { commit: SHA, check, directory: `out/${check}` },
    });
    const skipping = {
      ...settled(true),
      data: { ...settled(true).data, notRun },
    };
    const history = [
      output("art"),
      output("A1"),
      output("lint"),
      moved,
      skipping,
    ];
    const passed = verificationOf(installed([done]), history, "i1");
    expect(passed.last).toEqual({ commit: SHA, passed: true, notRun });
    expect(notRunAt(passed)).toBe(
      "Not run: art (A1 asks for it too; nothing it reads changed since the base 0123)",
    );
    // What an earlier acceptance's run of it wrote is no evidence of this one.
    expect(passed.outputs).toEqual([output("lint").data]);
    // The same commit judged again, with the check run and red: the failure
    // has no list, and the pass before it lends it none.
    const failed = verificationOf(
      installed([done]),
      [
        ...history,
        {
          type: "final-assessment",
          data: { commit: SHA, failure: "check art", evidence: "e" },
        },
      ],
      "i1",
    );
    expect(verificationLine(failed)).toMatch(
      /^failed on bbbbbbb \(check art\)/,
    );
    expect(notRunOf(failed)).toEqual([]);
    expect(notRunAt(failed)).toBeUndefined();
    expect(failed.outputs).toHaveLength(3);
    // And a failure that left one out says so itself.
    const partly = verificationOf(
      installed([done]),
      [
        moved,
        {
          type: "final-assessment",
          data: { commit: SHA, failure: "R1", evidence: "e", notRun },
        },
      ],
      "i1",
    );
    expect(notRunOf(partly)).toEqual(notRun);
  });
  it("has the checks that passed only when run again with the verdict they stand beside", () => {
    const intermittent = [
      { id: "e2e", first: "ended with exit code 3", output: "loop/final.json" },
    ];
    const says =
      "Passed only when run again: e2e (the first run ended with exit code 3)";
    const passed = verificationOf(
      installed([done]),
      [
        moved,
        { ...settled(true), data: { ...settled(true).data, intermittent } },
      ],
      "i1",
    );
    expect(passed.last).toEqual({ commit: SHA, passed: true, intermittent });
    expect(intermittentAt(passed)).toBe(says);
    // A failure after it has its own, and the pass lends it none.
    const failure = { commit: SHA, failure: "R1", evidence: "e" };
    const failed = (data: object) =>
      verificationOf(
        installed([done]),
        [moved, { type: "final-assessment", data }],
        "i1",
      );
    expect(intermittentAt(failed(failure))).toBeUndefined();
    expect(intermittentAt(failed({ ...failure, intermittent }))).toBe(says);
    expect(intermittentAt(undefined)).toBeUndefined();
  });
  it("is pending again once the branch's tip is not the one last judged, unless it landed", () => {
    const other = "c".repeat(40);
    const at = (tip?: string, landed = false, phases = [done]) => {
      const plan = installed(phases);
      const verification = verificationOf(plan, [moved, settled(true)], "i1");
      const seen = atTip({ plan, verification }, tip, landed).verification;
      return [
        seen.pending,
        verdict(emptyReport(), seen),
        verificationLine(seen),
      ];
    };
    const passed = "passed on bbbbbbb";
    expect(at(SHA)).toEqual([false, "verified", passed]);
    expect(at(other)).toEqual([
      true,
      "stale",
      `needs to run again, since the branch changed after it last ${passed}. /obj start runs it`,
    ]);
    expect(at(other, true)).toEqual([false, "stale", passed]);
    // A branch that is gone cannot be judged.
    expect(at(undefined)).toEqual([false, "stale", passed]);
    // Phases still to build come first.
    expect(at(other, false, [done, phase(2)])[0]).toBe(false);
  });
  it("is pending again once the intent is no longer the one last judged", () => {
    const history = [moved, settled(true)];
    const changed = verificationOf(installed([done]), history, "i2");
    expect(changed).toEqual({
      pending: true,
      changed: true,
      last: { commit: SHA, passed: true },
    });
    expect(verificationLine(changed)).toBe(
      "needs to run again, since the spec or a decision changed after it last passed on bbbbbbb. /obj start runs it",
    );
    // Not publishable on the unchanged tip.
    expect(verdict(emptyReport(), changed)).toBe("pending");
    expect(
      verdict(emptyReport(), verificationOf(installed([done]), history, "i1")),
    ).toBe("verified");
    // Phases still to build: nothing to verify yet, and the pass of the
    // other intent is still not one of this one.
    const building = verificationOf(installed([done, phase(2)]), history, "i2");
    expect(building).toMatchObject({ pending: false, changed: true });
    expect(verdict(emptyReport(), building)).toBe("pending");
  });
});
