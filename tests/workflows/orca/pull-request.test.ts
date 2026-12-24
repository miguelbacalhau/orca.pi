import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { PullRequestAnswer } from "../../../src/session/github/api.ts";
import { intentDigest } from "../../../src/workflows/orca/objective.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  installPlan,
  loadPlan,
  loadRecords,
  loadReport,
  objectiveDir,
  saveDecision,
  saveProposal,
  saveReport,
  settleFinalAcceptance,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { orcaPullRequestContext } from "../../../src/workflows/orca/pull-request.ts";
import { commitFile, exec, git } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The context a provider answered, failing on a refusal. */
function document(answer: PullRequestAnswer | undefined) {
  if (answer && "refusal" in answer)
    throw new Error(`Refused: ${answer.refusal}`);
  return answer;
}

describe("orcaPullRequestContext", () => {
  it("drafts an objective's branch from its outcome, decided decisions and report, only once every phase is done", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const ctx = { cwd: f.bare.main } as ExtensionContext;
    const provider = orcaPullRequestContext(exec as ExtensionAPI);
    const objective = await createObjectiveWorktree(exec, f.repo, {
      idea: "Ship it",
      base: "main",
      cwd: f.bare.main,
    });
    const key = objective.key;
    const refusal = async () => {
      const answer = await provider(ctx, "feature/ship-it");
      return answer && "refusal" in answer ? answer.refusal : undefined;
    };
    expect(await refusal()).toBe(
      "objective Ship it has no plan installed; nothing on feature/ship-it is built yet",
    );
    updateObjective(f.repo, key, {
      outcome: "Two files ship",
      requirements: [
        { id: "R1", text: "a" },
        { id: "R2", text: "b" },
      ],
    });
    saveDecision(f.repo, key, {
      question: "Which line ending?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "LF",
      why: "The repository uses LF",
    });
    saveDecision(f.repo, key, {
      question: "Later?",
      state: "deferred",
      source: "discussion",
      options: [],
    });
    saveProposal(f.repo, key, {
      ...draft([phase(1), phase(2), phase(3, { requirements: ["R1"] })]),
      constraints: [],
    });
    installPlan(f.repo, key, 1);
    const commit = commitFile(objective.worktree, "a.txt", "a\n");
    updatePhase(f.repo, key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    updatePhase(f.repo, key, "P1", { state: "done", commit });
    updatePhase(f.repo, key, "P2", {
      state: "active",
      executor: { kind: "loop" },
    });
    updatePhase(f.repo, key, "P3", {
      state: "active",
      executor: { kind: "loop" },
    });
    updatePhase(f.repo, key, "P3", { state: "blocked", blockedOn: "D2" });
    expect(await refusal()).toBe(
      "objective Ship it is not finished: P2 active, P3 blocked on D2. Finish it first with /obj start.",
    );
    updatePhase(f.repo, key, "P2", { state: "pending" });
    expect(await refusal()).toContain("P2 pending, P3 blocked on D2");

    const plan = loadPlan(f.repo, key);
    if (!plan) throw new Error("No plan");
    fs.writeFileSync(
      path.join(objectiveDir(f.repo, key), "plan.json"),
      JSON.stringify({
        ...plan,
        phases: plan.phases.map((p) => ({
          ...p,
          state: "done",
          commit,
          blockedOn: undefined,
        })),
      }),
    );
    saveReport(f.repo, key, {
      ...loadReport(f.repo, key),
      phases: [
        {
          id: "P1",
          executor: { kind: "loop" },
          commit,
          decisions: ["D1"],
          rounds: 1,
          repairs: 0,
          declines: [],
          unresolved: [],
          checks: [{ id: "test", passed: true }],
        },
      ],
    });
    saveDecision(f.repo, key, {
      question: "Final newline?",
      state: "decided",
      source: "P1 (question)",
      options: [],
      decision: "None",
      own: { by: "agent", behavior: true, instead: [], commit },
    });
    const context = document(await provider(ctx, "feature/ship-it"));
    // Listed with the others: "decided for you" is said to the user alone.
    expect(context?.markdown).toContain("Final newline? → None");
    expect(context?.markdown).not.toContain("Decided for you");
    expect(context?.label).toBe("Orca objective Ship it");
    expect(context?.markdown).toContain("## Outcome\n\nTwo files ship");
    expect(context?.markdown).toContain(
      "## Decided decisions\n\n- D1: Which line ending? → LF (The repository uses LF)",
    );
    expect(context?.markdown).not.toContain("Later?");
    expect(context?.markdown).toContain(
      "## Report: Ship it\n\n## Delivery\n\nDeliverable `feature/ship-it`: pending",
    );
    expect(context?.markdown).toContain("### P1 Create a (loop)\n");

    // The verdict is of the records as they are once Git has answered: a
    // pass of the design as it was is no pass once the design is edited
    // while the tip is read.
    const records = loadRecords(f.repo, key);
    settleFinalAcceptance(
      f.repo,
      key,
      commit,
      true,
      intentDigest(records.objective, records.decisions),
    );
    const verdictOf = async (api: ExtensionAPI) => {
      const answer = await orcaPullRequestContext(api)(ctx, "feature/ship-it");
      return answer && "delivery" in answer
        ? answer.delivery?.verdict
        : undefined;
    };
    expect(await verdictOf(exec as ExtensionAPI)).toBe("verified");
    // Another tip was judged by nobody, in the document either.
    git(objective.worktree, "commit", "--amend", "-m", "feat: reworded");
    expect(await verdictOf(exec as ExtensionAPI)).toBe("stale");
    expect(
      document(await provider(ctx, "feature/ship-it"))?.markdown,
    ).toContain("Deliverable `feature/ship-it`: stale");
    git(objective.worktree, "reset", "--hard", commit);
    let edited = false;
    const racing = {
      exec: (...args: Parameters<typeof exec.exec>) => {
        if (!edited && args[1]?.[0] === "status") {
          edited = true;
          updateObjective(f.repo, key, {
            design: [{ id: "G1", title: "Endings", text: "CRLF now" }],
          });
        }
        return exec.exec(...args);
      },
    } as ExtensionAPI;
    expect(await verdictOf(racing)).toBe("pending");
    expect(edited).toBe(true);

    // Every record is read before publication, not only those the document
    // shows: an unreadable research pass or proposal refuses it.
    const refusedBy = async (name: string, text: string) => {
      const target = path.join(objectiveDir(f.repo, key), name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
      expect(await refusal()).toMatch(
        /^Cannot establish objective delivery: .* is a version 1 record/,
      );
      fs.rmSync(target);
    };
    await refusedBy(
      "research.json",
      JSON.stringify({
        version: 1,
        at: "x",
        status: "failed",
        commit,
        detail: "x",
      }),
    );
    await refusedBy(
      "plan/proposed-2.json",
      JSON.stringify({
        ...JSON.parse(
          fs.readFileSync(
            path.join(objectiveDir(f.repo, key), "plan", "proposed-1.json"),
            "utf8",
          ),
        ),
        version: 1,
        number: 2,
      }),
    );
    expect(await refusal()).toBeUndefined();

    // An archived objective no longer answers for its branch.
    archiveObjective(f.repo, key, {
      outcome: "landed",
      at: "2026-11-07T00:00:00Z",
    });
    expect(await provider(ctx, "feature/ship-it")).toBeUndefined();
  });
  it("refuses a branch whose objective is of another version, and lets every other branch through", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const ctx = { cwd: f.bare.main } as ExtensionContext;
    const provider = orcaPullRequestContext(exec as ExtensionAPI);
    const objective = await createObjectiveWorktree(exec, f.repo, {
      idea: "Ship it",
      base: "main",
      cwd: f.bare.main,
    });
    const file = path.join(
      objectiveDir(f.repo, objective.key),
      "objective.json",
    );
    const old = { ...objective, version: 1 };
    fs.writeFileSync(file, JSON.stringify(old));
    // Its delivery cannot be established: publication is refused, not waved through.
    const answer = await provider(ctx, "feature/ship-it");
    expect(answer && "refusal" in answer ? answer.refusal : undefined).toMatch(
      /^Cannot establish objective delivery: .*objective\.json is a version 1 record; this Orca reads version 5 only and does not migrate/,
    );
    // An unrelated branch is not Orca's to gate, whatever else is stored.
    expect(await provider(ctx, "feature/other")).toBeUndefined();
    expect(await provider(ctx, "main")).toBeUndefined();
    // Labeled this version in a shape it is not, or not JSON at all: it
    // still owns its branch, and still refuses.
    const { idea: _idea, design: _design, ...rest } = objective;
    for (const text of [
      JSON.stringify({ ...rest, direction: ["Keep it small"] }),
      "{",
    ]) {
      fs.writeFileSync(file, text);
      const unreadable = await provider(ctx, "feature/ship-it");
      expect(
        unreadable && "refusal" in unreadable ? unreadable.refusal : undefined,
      ).toMatch(/^Cannot establish objective delivery: Corrupt or unreadable/);
      expect(await provider(ctx, "feature/other")).toBeUndefined();
    }
    // Archived, it no longer answers for its branch.
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...old,
        archive: { outcome: "landed", at: "2026-11-07T00:00:00Z" },
      }),
    );
    expect(await provider(ctx, "feature/ship-it")).toBeUndefined();
  });
});
