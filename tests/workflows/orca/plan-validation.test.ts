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

it("cites no decision that another took the place of", () => {
  const own = { by: "agent" as const, behavior: true, instead: [] };
  const decisions = [
    decision({ id: "D1" }),
    decision({ id: "D2", own: { ...own, replaced: "D3" } }),
    decision({ id: "D3", own }),
  ];
  const citing = (id: string) =>
    refusals(
      draft([phase(1, { decisions: [id] }), phase(2)]),
      context({ decisions }),
    ).map((r) => r.message);
  expect(citing("D3")).toEqual([]);
  expect(citing("D2")).toEqual([
    "P1 cites D2, which holds no more: D3 took its place",
  ]);
});

describe("a phase that retires checks", () => {
  const make = (id: string, target: string) => ({
    id,
    command: "make",
    args: [target],
    timeout: 1000,
  });
  /** A check as the project has it, which is the very same command. */
  const project = (id: string, target: string) => ({
    ...make(id, target),
    command: "bash",
    args: ["-c", `make ${target}`],
  });
  const p1 = phase(1, { acceptance: [make("A1", "art")] });
  const ending = (check: string) => ({
    check,
    why: "The art goes",
    ran: ["make", "art"],
  });
  const said = (
    retires: string[],
    over: Partial<PlanContext> & { plan?: Partial<PlanDraft> } = {},
    more: Partial<Phase> = {},
  ) => {
    const { plan, ...rest } = over;
    const ends = retires.map(ending);
    return refusals(
      { ...draft([p1, phase(2, { retires: ends, ...more })]), ...plan },
      context(rest),
    ).map((r) => `${r.rule}: ${r.message}`);
  };

  it("lists a check of the project as its own acceptance, in a phase and at the end", () => {
    const own = (first: string, last: string) =>
      refusals(
        {
          ...draft([
            phase(1, { acceptance: [project(first, "types")] }),
            phase(2),
          ]),
          finalAcceptance: [project(last, "types")],
        },
        context({ checks: [project("types", "types")] }),
      );
    expect(own("A1", "whole")).toEqual([]);
  });
  it("names those of earlier phases and of the project", () => {
    expect(said(["A1"])).toEqual([]);
    const checks = [project("art", "art")];
    expect(said(["A1", "art"], { checks })).toEqual([]);
    // It is noted as the command has it, however the planner wrote its line.
    const retires = ["A1", "art"].map((check) => ({
      ...ending(check),
      ...(check === "art" ? { ran: ["make art"] } : {}),
    }));
    const verdict = validatePlan(
      draft([p1, phase(2, { retires })]),
      context({ checks }),
    );
    expect(
      verdict.ok && verdict.plan.phases[1].retires?.map((r) => r.ran),
    ).toEqual([
      ["make", "art"],
      ["bash", "-c", "make art"],
    ]);
    expect(said(["A1", "A1"])).toEqual([
      "duplicate: P2 lists retired check A1 twice",
    ]);
  });
  it("names none that nobody has, that is its own or a later phase's", () => {
    const why = "which no phase before it and no check of the project has";
    expect(said(["gone"])).toEqual([`retired-check: P2 retires gone, ${why}`]);
    expect(said(["A2"])).toEqual([`retired-check: P2 retires A2, ${why}`]);
    const early = [ending("A2")];
    expect(
      refusals(draft([phase(1, { retires: early }), phase(2)])).map(
        (r) => r.message,
      ),
    ).toEqual([`P1 retires A2, ${why}`]);
  });
  it("names every id of a command, and nothing that is asked for as it ends", () => {
    expect(said(["A1"], { checks: [project("art", "art")] })).toEqual([
      "retired-check: P2 retires A1, and art runs the very same command: name every id of it",
    ]);
    expect(
      said(["A1"], { plan: { finalAcceptance: [make("all", "art")] } }),
    ).toEqual([
      "retired-check: P2 retires A1, and all of the final acceptance still runs it",
    ]);
    expect(said(["A1"], {}, { acceptance: [make("A2", "art")] })).toEqual([
      "retired-check: P2 retires A1, and A2 of the same phase still runs it",
    ]);
  });
  it("leaves a dropped phase's command out of it, and has a copy named wherever it stands", () => {
    const retires = [ending("A1")];
    const gone = phase(3, {
      state: "done",
      commit: SHA,
      acceptance: [make("types", "art")],
    });
    const before = [p1, phase(2), gone].map((p) => ({
      ...p,
      state: "done" as const,
      commit: SHA,
    }));
    const of = (now: Phase[], had: Phase[]) =>
      refusals(
        draft(now),
        context({
          previous: installed(had),
          decisions: [decision({ id: "D1" })],
        }),
      ).map((r) => r.message);
    const dropped = [...before.slice(0, 2), { ...before[2], dropped: "D1" }];
    expect(of([...dropped, phase(4, { retires })], dropped)).toEqual([]);
    const copy = (more: Partial<Phase>) =>
      phase(3, {
        source: "verify",
        acceptance: [make("P3-A1", "art")],
        ...more,
      });
    const [a, b] = before;
    const done = copy({ state: "done", commit: SHA });
    expect(of([a, b, phase(4, { retires }), done], [a, b, done])).toEqual([
      "P4 retires A1, and P3-A1 runs the very same command: name every id of it",
    ]);
    expect(
      of([a, b, phase(4, { retires }), copy({})], [a, b, copy({})]),
    ).toEqual(["P3 asks for P3-A1, which P4 ended: leave it out"]);
  });
  it("names no command that an earlier phase ended already, whatever has its id by now", () => {
    const ended = (id: string) => [
      { check: id, why: "The art goes", ran: ["make", "art"] },
    ];
    const built = [
      phase(1, { acceptance: [make("types", "art")] }),
      phase(2, { retires: ended("types") }),
      phase(3, { acceptance: [make("restored", "art")] }),
    ].map((p) => ({ ...p, state: "done" as const, commit: SHA }));
    const retires = [ending("restored")];
    expect(
      refusals(
        draft([...built, phase(4, { retires })]),
        context({
          previous: installed(built),
          checks: [project("types", "types")],
        }),
      ),
    ).toEqual([]);
  });
  it("ends the command that it names and no other that has the id, wherever it was copied from", () => {
    const ending = (...ran: string[]) =>
      phase(2, { retires: [{ check: "types", why: "The art goes", ran }] });
    const p1 = phase(1);
    const of = (two: Phase, ...targets: string[]) =>
      refusals(
        draft([p1, two]),
        context({ checks: targets.map((target) => project("types", target)) }),
      ).map((r) => r.message);
    const art = ending("bash", "-c", "make art");
    // By its line too, whatever is in it, and what is noted holds when it is
    // looked at again to be installed.
    const line = 'x=1 && test "$x" = 1';
    const checks = [{ ...project("types", ""), args: ["-c", line] }];
    const noted = validatePlan(draft([p1, ending(line)]), context({ checks }));
    expect(noted.ok && noted.plan.phases[1].retires?.[0].ran).toEqual([
      "bash",
      "-c",
      line,
    ]);
    expect(noted.ok && refusals(noted.plan, context({ checks }))).toEqual([]);
    expect(of(art, "art")).toEqual([]);
    expect(of(art, "types")).toEqual([
      'P2 retires types, which runs ["bash","-c","make types"] and not ["bash","-c","make art"], the `ran` of that entry: name it only where what it runs now is what ends, and leave it out otherwise',
    ]);
    // The very same command, and no other that only reads alike.
    const runs = (command: string, args: string[], ...ran: string[]) =>
      refusals(
        draft([
          phase(1, { acceptance: [{ ...make("types", ""), command, args }] }),
          ending(...ran),
        ]),
      ).length;
    expect(runs("./check", [], "./check")).toBe(0);
    expect(runs("cc", ["-c", "a.c"], "cc", "-c", "a.c")).toBe(0);
    expect(runs("./check a", [], "./check a")).toBe(0);
    expect(runs("./check", ["a"], "./check a")).toBe(1);
    expect(runs("bash", ["-c", "./check a"], "./check a")).toBe(1);
    expect(runs("cc", ["-c", "a.c"], "c++", "-c", "a.c")).toBe(1);
    expect(runs("./check", [], "node", "-c", "./check")).toBe(1);
    expect(runs("./check", ["a b"], "./check", "a", "b")).toBe(1);
    // Where two have the id, it is the one that it names, in either order.
    for (const both of [
      ["art", "types"],
      ["types", "art"],
    ]) {
      expect(of(art, ...both)).toEqual([]);
      expect(of(ending("make", "docs"), ...both)).toHaveLength(1);
    }
  });
  it("has work that brings a command back ask for it under another id", () => {
    const retires = [ending("A1")];
    const back = (id: string) =>
      refusals(
        draft([
          p1,
          phase(2, { retires }),
          phase(3, { acceptance: [make(id, "art")] }),
        ]),
      ).map((r) => r.message);
    expect(back("A3")).toEqual([]);
    expect(back("A1")).toContain(
      "P3 asks for A1, which P2 ended: leave it out, or give it another id where that is there again",
    );
  });
  it("is brought back by no later plan's end", () => {
    const ended = phase(2, {
      state: "done",
      commit: SHA,
      retires: [{ check: "A1", why: "The art goes", ran: ["make", "art"] }],
    });
    // Also where the phases are in another order by then.
    const built = { ...p1, state: "done" as const, commit: SHA };
    const plan = draft([ended, built]);
    const previous = installed([built, ended]);
    expect(
      refusals(
        { ...plan, finalAcceptance: [make("all", "art")] },
        context({ previous }),
      ).map((r) => r.message),
    ).toEqual(["P2 retires A1, and all of the final acceptance still runs it"]);
  });
  it("holds as it was planned, whatever checks the project has by now", () => {
    const ended = phase(2, {
      state: "done",
      commit: SHA,
      retires: [
        { check: "art", why: "The art goes", ran: ["bash", "-c", "make art"] },
      ],
    });
    const plan = draft([p1, ended]);
    expect(
      refusals(plan, context({ previous: installed([p1, ended]) })),
    ).toEqual([]);
    // Another check under that id is asked for as any.
    const checks = [project("art", "drawings")];
    const over = { finalAcceptance: [make("final", "drawings")] };
    const previous = installed([p1, ended]);
    expect(
      refusals({ ...plan, ...over }, context({ previous, checks })),
    ).toEqual([]);
  });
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
  describe("a done phase that a decision drops", () => {
    const drops = decision({
      id: "D2",
      question: "Keep the export?",
      decision: "No, drop what P1 did",
    });
    const decided = { decisions: [decision(), drops] };
    const gone = { ...done, dropped: "D2" };
    /** P2 realizes what P1 did too. */
    const both = phase(2, { requirements: ["R1", "R2"] });
    const said = (phases: Phase[], over: Partial<PlanContext> = {}) =>
      refusals(
        draft(phases),
        context({
          ...decided,
          previous: installed([done, phase(2)]),
          ...over,
        }),
      ).map((r) => `${r.rule}: ${r.message}`);

    it("gains that one field and changes in nothing else", () => {
      expect(said([gone, both])).toEqual([]);
      expect(said([{ ...gone, title: "Renamed" }, both])).toEqual([
        "done-changed: Done phase P1 must be copied unchanged",
      ]);
    });
    it("never loses the field or has another", () => {
      const previous = installed([gone, both]);
      const more = {
        previous,
        decisions: [decision(), drops, decision({ id: "D3" })],
      };
      expect(said([gone, both], more)).toEqual([]);
      const kept =
        "done-changed: P1 was dropped by D2 and must be copied unchanged: to have its work back, plan a new phase";
      expect(said([done, both], more)).toEqual([kept]);
      expect(said([{ ...gone, dropped: "D3" }, both], more)).toEqual([kept]);
      expect(said([both], more)).toEqual([kept]);
    });
    it("is dropped by a decided decision of the user's and by no other", () => {
      const by = (over: Parameters<typeof decision>[0]) =>
        said([gone, both], {
          decisions: [decision(), decision({ id: "D2", ...over })],
        });
      expect(said([gone, both], { decisions: [decision()] })).toEqual([
        "dropped-decision: P1 cannot be dropped by D2, which does not exist",
      ]);
      expect(by({ state: "deferred", decision: undefined })).toEqual([
        "dropped-decision: P1 cannot be dropped by D2, which is deferred",
      ]);
      expect(by({ state: "open", decision: undefined })).toEqual([
        "dropped-decision: P1 cannot be dropped by D2, which is open",
        "open-decision: Decision D2 is open: Which line ending?",
      ]);
      const orcas =
        "dropped-decision: P1 cannot be dropped by D2, which Orca decided in a build: only a decision of the user's drops finished work";
      const own = { by: "default" as const, behavior: false, instead: [] };
      expect(by({ own })).toEqual([orcas]);
      expect(
        by({
          source: "final acceptance after P1",
          why: "Ruled by the user at final acceptance",
        }),
      ).toEqual([orcas]);
    });
    it("stays dropped whatever became of the decision since", () => {
      const previous = installed([gone, both]);
      for (const now of [
        decision({ id: "D2", state: "deferred", decision: undefined }),
        decision({ id: "D2", decision: "Keep it after all" }),
      ])
        expect(
          said([gone, both], { previous, decisions: [decision(), now] }),
        ).toEqual([]);
    });
    it("is done, not still to be built, and new under no plan", () => {
      const only = "only a done phase is marked so";
      expect(said([done, { ...phase(2), dropped: "D2" }])).toEqual([
        `phase-state: P2 is pending but dropped by D2: ${only}`,
        "uncited: Only P2, dropped now, realized requirement R2: another phase has to, unless the requirement goes from the spec: Deliver b.txt",
      ]);
    });
    it("realizes nothing any more: what only it did needs another phase, or goes from the spec", () => {
      expect(said([gone, phase(2)])).toEqual([
        "uncited: Only P1, dropped now, realized requirement R1: another phase has to, unless the requirement goes from the spec: Deliver a.txt",
      ]);
      const [, r2] = objective().requirements;
      expect(
        said([gone, phase(2)], {
          objective: objective({ requirements: [r2] }),
        }),
      ).toEqual([]);
      const { design } = objective();
      const cites = { ...gone, design: ["G1"] };
      expect(uncitedDesign({ design }, { phases: [cites, both] })).toEqual(
        design,
      );
    });
    it("has none still to be done depend on it, while one that is done may", () => {
      const after = { dependencies: ["P1"] };
      expect(said([gone, { ...both, ...after }])).toEqual([
        "dropped-dependency: P2 depends on P1, which D2 drops",
      ]);
      const built = phase(2, {
        ...after,
        requirements: ["R1", "R2"],
        state: "done",
        commit: SHA,
      });
      expect(
        said([gone, built], { previous: installed([done, built]) }),
      ).toEqual([]);
      // One that may not be rewritten yet says what comes first.
      const held = phase(2, {
        ...after,
        requirements: ["R1", "R2"],
        state: "blocked",
        blockedOn: "D3",
      });
      expect(
        said([gone, held], {
          previous: installed([done, held]),
          decisions: [
            ...decided.decisions,
            decision({ id: "D3", state: "open", decision: undefined }),
          ],
        }),
      ).toEqual([
        "dropped-dependency: P2 depends on P1, which D2 drops, and stays as it is until D3 is decided: decide that before P1 is dropped",
      ]);
    });
    it("leaves no copy of its checks to a fix phase still to be done", () => {
      const [a1] = done.acceptance;
      const [a2] = phase(2).acceptance;
      const fix = phase(3, {
        source: "verify",
        requirements: ["R1", "R2"],
        acceptance: [
          { ...a1, id: "P3-A1" },
          { ...a2, id: "P3-A2" },
        ],
      });
      const built = phase(2, { state: "done", commit: SHA });
      const over = (old: Phase, more: Partial<PlanContext> = {}) => ({
        previous: installed([done, built, old], { sequence: 3 }),
        ...more,
      });
      const copy =
        "dropped-copy: P3 still has to pass P3-A1, its copy of a check of P1, which D2 drops";
      expect(said([gone, built, fix], over(fix))).toEqual([
        `${copy}: rewrite P3 without it, or leave P3 out when nothing else is left for it`,
      ]);
      // Either way goes, and so does the same line as a check of its own.
      const without = { ...fix, acceptance: [fix.acceptance[1]] };
      expect(said([gone, built, without], over(fix))).toEqual([]);
      const own = { ...fix, acceptance: [{ ...a1, id: "P3-mine" }] };
      expect(said([gone, built, own], over(fix))).toEqual([]);
      const [, r2] = objective().requirements;
      expect(
        said(
          [gone, built],
          over(fix, { objective: objective({ requirements: [r2] }) }),
        ),
      ).toEqual([]);
      // An attempted one is never left out.
      const tried = { ...fix, executor: { kind: "loop" as const } };
      expect(said([gone, built, tried], over(tried))).toEqual([
        `${copy}: rewrite P3 without it. It was attempted, so it stays in the plan with a check of its own`,
      ]);
      expect(
        said(
          [gone, built, { ...without, executor: tried.executor }],
          over(tried),
        ),
      ).toEqual([]);
      // One that may not be rewritten yet says what the user decides first.
      const held: Phase = { ...tried, state: "blocked", blockedOn: "D3" };
      const open = decision({ id: "D3", state: "open", decision: undefined });
      expect(
        said(
          [gone, built, held],
          over(held, { decisions: [...decided.decisions, open] }),
        ),
      ).toEqual([
        `${copy}, and stays as it is until D3 is decided: decide that before P1 is dropped`,
      ]);
      // A done one keeps its copy, which is held against no check any more.
      const over3 = { ...fix, state: "done" as const, commit: SHA };
      const checks = [{ ...a1, id: "P3-A1", command: "other" }];
      expect(said([gone, built, over3], over(over3, { checks }))).toEqual([]);
      expect(said([done, built, over3], over(over3, { checks }))).toHaveLength(
        1,
      );
    });
    it("lets a phase build on a done one that was built on it", () => {
      const built = phase(2, {
        dependencies: ["P1"],
        requirements: ["R1", "R2"],
        state: "done",
        commit: SHA,
      });
      const next = phase(3, { dependencies: ["P2"] });
      expect(
        said([gone, built, next], { previous: installed([done, built]) }),
      ).toEqual([]);
    });
    it("leaves something to deliver, and gives its id to no other", () => {
      expect(
        said([gone], {
          previous: installed([done]),
          objective: objective({ requirements: [] }),
        }),
      ).toEqual([
        "nothing-left: Every phase is dropped, so nothing is left to deliver",
      ]);
      expect(
        said([gone, both, phase(4, { requirements: ["R1"] })]).map(
          (line) => line.split(":")[0],
        ),
      ).toEqual(["id-sequence"]);
    });
    it("has its checks held against the repository's no more", () => {
      const checks = [{ ...done.acceptance[0], command: "other" }];
      expect(said([gone, both], { checks })).toEqual([]);
      expect(said([done, both], { checks })).toHaveLength(1);
    });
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
