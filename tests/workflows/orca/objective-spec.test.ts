import { describe, expect, it } from "vitest";
import type { RepoCheck } from "../../../src/workflows/orca/checks.ts";
import {
  objectiveBrief,
  objectiveSpec,
  phaseItem,
} from "../../../src/workflows/orca/objective-spec.ts";
import { decision, installed, objective, phase } from "./objective-fixture.ts";

const checks: RepoCheck[] = [
  { id: "lint", run: "bun run lint", timeout: 60, gate: "phase" },
  { id: "e2e", run: "bun run e2e", timeout: 600, gate: "final" },
];

describe("objective spec", () => {
  it("reads a phase as a work item gated by every phase check", () => {
    expect(phaseItem(phase(1), checks)).toEqual({
      id: "P1",
      title: "Create a",
      goal: "a.txt exists",
      dependencies: [],
      files: ["a.txt"],
      requirements: ["R1"],
      acceptance: phase(1).acceptance,
      integrationChecks: ["lint"],
    });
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
    expect(spec.direction.map((d) => d.briefIds[0])).toEqual([
      "G1",
      "D1",
      "D1",
    ]);
    expect(spec.direction[0]).toEqual({
      briefIds: ["G1"],
      text: "Own name: Write each file's own name into it",
    });
    expect(spec.direction.at(-1)?.text).toBe(
      "Which line ending? → LF (The repository uses LF)",
    );
  });
  it("reads the objective as the brief verification judges against", () => {
    const brief = objectiveBrief(objective());
    expect(brief.content).toMatchObject({
      title: "Two files",
      requirements: objective().requirements,
      constraints: ["Write nothing outside a.txt and b.txt"],
      direction: [
        { id: "G1", text: "Own name: Write each file's own name into it" },
      ],
    });
    expect(brief.content).not.toHaveProperty("doubtRule");
    expect(brief.content).not.toHaveProperty("checkpoint");
    expect(objectiveBrief(objective({ outcome: "" })).content.outcome).toBe(
      "Two files",
    );
  });
});
