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
  objectiveDir,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  objectiveSessions,
  recordedAgents,
} from "../../../src/workflows/orca/sessions.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import { spawnScripted } from "../../core/subagents/fixtures/children.ts";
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
    // A title the discussion rewrote first: the idea is what is researched.
    updateObjective(s.repo, s.objective.key, { title: "Backoff" });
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
      web: true,
    });
    const cwd = request.options.cwd as string;
    expect(path.basename(cwd)).toMatch(/^orca\.\.research-snapshot-/);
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
  it("launches nothing for an objective whose records cannot all be read", async () => {
    const agent = vi.fn<StageRunner>(async () => answer as never);
    const s = await setup(agent as StageRunner);
    const journalFile = path.join(
      objectiveDir(s.repo, s.objective.key),
      "journal.jsonl",
    );
    fs.appendFileSync(
      journalFile,
      '{"version":1,"at":"x","type":"updated","data":{}}\n',
    );
    const was = fs.readFileSync(journalFile, "utf8");
    await expect(researchObjective(s.run, s.objective.key)).rejects.toThrow(
      "version 1 record",
    );
    await expect(
      investigateObjective(s.run, s.objective.key, {
        kind: "research",
        question: "Why?",
      }),
    ).rejects.toThrow("version 1 record");
    expect(agent).not.toHaveBeenCalled();
    expect(s.snapshots()).toEqual([]);
    expect(fs.readFileSync(journalFile, "utf8")).toBe(was);
  });
  it("records a failure, keeps the snapshot, and never researches again", async () => {
    const agent = vi.fn<StageRunner>(async () => {
      throw new Error("agent crashed");
    });
    const s = await setup(agent as StageRunner);
    const { research } = await researchObjective(s.run, s.objective.key);
    expect(research.status).toBe("failed");
    expect(research.detail).toMatch(
      /^Research unavailable: agent crashed; the snapshot is kept at .*orca\.\.research-snapshot-/,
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

describe("an objective's agents outside a workflow", () => {
  /** A stage runner that really spawns, on an adapter that answers at once. */
  function spawning(logRoot: string, value: unknown) {
    const spawned: string[] = [];
    const web: unknown[] = [];
    const agent: StageRunner = async (request) => {
      const handle = spawnScripted(
        {
          cwd: request.options.cwd ?? "/",
          logRoot,
          recording: "main-1",
        },
        { name: request.stage, description: "", systemPrompt: "" },
        {
          ...request.options,
          prompt: request.prompt,
          outputSchema: request.schema,
        },
        { value },
      );
      web.push(request.options.web);
      spawned.push(handle.id);
      const result = await handle.wait();
      if (result.status !== "completed") throw new Error(result.errorMessage);
      return result.value as never;
    };
    return { agent, spawned, web };
  }

  it("journals each spawn to the objective as a reference to its session", async () => {
    const s = await setup(async () => answer as never);
    const logRoot = path.join(s.repo.commonDir, "orca", "logs");
    const research = spawning(logRoot, answer);
    await researchObjective(
      { ...s.run, agent: research.agent },
      s.objective.key,
    );
    const audit = spawning(logRoot, findings);
    await investigateObjective(
      { ...s.run, agent: audit.agent },
      s.objective.key,
      { kind: "audit", question: "Is the plan sound?" },
    );
    expect(
      journalEvents(s.repo, s.objective.key)
        .filter((e) => e.type === "agent")
        .map((e) => e.data),
    ).toEqual([
      { sessionId: research.spawned[0], name: "research", stage: "research" },
      {
        sessionId: audit.spawned[0],
        name: "plan-review",
        stage: "plan-review",
      },
    ]);
    expect(objectiveSessions(s.repo, s.objective.key)).toEqual([
      research.spawned[0],
      audit.spawned[0],
    ]);
    // Research may look beyond the repository; an audit judges what is here.
    expect(research.web).toEqual([true]);
    expect(audit.web).toEqual([undefined]);
    // The recordings are in the log root and nowhere under the objective,
    // and say whose child they are and what they worked for.
    expect(
      fs.existsSync(path.join(objectiveDir(s.repo, s.objective.key), "agents")),
    ).toBe(false);
    expect(
      recordedAgents(logRoot, objectiveSessions(s.repo, s.objective.key)),
    ).toMatchObject([
      {
        id: audit.spawned[0],
        status: "completed",
        parent: "main-1",
        objective: s.objective.key,
      },
      {
        id: research.spawned[0],
        status: "completed",
        parent: "main-1",
        objective: s.objective.key,
        workflow: { runId: s.objective.key, phase: "research" },
      },
    ]);
  });

  it("names the caller's attempt and phase, and leaves the reference to its workflow's journal", async () => {
    const s = await setup(async () => answer as never);
    const logRoot = path.join(s.repo.commonDir, "orca", "logs");
    const research = spawning(logRoot, answer);
    await researchObjective(
      {
        ...s.run,
        agent: research.agent,
        attempt: { id: "attempt-1", phase: "P1" },
      },
      s.objective.key,
    );
    expect(research.spawned).toHaveLength(1);
    // The recording names what the caller works for; the loop's suite runs
    // one inside a real workflow, whose journal then refers to it.
    expect(recordedAgents(logRoot, research.spawned)).toMatchObject([
      { objective: s.objective.key, attempt: "attempt-1", phase: "P1" },
    ]);
    expect(
      journalEvents(s.repo, s.objective.key).filter((e) => e.type === "agent"),
    ).toEqual([]);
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
    expect(agent.mock.calls[1][0].stage).toBe("plan-review");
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
