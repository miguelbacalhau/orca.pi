import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../../../src/core/execution/api.ts";
import { VERSION } from "../../../src/workflows/orca/contracts.ts";
import { loopDir } from "../../../src/workflows/orca/loop.ts";
import type {
  Decision,
  InstalledPlan,
  Objective,
  Phase,
  PlanDraft,
} from "../../../src/workflows/orca/objective.ts";
import { citedDigests } from "../../../src/workflows/orca/objective.ts";
import {
  installApproved,
  type PlanningGate,
  planObjective,
  waitingPlan,
} from "../../../src/workflows/orca/objective-planning.ts";
import {
  createObjective,
  installPlan,
  journalPosition,
  saveDecision,
  saveProposal,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { objectiveSignature } from "../../../src/workflows/orca/objective-view.ts";
import {
  clearSelection,
  selectObjective,
} from "../../../src/workflows/orca/selection.ts";
import { objectiveSpawns } from "../../../src/workflows/orca/sessions.ts";
import { repository } from "../../../src/workflows/orca/store.ts";

export const BASE = "a".repeat(40);
export const SHA = "b".repeat(40);

/** An objective with two requirements and one constraint, past the discussion. */
export function objective(overrides: Partial<Objective> = {}): Objective {
  return {
    version: VERSION,
    key: "20261106-120000-two-files",
    slug: "two-files",
    title: "Two files",
    idea: "Two files, please",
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
    design: [
      {
        id: "G1",
        title: "Own name",
        text: "Write each file's own name into it",
      },
    ],
    requirementSequence: 2,
    constraintSequence: 1,
    designSequence: 1,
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
    design: [],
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
/** Plans objective `key` through `gate`, and approves the plan with `words`. */
export async function planApproved(
  gate: PlanningGate,
  key: string,
  words = "go",
) {
  const outcome = await planObjective(gate, key);
  if (outcome.status !== "presented")
    throw new Error(`Not presented: ${outcome.status}`);
  return {
    ...outcome,
    ...(await approvePlan(gate, key, words)),
  };
}
/** What the user orders now, in a message of its own. */
export const ordering = (
  repo: PlanningGate["repo"],
  key: string,
  words = "go",
) => ({ words, message: randomUUID(), at: journalPosition(repo, key) });
/** Approves the plan that waits, as the user does with `words`. */
export function approvePlan(
  { exec, repo }: Pick<PlanningGate, "exec" | "repo">,
  key: string,
  words = "go",
) {
  const waits = waitingPlan(repo, key);
  if (!waits) throw new Error("No plan waits");
  return installApproved(
    exec,
    repo,
    key,
    waits.question,
    ordering(repo, key, words),
  );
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
    // Planned against the fixture objective's design.
    designDigests: Object.fromEntries(
      phases.map((p) => [p.id, citedDigests(p, objective().design)]),
    ),
    ...draft(phases),
    ...overrides,
  };
}

/**
 * The two-files objective, in the repository `cwd` is in, loaded by this
 * session with a loop building P1: what a suite above the workflow needs to
 * read the objective through `api.ts`, written by the workflow's own stores.
 * `unload` forgets the selection.
 */
export async function loadedObjectiveBuilding(exec: Exec, cwd: string) {
  const repo = await repository(exec, cwd);
  const { key } = createObjective(repo, {
    slug: "two-files",
    title: "Two files",
    idea: "Two files, please",
    base: { ref: "main", commit: BASE },
    worktree: cwd,
    now: new Date("2026-11-06T12:00:00.000Z"),
  });
  updateObjective(repo, key, {
    requirements: [
      { id: "R1", text: "Deliver a.txt" },
      { id: "R2", text: "Deliver b.txt" },
    ],
    constraints: [{ id: "C1", text: "Write nothing else" }],
  });
  saveDecision(repo, key, {
    question: "Which line ending?",
    state: "decided",
    source: "discussion",
    options: [],
    decision: "LF",
  });
  installPlan(repo, key, saveProposal(repo, key, draft()).number);
  updatePhase(repo, key, "P1", { state: "active", executor: { kind: "loop" } });
  selectObjective(repo, key);
  return {
    repo,
    key,
    /** The discussion spawned the session `sessionId`. */
    discussed(sessionId: string, name: string): void {
      objectiveSpawns(repo, key, name).onSpawn({ id: sessionId } as never, {
        name,
        description: "",
        systemPrompt: "",
      });
    },
    /** A workflow journal of P1's attempt `attempt`, referring to `sessions`. */
    attemptJournal(attempt: string, name: string, sessions: string[]): void {
      const dir = path.join(loopDir(repo, key), "P1", attempt, "workflow");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${name}.jsonl`),
        sessions
          .map(
            (sessionId) =>
              `${JSON.stringify({ type: "agent", at: "2026-11-06T12:00:00.000Z", phase: "workflow", name: "x", sessionId })}\n`,
          )
          .join(""),
      );
    },
    /** What the surfaces watch to know the objective changed. */
    signature: () => objectiveSignature(repo, [key]),
    unload: clearSelection,
  };
}

/** How a session file of Pi's begins. */
export const SESSION_HEAD = `${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-11-06T12:00:00.000Z", cwd: "/w" })}\n`;

/**
 * A conversation of objective `key` under the log root `logs`, begun at
 * `time`, as Pi makes one: its header and nothing else. Returns its file.
 */
export function conversationAt(
  logs: string,
  key: string,
  time = "20261106-120000",
): string {
  const file = path.join(logs, `${key}-${time}.jsonl`);
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(file, SESSION_HEAD);
  return file;
}
