import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import { VERIFY_RULED } from "../../../src/workflows/orca/objective.ts";
import {
  interviewBrief,
  interviewInstructions,
  interviewMessage,
} from "../../../src/workflows/orca/objective-interview.ts";
import {
  archiveObjective,
  createObjective,
  executorLock,
  installPlan,
  saveDecision,
  saveProposal,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";
import { BASE, draft, phase, SHA } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const KEY = "20261106-120000-two-files";
function created(): Repository {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-interview-")),
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = {
    commonDir: path.join(root, ".bare"),
    root,
    storage: path.join(root, ".orca", "pi"),
  };
  createObjective(repo, {
    slug: "two-files",
    title: "Two files",
    idea: "Two files, please",
    base: { ref: "main", commit: BASE },
    worktree: path.join(root, "orca-two-files"),
    now: new Date("2026-11-06T12:00:00Z"),
  });
  return repo;
}
/** A spec worth interviewing: an outcome, a requirement, a design point. */
function drafted(repo: Repository) {
  updateObjective(repo, KEY, {
    outcome: "Two files exist",
    requirements: [{ id: "R1", text: "a.txt exists" }],
    design: [{ id: "G1", title: "Own name", text: "Each file names itself" }],
  });
}
/** A two-phase plan installed over the draft, the first phase citing G1. */
function planned(repo: Repository) {
  drafted(repo);
  saveProposal(repo, KEY, {
    ...draft([
      phase(1, { design: ["G1"] }),
      phase(2, { dependencies: ["P1"], requirements: ["R1"] }),
    ]),
    constraints: [],
    direction: [],
  });
  installPlan(repo, KEY, 1);
}

describe("the spec interview", () => {
  it("starts from the spec as it stands, the idea, the open decisions and the phases still to build", () => {
    const repo = created();
    planned(repo);
    saveDecision(repo, KEY, {
      question: "Which line ending?",
      state: "open",
      source: "discussion",
      options: ["LF", "CRLF"],
    });
    saveDecision(repo, KEY, {
      question: "Tabs?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "No",
      why: "The repository uses spaces",
    });
    // A ruling on a failed final acceptance is about a delivery, not the
    // spec: the interview is not handed it.
    saveDecision(repo, KEY, {
      question: "Accept without R1?",
      state: "decided",
      source: "final acceptance after P2",
      options: [],
      decision: "Accept",
      why: VERIFY_RULED,
    });
    saveDecision(repo, KEY, {
      question: "Windows?",
      state: "deferred",
      source: "discussion",
      options: [],
      why: "Later",
    });
    updatePhase(repo, KEY, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    updatePhase(repo, KEY, "P1", { state: "done", commit: SHA });
    const brief = interviewBrief(repo, KEY);
    expect(brief).toMatchObject({
      objective: KEY,
      section: "all",
      idea: "Two files, please",
      // Where its code is read, wherever the session stands.
      worktree: path.join(repo.root, "orca-two-files"),
      branch: "feature/two-files",
      spec: {
        outcome: "Two files exist",
        requirements: [{ id: "R1", text: "a.txt exists" }],
        nonGoals: [],
        constraints: [],
        design: [
          { id: "G1", title: "Own name", text: "Each file names itself" },
        ],
      },
      open: [{ id: "D1", question: "Which line ending?" }],
      // What the spec must agree with, and what is never asked again.
      settled: [
        {
          id: "D2",
          state: "decided",
          question: "Tabs?",
          decision: "No",
          why: "The repository uses spaces",
        },
        {
          id: "D4",
          state: "deferred",
          question: "Windows?",
          why: "Later",
        },
      ],
    });
    // Only what a change could still disturb: the done phase is not listed.
    expect(brief.phases.map((p) => [p.id, p.state])).toEqual([
      ["P2", "pending"],
    ]);
    // One section, or one design point.
    expect(interviewBrief(repo, KEY, "non-goals").section).toBe("non-goals");
    expect(interviewBrief(repo, KEY, "G1").section).toBe("G1");
    const message = interviewMessage(brief);
    expect(message.startsWith(interviewInstructions())).toBe(true);
    expect(JSON.parse(message.split("## Interview data\n\n")[1])).toEqual(
      brief,
    );
  });

  it("is refused while a phase is being built, before an outcome is written, for an unknown section and once archived", () => {
    const repo = created();
    expect(() => interviewBrief(repo, KEY)).toThrow(
      "There is no draft to interview: the outcome is not written yet",
    );
    planned(repo);
    expect(() => interviewBrief(repo, KEY, "direction")).toThrow(
      "Unknown section direction: one of outcome, requirements, non-goals, constraints, design, decisions, or a design point (G1)",
    );
    expect(() => interviewBrief(repo, KEY, "G9")).toThrow("Unknown section G9");
    updatePhase(repo, KEY, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    expect(() => interviewBrief(repo, KEY)).toThrow(
      "P1 is being built against the spec; interview once it is done or blocked",
    );
    // Blocked, it waits on a decision: exactly what an interview settles.
    saveDecision(repo, KEY, {
      question: "Which?",
      state: "open",
      source: "P1",
      options: [],
    });
    updatePhase(repo, KEY, "P1", { state: "blocked", blockedOn: "D1" });
    expect(interviewBrief(repo, KEY).phases.map((p) => p.state)).toEqual([
      "blocked",
      "pending",
    ]);
    // A loop holding the objective judges the spec as it stood, with no
    // phase active: final acceptance.
    const loop = acquireOwnership(executorLock(repo, KEY));
    expect(() => interviewBrief(repo, KEY)).toThrow(
      "A build is running against the spec; interview once it has stopped",
    );
    loop.release();
    expect(interviewBrief(repo, KEY).objective).toBe(KEY);
    archiveObjective(repo, KEY, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    expect(() => interviewBrief(repo, KEY)).toThrow("is archived");
  });
});
