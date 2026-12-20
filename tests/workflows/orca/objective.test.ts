import { describe, expect, it } from "vitest";
import { VERSION } from "../../../src/workflows/orca/contracts.ts";
import {
  addPhase,
  assertDecisions,
  assertInstalledPlan,
  degrade,
  deliverableLine,
  emptyReport,
  followUpCandidates,
  idNumber,
  nextId,
  nextPhaseId,
  objectiveKey,
  objectiveState,
  phaseStateProblems,
  type ReportPhase,
  recordPhase,
  refreshFollowUps,
  restore,
  type StateFacts,
  takenFollowUps,
  transitionPhase,
  validateJournalEvent,
  verificationLine,
  verificationOf,
} from "../../../src/workflows/orca/objective.ts";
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
    const { plan: next, phase: added } = addPhase(plan, {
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
    });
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
      addPhase(installed([phase(1, { state: "done", commit: SHA })]), {
        title: "Last",
        goal: "Appended",
        design: [],
        acceptance: phase(2).acceptance,
      }).plan.phases.map((p) => p.id),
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
    // The first reason stays; a permanent one after it ends restoring.
    expect(degrade(carried, { ...carried, phase: "P3" })).toEqual(carried);
    expect(degrade(carried, permanent)).toEqual({
      state: "unverified",
      phase: "P2",
      why: "check lint red",
    });
    expect(degrade(permanent, carried)).toEqual(permanent);
    expect(restore(carried, tip)).toEqual({
      state: "verified",
      restored: { phase: "P2", why: "check lint red", by: tip },
    });
    expect(restore(permanent, tip)).toBe(permanent);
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

describe("verificationOf", () => {
  const done = phase(1, { state: "done", commit: SHA });
  const moved = { type: "phase", data: { id: "P1", to: "done" } };
  const settled = (passed: boolean) => ({
    type: "final-acceptance",
    data: { commit: SHA, passed },
  });
  it("is pending while every phase is done and none was settled since the last phase changed", () => {
    expect(verificationOf(undefined, [])).toEqual({ pending: false });
    expect(verificationOf(installed([done, phase(2)]), [moved])).toEqual({
      pending: false,
    });
    const pending = verificationOf(installed([done]), [moved]);
    expect(pending).toEqual({ pending: true });
    expect(verificationLine(pending)).toBe("pending; /obj loop runs it");
    const passed = verificationOf(installed([done]), [moved, settled(true)]);
    expect(passed).toEqual({
      pending: false,
      last: { commit: SHA, passed: true },
    });
    expect(verificationLine(passed)).toBe("passed on bbbbbbb");
    expect(
      verificationLine(
        verificationOf(installed([done]), [moved, settled(false)]),
      ),
    ).toBe("failed on bbbbbbb, accepted as it is");
    // A phase done after it makes it stale.
    const stale = verificationOf(installed([done]), [
      moved,
      settled(false),
      moved,
    ]);
    expect(stale.pending).toBe(true);
    expect(verificationLine(stale)).toBe(
      "pending (last failed on bbbbbbb); /obj loop runs it",
    );
  });
});
