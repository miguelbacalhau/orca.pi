import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { PullRequestAnswer } from "../../../src/session/github/api.ts";
import type { Report } from "../../../src/workflows/orca/controller.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  installPlan,
  loadPlan,
  loadReport,
  objectiveDir,
  saveDecision,
  saveProposal,
  saveReport,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { orcaPullRequestContext } from "../../../src/workflows/orca/pull-request.ts";
import {
  archiveRun,
  briefDigest,
  event,
  launchPreparation,
  savePreparation,
  writeJson,
} from "../../../src/workflows/orca/store.ts";
import { commitFile, exec } from "../../core/worktree/fixture.ts";
import { content, fixture, options } from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function report(runId: string, commit: string): Report {
  return {
    version: 1,
    runId,
    status: "complete",
    commit,
    branch: "feature/two-files",
    branchVerified: true,
    coverage: [{ briefId: "R1", met: true, evidence: "a.txt exists" }],
    items: [{ id: "item-1", status: "complete", detail: "wrote a.txt" }],
    blockers: [],
    retained: [],
    evidence: "checks passed",
    findings: [],
    deviations: [],
    cleanupErrors: [],
    usage: "unavailable",
  };
}

/** The context a provider answered, failing on a refusal. */
function document(answer: PullRequestAnswer | undefined) {
  if (answer && "refusal" in answer)
    throw new Error(`Refused: ${answer.refusal}`);
  return answer;
}
const label = (answer: PullRequestAnswer | undefined) =>
  document(answer)?.label;

describe("orcaPullRequestContext", () => {
  it("renders the report of the run that targets the branch, with nothing selected", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const ctx = { cwd: f.bare.main } as ExtensionContext;
    const provider = orcaPullRequestContext(exec as ExtensionAPI);

    // The run has not produced a report yet: git alone.
    expect(await provider(ctx, "feature/two-files")).toBeUndefined();

    writeJson(
      path.join(f.manifest.directory, "report.json"),
      report(f.manifest.id, f.manifest.baseCommit),
    );
    const context = document(await provider(ctx, "feature/two-files"));
    expect(context?.label).toBe("Orca run report for Two files");
    expect(context?.markdown).toContain("# Orca complete");
    expect(context?.markdown).toContain("R1: met — a.txt exists");
    expect(context?.markdown).toContain("## Usage");
    expect(context?.markdown).toContain("Unreported attempts: 0");

    // No run targets another branch.
    expect(await provider(ctx, "feature/other")).toBeUndefined();

    // The newest reported run for the branch wins; an archived one is ignored.
    const prep = savePreparation(f.repo, { ...content, title: "Second" });
    const second = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(prep),
      options(),
      f.manifest.baseCommit,
    );
    expect(label(await provider(ctx, "feature/two-files"))).toBe(
      "Orca run report for Two files",
    );
    writeJson(
      path.join(second.directory, "report.json"),
      report(second.id, second.baseCommit),
    );
    expect(label(await provider(ctx, "feature/two-files"))).toBe(
      "Orca run report for Second",
    );
    event(second.directory, "drained", { owner: "none", result: "completed" });
    archiveRun(second);
    expect(label(await provider(ctx, "feature/two-files"))).toBe(
      "Orca run report for Two files",
    );
  });

  it("skips a candidate whose report or records do not read for the next one", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const ctx = { cwd: f.bare.main } as ExtensionContext;
    const provider = orcaPullRequestContext(exec as ExtensionAPI);
    writeJson(
      path.join(f.manifest.directory, "report.json"),
      report(f.manifest.id, f.manifest.baseCommit),
    );
    const prep = savePreparation(f.repo, { ...content, title: "Second" });
    const second = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(prep),
      options(),
      f.manifest.baseCommit,
    );
    fs.writeFileSync(path.join(second.directory, "report.json"), "{");
    expect(label(await provider(ctx, "feature/two-files"))).toBe(
      "Orca run report for Two files",
    );
    // A broken run is never a candidate, and does not hide the others.
    writeJson(
      path.join(second.directory, "report.json"),
      report(second.id, second.baseCommit),
    );
    fs.writeFileSync(path.join(second.directory, "events.jsonl"), "{\n");
    expect(label(await provider(ctx, "feature/two-files"))).toBe(
      "Orca run report for Two files",
    );
  });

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
      executor: { kind: "run", run: `${key}-R1` },
    });
    updatePhase(f.repo, key, "P3", {
      state: "active",
      executor: { kind: "loop" },
    });
    updatePhase(f.repo, key, "P3", { state: "blocked", blockedOn: "D2" });
    expect(await refusal()).toBe(
      "objective Ship it is not finished: P2 active, P3 blocked on D2. Build or replan it first (/orca loop, /orca run, /orca plan).",
    );
    updatePhase(f.repo, key, "P2", { state: "pending" });
    expect(await refusal()).toContain("P2 pending, P3 blocked on D2");

    // Every phase done: the document, not the legacy run on another branch.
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
    const context = document(await provider(ctx, "feature/ship-it"));
    expect(context?.label).toBe("Orca objective Ship it");
    expect(context?.markdown).toContain("## Outcome\n\nTwo files ship");
    expect(context?.markdown).toContain(
      "## Decided decisions\n\n- D1: Which line ending? → LF (The repository uses LF)",
    );
    expect(context?.markdown).not.toContain("Later?");
    expect(context?.markdown).toContain(
      "## Report: Ship it\n\nDeliverable `feature/ship-it`: verified",
    );
    expect(context?.markdown).toContain("### P1 Create a (loop)");

    // An archived objective no longer answers for its branch.
    archiveObjective(f.repo, key, {
      outcome: "landed",
      at: "2026-11-07T00:00:00Z",
    });
    expect(await provider(ctx, "feature/ship-it")).toBeUndefined();
  });
});
