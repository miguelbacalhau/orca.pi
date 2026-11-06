import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionScope } from "../../../src/core/execution/api.ts";
import {
  investigateObjective,
  researchObjective,
  type SnapshotAgent,
} from "../../../src/workflows/orca/objective-research.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  journalEvents,
  loadInvestigations,
  loadResearch,
} from "../../../src/workflows/orca/objective-store.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import { commitFile, exec } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const answer = {
  currentBehavior: "Current behavior",
  decisions: [],
  tensions: ["A tension"],
  unknowns: [],
};
const findings = {
  explanation: "Because",
  evidence: ["file.ts:1"],
  solutions: [{ correction: "Do this", tradeoffs: "None" }],
  recommendation: "Do this",
  unknowns: [],
};
async function setup(agent: StageRunner) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const objective = await createObjectiveWorktree(exec, f.repo, {
    idea: "Add retry backoff",
    base: "main",
    cwd: f.bare.main,
  });
  const run: SnapshotAgent = {
    exec,
    ctx: f.ctx,
    repo: f.repo,
    agent,
    scopes: new Set<ExecutionScope>(),
  };
  const snapshots = () =>
    fs.readdirSync(f.repo.root).filter((name) => name.includes("snapshot"));
  return { ...f, objective, run, snapshots };
}

describe("researchObjective", () => {
  it("researches the idea once, at the base commit, in a snapshot it removes", async () => {
    const agent = vi.fn<StageRunner>(async () => answer as never);
    const s = await setup(agent as StageRunner);
    commitFile(s.objective.worktree, "later.txt", "later\n");
    const first = await researchObjective(s.run, s.objective.key);
    expect(first.restored).toBe(false);
    expect(first.research).toMatchObject({
      status: "completed",
      commit: s.objective.base.commit,
      detail: JSON.stringify(answer),
    });
    const request = agent.mock.calls[0][0];
    expect(request.stage).toBe("research");
    expect(request.prompt).toBe("Add retry backoff");
    expect(request.options).toMatchObject({
      model: "fake/model",
      noExtensions: true,
      tools: ["read", "grep", "find", "ls"],
    });
    const cwd = request.options.cwd as string;
    expect(path.basename(cwd)).toMatch(/^orca-research-snapshot-/);
    expect(s.snapshots()).toEqual([]);
    expect(s.run.scopes.size).toBe(0);
    const again = await researchObjective(s.run, s.objective.key);
    expect(again).toEqual({ research: first.research, restored: true });
    expect(agent).toHaveBeenCalledOnce();
    expect(
      journalEvents(s.repo, s.objective.key).filter(
        (e) => e.type === "researched",
      ),
    ).toHaveLength(1);
  });
  it("records a failure, keeps the snapshot, and never researches again", async () => {
    const agent = vi.fn<StageRunner>(async () => {
      throw new Error("agent crashed");
    });
    const s = await setup(agent as StageRunner);
    const { research } = await researchObjective(s.run, s.objective.key);
    expect(research.status).toBe("failed");
    expect(research.detail).toMatch(
      /^Research unavailable: agent crashed; the snapshot is kept at .*orca-research-snapshot-/,
    );
    expect(s.snapshots()).toHaveLength(1);
    expect(loadResearch(s.repo, s.objective.key)).toEqual(research);
    await researchObjective(s.run, s.objective.key);
    expect(agent).toHaveBeenCalledOnce();
  });
  it("tells the agent about a failed snapshot provisioning", async () => {
    const agent = vi.fn<StageRunner>(async () => answer as never);
    const s = await setup(agent as StageRunner);
    fs.mkdirSync(path.join(s.repo.root, ".orca"), { recursive: true });
    fs.writeFileSync(path.join(s.repo.root, ".orca", "setup"), "exit 4\n");
    await researchObjective(s.run, s.objective.key);
    expect(agent.mock.calls[0][0].prompt).toMatch(
      /^Add retry backoff\n\nProvisioning: FAILED \(rc 4\)/,
    );
  });
});

describe("investigateObjective", () => {
  it("investigates at the objective branch's tip and saves the findings", async () => {
    const agent = vi.fn<StageRunner>(async () => findings as never);
    const s = await setup(agent as StageRunner);
    const tip = commitFile(s.objective.worktree, "later.txt", "later\n");
    const record = await investigateObjective(s.run, s.objective.key, {
      kind: "research",
      question: "Where are retries handled?",
    });
    expect(record).toMatchObject({
      number: 1,
      kind: "research",
      question: "Where are retries handled?",
      commit: tip,
      status: "completed",
      findings,
    });
    const request = agent.mock.calls[0][0];
    expect(request.stage).toBe("research");
    const cwd = request.options.cwd as string;
    expect(JSON.parse(request.prompt)).toMatchObject({
      question: "Where are retries handled?",
      context: { objective: { key: s.objective.key }, plan: null },
    });
    expect(s.snapshots()).toEqual([]);
    expect(fs.existsSync(cwd)).toBe(false);
    const audit = await investigateObjective(s.run, s.objective.key, {
      kind: "audit",
      question: "Does the plan cover R1?",
    });
    expect(agent.mock.calls[1][0].stage).toBe("reconcile");
    expect(audit.number).toBe(2);
    expect(
      loadInvestigations(s.repo, s.objective.key).map((i) => i.number),
    ).toEqual([1, 2]);
  });
  it("saves a failure, and refuses an empty question or an archived objective", async () => {
    const s = await setup(async () => ({ wrong: true }) as never);
    const failed = await investigateObjective(s.run, s.objective.key, {
      kind: "research",
      question: "Why?",
    });
    expect(failed.status).toBe("failed");
    await expect(
      investigateObjective(s.run, s.objective.key, {
        kind: "research",
        question: "  ",
      }),
    ).rejects.toThrow("question is required");
    archiveObjective(s.repo, s.objective.key, {
      outcome: "set-aside",
      at: "now",
    });
    await expect(
      investigateObjective(s.run, s.objective.key, {
        kind: "research",
        question: "Why?",
      }),
    ).rejects.toThrow("archived");
    // An answer that fails validation came back: its snapshot is gone.
    expect(s.snapshots()).toEqual([]);
  });
});
