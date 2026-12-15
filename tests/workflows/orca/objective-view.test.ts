import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireOwnership,
  type Exec,
} from "../../../src/core/execution/api.ts";
import { loopDir } from "../../../src/workflows/orca/loop.ts";
import {
  archiveObjective,
  createObjective,
  executorLock,
  installPlan,
  journal,
  objectiveDir,
  saveDecision,
  saveProposal,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  liveDigest,
  objectiveListing,
  objectiveSignal,
  objectiveSignature,
  objectiveView,
  phaseActivity,
  phaseRowMark,
  refreshObjectives,
  resetObjectives,
  spendDirs,
} from "../../../src/workflows/orca/objective-view.ts";
import { event, type Repository } from "../../../src/workflows/orca/store.ts";
import { BASE, draft, phase, SHA } from "./objective-fixture.ts";

/** Git is asked only once every phase is done; none of these get there. */
const exec = {
  exec: async () => {
    throw new Error("git was asked");
  },
} as unknown as Exec;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function repository(): Repository {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-view-"));
  roots.push(root);
  return {
    root,
    commonDir: path.join(root, ".bare"),
    storage: path.join(root, ".orca", "pi"),
  };
}
let clock = Date.parse("2026-11-06T12:00:00.000Z");
/** An objective past the discussion; with `plan`, P1 and P2 installed. */
function objective(repo: Repository, slug = "two-files", plan = true) {
  clock += 1000;
  const created = createObjective(repo, {
    slug,
    title: slug === "two-files" ? "Two files" : slug,
    base: { ref: "main", commit: BASE },
    worktree: path.join(repo.root, `orca-${slug}`),
    now: new Date(clock),
  });
  if (!plan) return created.key;
  updateObjective(repo, created.key, {
    requirements: [
      { id: "R1", text: "Deliver a.txt" },
      { id: "R2", text: "Deliver b.txt" },
    ],
    constraints: [{ id: "C1", text: "Write nothing else" }],
  });
  saveDecision(repo, created.key, {
    question: "Which line ending?",
    state: "decided",
    source: "discussion",
    options: [],
    decision: "LF",
  });
  installPlan(
    repo,
    created.key,
    saveProposal(repo, created.key, draft()).number,
  );
  return created.key;
}
const stage = (key: string, name: string) => ({
  type: "stage",
  data: { key, stage: name, cwd: "/w" },
});

describe("phase activity", () => {
  it("takes the phase's last stage and its highest review round, counted from 1", () => {
    const history = [
      stage("P1/plan", "plan"),
      stage("P1/implement", "implement"),
      stage("P2/implement", "implement"),
      stage("P1/review/round-0", "review"),
      stage("P1/repair/round-1", "repair"),
      stage("P1/review/round-1", "review"),
      { type: "review", data: { key: "P1" } },
      stage("P10/implement", "implement"),
    ];
    expect(phaseActivity(history, "P1")).toEqual({ stage: "review", round: 2 });
    expect(phaseActivity(history, "P2")).toEqual({ stage: "implement" });
    expect(phaseActivity(history, "P3")).toEqual({});
    // A run's conflict repair belongs to its phase.
    expect(
      phaseActivity([stage("P2-conflict-1/repair", "repair")], "P2"),
    ).toEqual({ stage: "repair" });
  });
});

describe("phase row marks", () => {
  it("draws each phase state, and what an active phase is doing", () => {
    expect(phaseRowMark(phase(1, { state: "done", commit: SHA }))).toBe(
      "✓ done bbbbbbb",
    );
    expect(phaseRowMark(phase(1))).toBe("◌ pending");
    expect(phaseRowMark(phase(1, { state: "blocked", blockedOn: "D7" }))).toBe(
      "✕ blocked on D7",
    );
    const run = phase(1, {
      state: "active",
      executor: { kind: "loop" },
    });
    expect(phaseRowMark(run, { stage: "implement", round: 2 })).toBe(
      "● implement · review r2 · loop",
    );
    const loop = phase(1, { state: "active", executor: { kind: "loop" } });
    expect(phaseRowMark(loop, { stage: "review", round: 2 })).toBe(
      "● review r2 · loop",
    );
    expect(phaseRowMark(loop)).toBe("● starting · loop");
    expect(phaseRowMark(loop, { stage: "review", round: 2 }, false)).toBe(
      "● interrupted · review r2 · loop",
    );
  });
});

describe("objective view", () => {
  it("shows a running loop's phase stage, its agents, and the objective worktree to switch to", async () => {
    const repo = repository();
    const key = objective(repo);
    updatePhase(repo, key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    const attempt = path.join(loopDir(repo, key), "P1", "1");
    event(attempt, "stage", {
      key: "P1/implement",
      stage: "implement",
      cwd: "/w",
    });
    event(attempt, "stage", {
      key: "P1/review/round-0",
      stage: "review",
      cwd: "/w",
    });
    const lock = acquireOwnership(executorLock(repo, key));
    try {
      const shown = await objectiveView(exec, repo, key);
      expect(shown).toMatchObject({
        title: "Two files",
        state: "active",
        branch: "feature/two-files",
        base: "main (aaaaaaa)",
        deliverable: "running",
        planned: true,
        open: [],
        executor: {
          kind: "loop",
          label: "loop",
          running: true,
          agents: path.join(attempt, "agents"),
        },
      });
      expect(shown.phases).toEqual([
        {
          id: "P1",
          title: "Create a",
          state: "active",
          dependencies: [],
          mark: "● review r1 · loop",
          worktree: path.join(repo.root, "orca-two-files"),
        },
        {
          id: "P2",
          title: "Create b",
          state: "pending",
          dependencies: [],
          mark: "◌ pending",
          worktree: path.join(repo.root, "orca-two-files"),
        },
      ]);
      expect(await liveDigest(exec, repo, key, { stopping: true })).toMatch(
        /\n {2}P1 Create a · ● review r1 · loop\n[\s\S]*\nExecutor: loop · running · stopping$/,
      );
    } finally {
      lock.release();
    }
    // Nobody holds the lock: the phase was interrupted.
    const after = await objectiveView(exec, repo, key);
    expect(after.executor).toMatchObject({ running: false });
    expect(after.phases[0]?.mark).toBe("● interrupted · review r1 · loop");
    expect(await liveDigest(exec, repo, key)).toContain(
      "Executor: loop · interrupted",
    );
  });

  it("names the loop's final acceptance as its executor while it holds the lock, and the open decisions", async () => {
    const repo = repository();
    const key = objective(repo);
    journal(repo, key, "executor-started", {
      executor: { kind: "loop" },
      phases: [],
    });
    const final = path.join(loopDir(repo, key), "final", "abc");
    fs.mkdirSync(path.join(final, "agents"), { recursive: true });
    saveDecision(repo, key, {
      question: "Cap the delay?",
      state: "open",
      source: "discussion",
      options: [],
    });
    expect((await objectiveView(exec, repo, key)).executor).toBeUndefined();
    const lock = acquireOwnership(executorLock(repo, key));
    try {
      const shown = await objectiveView(exec, repo, key);
      expect(shown.executor).toEqual({
        kind: "loop",
        label: "loop",
        running: true,
        agents: path.join(final, "agents"),
      });
      expect(shown.open).toEqual([{ id: "D2", question: "Cap the delay?" }]);
    } finally {
      lock.release();
    }
  });

  it("collects every directory the objective's agents wrote to, for its spend", () => {
    const repo = repository();
    const key = objective(repo);
    const dirs = [
      path.join(objectiveDir(repo, key), "agents"),
      path.join(loopDir(repo, key), "P1", "1", "agents"),
      path.join(loopDir(repo, key), "P1", "2", "agents"),
      path.join(loopDir(repo, key), "final", "abc", "agents"),
    ];
    for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
    expect(spendDirs(repo, key).sort()).toEqual([...dirs].sort());
  });
});

describe("objective listing", () => {
  it("groups the objectives by state, attention first, and counts the archived", async () => {
    const repo = repository();
    const ready = objective(repo, "ready-one");
    const discussing = objective(repo, "discussing-one", false);
    const archived = objective(repo, "archived-one", false);
    archiveObjective(repo, archived, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    expect(await objectiveListing(exec, repo, ready)).toEqual({
      groups: [
        {
          state: "discussing",
          objectives: [
            {
              key: discussing,
              title: "discussing-one",
              branch: "feature/discussing-one",
              progress: "no plan",
              loaded: false,
            },
          ],
        },
        {
          state: "ready",
          objectives: [
            {
              key: ready,
              title: "ready-one",
              branch: "feature/ready-one",
              progress: "0/2 phases done",
              loaded: true,
            },
          ],
        },
      ],
      archived: 1,
    });
  });
});

describe("objective signal", () => {
  it("publishes only when what the surfaces read changed", () => {
    const repo = repository();
    const key = objective(repo);
    resetObjectives();
    const seen: string[] = [];
    const stop = objectiveSignal.subscribe((value) => seen.push(value));
    try {
      refreshObjectives(repo, key);
      refreshObjectives(repo, key);
      expect(seen).toHaveLength(1);
      const before = objectiveSignature(repo, key);
      updatePhase(repo, key, "P1", {
        state: "active",
        executor: { kind: "loop" },
      });
      const active = objectiveSignature(repo, key);
      expect(active).not.toBe(before);
      // The active phase's attempt journal is watched too.
      event(path.join(loopDir(repo, key), "P1", "1"), "stage", {
        key: "P1/plan",
        stage: "plan",
        cwd: "/w",
      });
      expect(objectiveSignature(repo, key)).not.toBe(active);
      refreshObjectives(repo, key);
      expect(seen).toHaveLength(2);
      // So are its agents' recordings: a new one, and each append to one
      // that has not ended, which moves no directory's mtime.
      const agents = path.join(loopDir(repo, key), "P1", "1", "agents");
      fs.mkdirSync(agents, { recursive: true });
      const recording = path.join(
        agents,
        "20261106-120000-implement-abc123.jsonl",
      );
      const record = (type: string, more: object = {}) =>
        `${JSON.stringify({ seq: 0, at: "2026-11-06T12:00:00.000Z", type, ...more })}\n`;
      const idle = objectiveSignature(repo, key);
      fs.writeFileSync(
        recording,
        record("session.start", {
          id: "20261106-120000-implement-abc123",
          harness: "pi",
          agent: "implement",
          description: "",
          cwd: "/w",
        }),
      );
      const started = objectiveSignature(repo, key);
      expect(started).not.toBe(idle);
      fs.appendFileSync(
        recording,
        record("notice", { level: "stderr", lines: ["working"] }),
      );
      const grown = objectiveSignature(repo, key);
      expect(grown).not.toBe(started);
      fs.appendFileSync(
        recording,
        record("session.end", { status: "completed", exitCode: 0 }),
      );
      const ended = objectiveSignature(repo, key);
      expect(ended).not.toBe(grown);
      expect(objectiveSignature(repo, key)).toBe(ended);
      // Without a loaded objective, every objective's records count.
      expect(objectiveSignature(repo)).not.toBe(objectiveSignature(repo, key));
    } finally {
      stop();
    }
  });
});
