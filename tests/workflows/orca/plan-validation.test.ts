import { describe, expect, it } from "vitest";
import type {
  Phase,
  PlanDraft,
} from "../../../src/workflows/orca/objective.ts";
import {
  describeRefusals,
  type PlanContext,
  type PlanRule,
  uncitedDesign,
  validatePlan,
} from "../../../src/workflows/orca/plan-validation.ts";
import {
  decision,
  draft,
  installed,
  objective,
  phase,
  SHA,
} from "./objective-fixture.ts";

const context = (overrides: Partial<PlanContext> = {}): PlanContext => ({
  objective: objective(),
  decisions: [decision()],
  ...overrides,
});
function rules(value: unknown, ctx: PlanContext = context()): PlanRule[] {
  const verdict = validatePlan(value, ctx);
  return verdict.ok ? [] : verdict.refusals.map((r) => r.rule);
}
function refusals(value: unknown, ctx: PlanContext = context()) {
  const verdict = validatePlan(value, ctx);
  return verdict.ok ? [] : verdict.refusals;
}
const done = phase(1, {
  state: "done",
  commit: SHA,
  executor: { kind: "loop" },
});
const open = decision({
  id: "D2",
  state: "open",
  decision: undefined,
  why: undefined,
});

describe("a ruling on a failed final acceptance", () => {
  const source = "final acceptance after P2";
  const ruled = decision({
    id: "D2",
    question: "Final acceptance after P2 failed: conflict: G1 vs D1",
    source,
    options: [],
    decision: "Fix it: add a fix phase and run it",
    why: "Ruled by the user at final acceptance",
  });
  const cites = (id: string) => ({
    ...draft(),
    direction: [{ cites: ["D1", id], text: "x" }],
  });
  it("is cited by no plan entry and no phase", () => {
    const ctx = context({ decisions: [decision(), ruled] });
    expect(refusals(cites("D2"), ctx)).toEqual([
      {
        rule: "unknown-reference",
        message:
          'Direction "x" cites D2, a ruling on a failed final acceptance: it is no direction',
        ref: "D2",
      },
    ]);
    expect(
      rules(draft([phase(1, { decisions: ["D1", "D2"] }), phase(2)]), ctx),
    ).toEqual(["unknown-reference"]);
  });
  it("is not the decision a discussed acceptance ends in, which binds", () => {
    const discussed = { ...ruled, decision: "Follow D1", why: "Simpler" };
    expect(
      rules(cites("D2"), context({ decisions: [decision(), discussed] })),
    ).toEqual([]);
  });
});

describe("a first plan", () => {
  it("reports both commands for a repository id collision", () => {
    const plan = draft();
    const accepted = plan.phases[0].acceptance[0];
    const other = { ...accepted, command: "different", args: [] };
    const result = validatePlan(plan, context({ checks: [other] }));
    if (result.ok) throw new Error("accepted a collision");
    const refusal = result.refusals.find((r) => r.rule === "check-collision");
    expect(refusal?.message).toContain(accepted.command);
    expect(refusal?.message).toContain(other.command);
    expect(validatePlan(plan, context({ checks: [accepted] })).ok).toBe(true);
  });
  it("accepts phases citing every requirement and constraint", () => {
    const verdict = validatePlan(draft(), context());
    expect(verdict).toEqual({ ok: true, plan: draft() });
  });
  it("refuses a schema mismatch with where it is", () => {
    const verdict = validatePlan({ ...draft(), phases: [] }, context());
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusals).toHaveLength(1);
    expect(verdict.refusals[0].rule).toBe("schema");
    expect(verdict.refusals[0].message).toContain("/phases");
  });
  it("refuses repeated ids, checks and list entries", () => {
    const twice = draft([phase(1), phase(2), phase(2)]);
    expect(rules(twice)).toContain("duplicate");
    const check = draft([
      phase(1),
      phase(2, { acceptance: phase(1).acceptance }),
    ]);
    expect(rules(check)).toEqual(["duplicate"]);
    expect(
      rules(draft([phase(1, { files: ["a.txt", "a.txt"] }), phase(2)])),
    ).toEqual(["duplicate"]);
  });
  it("refuses an uncited requirement or constraint", () => {
    const plan = draft([phase(1)]);
    expect(rules(plan)).toEqual(["uncited"]);
    expect(rules({ ...draft(), constraints: [] })).toEqual(["uncited"]);
    // A direction entry citing the constraint covers it too.
    expect(
      rules({
        ...draft(),
        constraints: [],
        direction: [{ cites: ["C1", "D1"], text: "x" }],
      }),
    ).toEqual([]);
  });
  it("binds phases to design points: unknown ones refused, uncited ones only reported", () => {
    // The fixture objective has G1.
    const bound = draft([phase(1, { design: ["G1"] }), phase(2)]);
    expect(rules(bound)).toEqual([]);
    expect(uncitedDesign(objective(), bound)).toEqual([]);
    expect(
      refusals(draft([phase(1, { design: ["G1", "G9"] }), phase(2)])),
    ).toEqual([
      {
        rule: "unknown-reference",
        message: "P1 cites unknown design point G9",
        phase: "P1",
        ref: "G9",
      },
    ]);
    expect(
      rules(draft([phase(1, { design: ["G1", "G1"] }), phase(2)])),
    ).toEqual(["duplicate"]);
    // A plan entry binds every phase, so it cites no design point: a point
    // binds the phases that cite it and no other.
    for (const entries of ["direction", "constraints"])
      expect(
        rules({ ...draft(), [entries]: [{ cites: ["D1", "G1"], text: "x" }] }),
      ).toEqual(["schema"]);
    // A design point no phase cites validates: it is a warning, not a refusal.
    expect(rules(draft())).toEqual([]);
    expect(uncitedDesign(objective(), draft())).toEqual(objective().design);
    const two = objective({
      design: [
        ...objective().design,
        { id: "G2", title: "Endings", text: "LF" },
      ],
      designSequence: 2,
    });
    expect(uncitedDesign(two, bound).map((g) => g.id)).toEqual(["G2"]);
    // An ad-hoc insertion writes one phase: a point removed from the spec
    // since the plan stays cited by the phases that had it, done or
    // pending, and is refused only in the new phase. A new plan is held to
    // the spec as it is.
    const previous = installed([
      { ...done, design: ["G1"] },
      phase(2, { design: ["G1"] }),
    ]);
    const without = context({
      objective: objective({ design: [] }),
      previous,
    });
    const added = (design: string[]) => ({
      ...draft([
        ...previous.phases,
        phase(3, { source: "loop", requirements: [], decisions: [], design }),
      ]),
    });
    expect(rules(added([]), { ...without, adHoc: "P3" })).toEqual([]);
    expect(refusals(added(["G1"]), { ...without, adHoc: "P3" })).toEqual([
      {
        rule: "unknown-reference",
        message: "P3 cites unknown design point G1",
        phase: "P3",
        ref: "G1",
      },
    ]);
    expect(
      refusals(draft(previous.phases), without).map((r) => r.message),
    ).toEqual(["P2 cites unknown design point G1"]);
    // A design point is something a phase can realize on its own.
    const only = draft([
      phase(1),
      phase(2),
      phase(3, { decisions: [], design: ["G1"] }),
    ]);
    expect(rules(only)).toEqual([]);
    expect(
      refusals(draft([phase(1), phase(2), phase(3, { decisions: [] })])),
    ).toEqual([
      {
        rule: "empty-phase",
        message: "P3 realizes no requirement, decision or design point",
        phase: "P3",
      },
    ]);
  });
  it("refuses unknown and undecided citations", () => {
    expect(
      rules(draft([phase(1, { requirements: ["R1", "R9"] }), phase(2)])),
    ).toEqual(["unknown-reference"]);
    expect(rules(draft([phase(1, { decisions: ["D5"] }), phase(2)]))).toEqual([
      "unknown-reference",
    ]);
    expect(
      rules({ ...draft(), constraints: [{ cites: ["C1", "C4"], text: "x" }] }),
    ).toEqual(["unknown-reference"]);
    const deferred = decision({
      id: "D2",
      state: "deferred",
      decision: undefined,
    });
    expect(
      rules(
        draft([phase(1, { decisions: ["D2"] }), phase(2)]),
        context({ decisions: [decision(), deferred] }),
      ),
    ).toEqual(["undecided-decision"]);
  });
  it("refuses empty planned phases and unsafe paths", () => {
    expect(rules(draft([phase(1, { files: [] }), phase(2)]))).toEqual([
      "empty-phase",
    ]);
    expect(
      rules(draft([phase(1), phase(2), phase(3, { decisions: [] })])),
    ).toEqual(["empty-phase"]);
    expect(rules(draft([phase(1, { files: ["../a.txt"] }), phase(2)]))).toEqual(
      ["unsafe-path"],
    );
  });
  it("allows overlapping files in sequential work", () => {
    const shared = draft([
      phase(1, { files: ["src"] }),
      phase(2, { files: ["src/b.ts"] }),
    ]);
    expect(rules(shared)).toEqual([]);
    const chained = draft([
      phase(1, { files: ["src"] }),
      phase(2, { files: ["src/b.ts"], dependencies: ["P1"] }),
      phase(3, { files: ["src/c.ts"], dependencies: ["P2"] }),
    ]);
    expect(rules(chained)).toEqual([]);
  });
  it("refuses dependencies on later or unknown phases", () => {
    expect(
      rules(draft([phase(1, { dependencies: ["P2"] }), phase(2)])),
    ).toEqual(["dependency-order"]);
    expect(
      rules(draft([phase(1), phase(2, { dependencies: ["P7"] })])),
    ).toEqual(["dependency-order"]);
  });
  it("numbers new phases from P1 without gaps, pending and planned", () => {
    expect(
      rules(draft([phase(1), phase(3, { requirements: ["R2"] })])),
    ).toEqual(["id-sequence"]);
    expect(rules(draft([phase(1, { source: "loop" }), phase(2)]))).toEqual([
      "state-changed",
    ]);
    expect(
      rules(draft([phase(1, { state: "done", commit: SHA }), phase(2)])),
    ).toEqual(["state-changed"]);
  });
  it("refuses while a decision is open", () => {
    expect(rules(draft(), context({ decisions: [decision(), open] }))).toEqual([
      "open-decision",
    ]);
  });
  it("collects every refusal, one line each for the planner", () => {
    const verdict = validatePlan(
      draft([phase(1, { dependencies: ["P2"] })]),
      context({ decisions: [decision(), open] }),
    );
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusals.map((r) => r.rule)).toEqual([
      "dependency-order",
      "uncited",
      "open-decision",
    ]);
    expect(describeRefusals(verdict.refusals)).toBe(
      [
        "- [dependency-order] P1 depends on P2, which is not an earlier phase",
        "- [uncited] No phase realizes requirement R2: Deliver b.txt",
        "- [open-decision] Decision D2 is open: Which line ending?",
      ].join("\n"),
    );
  });
});

describe("replanning", () => {
  const replan = (
    phases: Phase[],
    previous: Phase[],
    overrides: Partial<PlanContext> = {},
    sequence?: number,
  ) =>
    rules(
      draft(phases),
      context({
        previous: installed(previous, sequence ? { sequence } : {}),
        ...overrides,
      }),
    );

  it("copies done phases unchanged, whatever the key order", () => {
    const reordered = Object.fromEntries(
      Object.entries(done).reverse(),
    ) as Phase;
    expect(replan([reordered, phase(2)], [done, phase(2)])).toEqual([]);
    expect(
      replan([{ ...done, title: "Renamed" }, phase(2)], [done, phase(2)]),
    ).toEqual(["done-changed"]);
    expect(
      replan([phase(2, { requirements: ["R1", "R2"] })], [done, phase(2)]),
    ).toEqual(["done-changed"]);
  });
  it("copies active phases unchanged", () => {
    const active = phase(2, {
      state: "active",
      executor: { kind: "loop" },
    });
    expect(replan([done, active], [done, active])).toEqual([]);
    expect(
      replan([done, { ...active, goal: "Other" }], [done, active]),
    ).toEqual(["active-changed"]);
  });
  it("holds a phase blocked on an undecided decision, and replans the rest", () => {
    const blocked = phase(2, {
      state: "blocked",
      blockedOn: "D2",
      executor: { kind: "loop" },
    });
    const decisions = [decision(), open];
    // The open decision the held phase waits on does not refuse the plan.
    expect(
      replan([done, blocked, phase(3)], [done, blocked], { decisions }),
    ).toEqual([]);
    expect(
      replan([done, { ...blocked, goal: "Other" }], [done, blocked], {
        decisions,
      }),
    ).toEqual(["blocked-changed"]);
    // Dropped, it no longer holds D2 open either.
    expect(
      replan([done, phase(3, { requirements: ["R2"] })], [done, blocked], {
        decisions,
      }),
    ).toEqual(["blocked-changed", "open-decision"]);
    // A new phase cannot cite the open decision.
    expect(
      replan(
        [done, blocked, phase(3, { decisions: ["D2"] })],
        [done, blocked],
        { decisions },
      ),
    ).toEqual(["undecided-decision"]);
  });
  it("rewrites a phase blocked on a decided decision as pending under its id", () => {
    const blocked = phase(2, {
      state: "blocked",
      blockedOn: "D1",
      executor: { kind: "loop" },
    });
    const reopened = phase(2, {
      goal: "Rewritten",
      executor: { kind: "loop" },
    });
    expect(replan([done, reopened], [done, blocked])).toEqual([]);
    expect(replan([done, blocked], [done, blocked])).toEqual([
      "blocked-not-reopened",
    ]);
    expect(
      replan([done, phase(3, { requirements: ["R2"] })], [done, blocked]),
    ).toEqual(["blocked-not-reopened"]);
    expect(replan([done, phase(2)], [done, blocked])).toEqual([
      "provenance-changed",
    ]);
  });
  it("rewrites, reorders and drops pending phases", () => {
    const previous = [phase(1), phase(2), phase(3)];
    expect(
      replan(
        [
          phase(2, { goal: "Different" }),
          phase(1, { requirements: ["R1", "R2"] }),
        ],
        previous,
      ),
    ).toEqual([]);
    expect(
      replan(
        [phase(1), phase(2, { state: "active", executor: { kind: "loop" } })],
        [phase(1), phase(2)],
      ),
    ).toEqual(["state-changed", "provenance-changed"]);
  });
  it("keeps an attempted phase while its work may remain", () => {
    const attempted = phase(2, { executor: { kind: "loop" } });
    const without = [done, phase(3, { requirements: ["R2"] })];
    expect(replan(without, [done, attempted])).toEqual(["attempted-dropped"]);
    expect(
      replan(without, [done, attempted], { residue: new Set(["P2"]) }),
    ).toEqual(["attempted-dropped"]);
    // The caller saw the worktree: nothing of P2 remains.
    expect(replan(without, [done, attempted], { residue: new Set() })).toEqual(
      [],
    );
  });
  it("continues the sequence past every id ever given", () => {
    const previous = [done, phase(2)];
    expect(replan([done, phase(2), phase(4)], previous, {}, 3)).toEqual([]);
    // P3 was given and dropped earlier: it is not given again.
    expect(replan([done, phase(2), phase(3)], previous, {}, 3)).toEqual([
      "id-sequence",
    ]);
    expect(replan([done, phase(2), phase(5)], previous, {}, 3)).toEqual([
      "id-sequence",
    ]);
  });
  it("keeps dependencies on earlier phases when reordering", () => {
    const previous = [done, phase(2, { dependencies: ["P1"] })];
    expect(
      replan([phase(2, { dependencies: ["P1"] }), done], previous),
    ).toEqual(["dependency-order"]);
  });
  it("lets carried phases keep citations the objective has since dropped", () => {
    const narrowed = objective({
      requirements: [{ id: "R2", text: "Deliver b.txt" }],
    });
    expect(
      replan([done, phase(2)], [done, phase(2)], { objective: narrowed }),
    ).toEqual([]);
    expect(
      replan(
        [done, phase(2, { requirements: ["R1", "R2"] })],
        [done, phase(2)],
        {
          objective: narrowed,
        },
      ),
    ).toEqual(["unknown-reference"]);
  });
});

it("accepts a draft produced as plain JSON", () => {
  const value: unknown = JSON.parse(JSON.stringify(draft()));
  expect(validatePlan(value, context()).ok).toBe(true);
  expect(rules({ ...(value as PlanDraft), extra: true })).toEqual(["schema"]);
});
