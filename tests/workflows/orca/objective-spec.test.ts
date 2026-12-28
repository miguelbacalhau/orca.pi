import { describe, expect, it } from "vitest";
import type { RepoCheck } from "../../../src/workflows/orca/checks.ts";
import {
  citedDigests,
  intentDigest,
  staleDesign,
} from "../../../src/workflows/orca/objective.ts";
import {
  DESIGN_REMOVED,
  objectiveBrief,
  objectiveSpec,
  phaseItem,
  verificationSpec,
} from "../../../src/workflows/orca/objective-spec.ts";
import { decision, installed, objective, phase } from "./objective-fixture.ts";

const checks: RepoCheck[] = [
  { id: "lint", run: "bun run lint", timeout: 60, gate: "phase" },
  { id: "e2e", run: "bun run e2e", timeout: 600, gate: "final" },
];

describe("objective spec", () => {
  it("reads a phase as a work item gated by every phase check", () => {
    expect(phaseItem(phase(1), checks, objective().design)).toEqual({
      id: "P1",
      title: "Create a",
      goal: "a.txt exists",
      dependencies: [],
      files: ["a.txt"],
      requirements: ["R1"],
      design: [],
      acceptance: phase(1).acceptance,
      integrationChecks: ["lint"],
    });
  });
  it("embeds the text of each design point a phase cites, and says when one is gone", () => {
    const design = [
      ...objective().design,
      { id: "G3", title: "Endings", text: "LF, never CRLF" },
    ];
    expect(
      phaseItem(phase(1, { design: ["G3", "G1"] }), checks, design).design,
    ).toEqual([
      { id: "G3", text: "Endings: LF, never CRLF" },
      { id: "G1", text: "Own name: Write each file's own name into it" },
    ]);
    // Removed from the spec since the plan: it binds nothing, and says so.
    expect(
      phaseItem(phase(1, { design: ["G1", "G9"] }), checks, objective().design)
        .design,
    ).toEqual([
      { id: "G1", text: "Own name: Write each file's own name into it" },
      { id: "G9", text: DESIGN_REMOVED },
    ]);
    // The spec's items carry them: what the implementer and reviewer read.
    const spec = objectiveSpec(
      objective(),
      [],
      installed([phase(1, { design: ["G1"] }), phase(2)]),
      checks,
    );
    expect(spec.items.map((i) => i.design.map((g) => g.id))).toEqual([
      ["G1"],
      [],
    ]);
  });
  it("leaves evidence out of the execution spec, the brief and both digests", () => {
    const plain = objective();
    const cited = objective({
      design: plain.design.map((g) => ({ ...g, evidence: ["S1"] })),
    });
    const decided = [decision()];
    const withEvidence = [decision({ evidence: ["S1", "S2"] })];
    const plan = installed([phase(1, { design: ["G1"] })]);
    expect(objectiveSpec(cited, withEvidence, plan, checks)).toEqual(
      objectiveSpec(plain, decided, plan, checks),
    );
    expect(verificationSpec(cited, withEvidence, plan, checks)).toEqual(
      verificationSpec(plain, decided, plan, checks),
    );
    expect(objectiveBrief(cited)).toEqual(objectiveBrief(plain));
    expect(
      JSON.stringify(objectiveSpec(cited, withEvidence, plan, checks)),
    ).not.toContain("S1");
    // Neither a phase's design digest nor the intent a final acceptance judged.
    expect(citedDigests(plan.phases[0], cited.design)).toEqual(
      citedDigests(plan.phases[0], plain.design),
    );
    expect(staleDesign(plan, cited.design)).toEqual([]);
    expect(intentDigest(cited, withEvidence)).toBe(
      intentDigest(plain, decided),
    );
  });
  it("binds the objective, its decided decisions and the plan, with the phases still to build", () => {
    const sha = "c".repeat(40);
    const spec = objectiveSpec(
      objective(),
      [decision(), decision({ id: "D2", state: "open", decision: undefined })],
      installed([phase(1, { state: "done", commit: sha }), phase(2)]),
      checks,
    );
    expect(spec).toMatchObject({
      outcome: "Deliver two independent files",
      interfaces: ["Each file holds one line"],
      nonGoals: ["No UI"],
    });
    // Ambiguity always resolves to the smaller scope: no rule to choose.
    expect(spec).not.toHaveProperty("doubtRule");
    expect(spec.items.map((i) => i.id)).toEqual(["P2"]);
    expect(spec.requirements).toEqual([
      {
        id: "R1",
        briefIds: ["R1"],
        text: "Deliver a.txt",
        acceptanceIds: ["A1"],
      },
      {
        id: "R2",
        briefIds: ["R2"],
        text: "Deliver b.txt",
        acceptanceIds: ["A2"],
      },
    ]);
    expect(spec.constraints).toEqual([
      { briefIds: ["C1"], text: "Write nothing outside a.txt and b.txt" },
      { briefIds: ["C1"], text: "P1 writes a.txt, P2 b.txt" },
    ]);
    // Only decided decisions bind.
    expect(spec.direction.map((d) => d.briefIds[0])).toEqual(["D1", "D1"]);
    // A phase is bound by the design points its own item cites, and no
    // other: the design is no direction for every phase alike.
    expect(JSON.stringify(spec)).not.toContain("Own name");
    // Verification covers the whole delivery, and so the whole design.
    const verification = verificationSpec(
      objective(),
      [decision()],
      installed([phase(1, { state: "done", commit: sha }), phase(2)]),
      checks,
    );
    expect(verification.direction.map((d) => d.briefIds[0])).toEqual([
      "G1",
      "D1",
      "D1",
    ]);
    expect(verification.direction[0]).toEqual({
      briefIds: ["G1"],
      text: "Own name: Write each file's own name into it",
    });
    expect(spec.direction.at(-1)?.text).toBe(
      "Which line ending? → LF (The repository uses LF)",
    );
  });
  it("proves and judges nothing by a phase that was dropped", () => {
    const done = { state: "done", commit: "c".repeat(40) } as const;
    const spec = (dropped?: string) =>
      verificationSpec(
        objective(),
        [decision()],
        installed([
          phase(1, done),
          phase(2, { ...done, ...(dropped ? { dropped } : {}) }),
          phase(3, { ...done, requirements: ["R2"] }),
        ]),
        checks,
      );
    const ids = (of: ReturnType<typeof spec>) => [
      of.items.map((i) => i.id),
      of.requirements[1].acceptanceIds,
    ];
    expect(ids(spec())).toEqual([
      ["P1", "P2", "P3"],
      ["A2", "A3"],
    ]);
    expect(ids(spec("D2"))).toEqual([["P1", "P3"], ["A3"]]);
    // Nor by the copy of its command that a fix phase kept.
    const [a2] = phase(2).acceptance;
    const own = { ...a2, id: "P3-mine" };
    const fixed = verificationSpec(
      objective(),
      [decision()],
      installed([
        phase(1, done),
        phase(2, { ...done, dropped: "D2" }),
        phase(3, {
          ...done,
          source: "verify",
          requirements: ["R2"],
          acceptance: [{ ...a2, id: "P3-A2" }, own],
        }),
      ]),
      checks,
    );
    expect(ids(fixed)).toEqual([["P1", "P3"], ["P3-mine"]]);
    expect(fixed.items[1].acceptance).toEqual([own]);
  });
  it("reads the objective as the brief verification judges against", () => {
    const brief = objectiveBrief(objective());
    // Under the ids the spec cites, whatever was removed before them.
    const later = objective({
      constraints: [{ id: "C3", text: "Late" }],
      constraintSequence: 3,
    });
    expect(objectiveBrief(later).content.constraints).toEqual([
      { id: "C3", text: "Late" },
    ]);
    expect(
      objectiveSpec(later, [], installed(), []).constraints[0].briefIds,
    ).toEqual(["C3"]);
    expect(brief.content).toMatchObject({
      title: "Two files",
      requirements: objective().requirements,
      constraints: objective().constraints,
      direction: [
        { id: "G1", text: "Own name: Write each file's own name into it" },
      ],
    });
    expect(brief.content).not.toHaveProperty("doubtRule");
    expect(brief.content).not.toHaveProperty("checkpoint");
    // Nothing stands in for an outcome: the title is no part of what
    // verification judges, and no loop starts without one.
    expect(objectiveBrief(objective({ outcome: "" })).content.outcome).toBe("");
  });
});
