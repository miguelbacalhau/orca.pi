import { VERSION } from "../../../src/workflows/orca/contracts.ts";
import type {
  Decision,
  InstalledPlan,
  Objective,
  Phase,
  PlanDraft,
} from "../../../src/workflows/orca/objective.ts";

export const BASE = "a".repeat(40);
export const SHA = "b".repeat(40);

/** An objective with two requirements and one constraint, past the discussion. */
export function objective(overrides: Partial<Objective> = {}): Objective {
  return {
    version: VERSION,
    key: "20261106-120000-two-files",
    slug: "two-files",
    title: "Two files",
    createdAt: "2026-11-06T12:00:00.000Z",
    updatedAt: "2026-11-06T12:00:00.000Z",
    base: { ref: "main", commit: BASE },
    branch: "feature/two-files",
    worktree: "/repo/orca-two-files",
    outcome: "Deliver two independent files",
    requirements: [
      { id: "R1", text: "Deliver a.txt" },
      { id: "R2", text: "Deliver b.txt" },
    ],
    nonGoals: ["No UI"],
    constraints: [{ id: "C1", text: "Write nothing outside a.txt and b.txt" }],
    direction: ["Write each file's own name into it"],
    ...overrides,
  };
}
export function decision(overrides: Partial<Decision> = {}): Decision {
  return {
    id: "D1",
    question: "Which line ending?",
    state: "decided",
    source: "discussion",
    options: ["LF", "CRLF"],
    decision: "LF",
    why: "The repository uses LF",
    ...overrides,
  };
}
/** A pending planned phase `P<n>` owning `<name>.txt` and realizing R<n>. */
export function phase(n: number, overrides: Partial<Phase> = {}): Phase {
  const name = n === 1 ? "a" : n === 2 ? "b" : `f${n}`;
  return {
    id: `P${n}`,
    title: `Create ${name}`,
    goal: `${name}.txt exists`,
    dependencies: [],
    files: [`${name}.txt`],
    requirements: n <= 2 ? [`R${n}`] : [],
    decisions: n <= 2 ? [] : ["D1"],
    acceptance: [
      {
        id: `A${n}`,
        command: "test",
        args: ["-f", `${name}.txt`],
        timeout: 10000,
      },
    ],
    state: "pending",
    source: "plan",
    ...overrides,
  };
}
export function draft(phases: Phase[] = [phase(1), phase(2)]): PlanDraft {
  return {
    phases,
    interfaces: ["Each file holds one line"],
    assumptions: [],
    risks: [],
    constraints: [{ cites: ["C1"], text: "P1 writes a.txt, P2 b.txt" }],
    direction: [{ cites: ["D1"], text: "LF line endings" }],
    finalAcceptance: [
      { id: "final", command: "ls", args: ["a.txt", "b.txt"], timeout: 10000 },
    ],
  };
}
export function installed(
  phases: Phase[] = [phase(1), phase(2)],
  overrides: Partial<InstalledPlan> = {},
): InstalledPlan {
  return {
    version: VERSION,
    proposal: 1,
    installedAt: "2026-11-06T13:00:00.000Z",
    sequence: Math.max(...phases.map((p) => Number(p.id.slice(1)))),
    ...draft(phases),
    ...overrides,
  };
}
