import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireOwnership,
  type Exec,
} from "../../../src/core/execution/api.ts";
import { openMainRecording } from "../../../src/core/subagents/api.ts";
import { loopDir } from "../../../src/workflows/orca/loop.ts";
import { intentDigest } from "../../../src/workflows/orca/objective.ts";
import {
  type ObjectiveSession,
  objectiveHost,
  type Reply,
} from "../../../src/workflows/orca/objective-host.ts";
import {
  runningBuild,
  sessionLock,
} from "../../../src/workflows/orca/objective-owner.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  createObjective,
  executorLock,
  installPlan,
  journal,
  loadRecords,
  objectiveDir,
  planningLock,
  saveDecision,
  saveProposal,
  settleFinalAcceptance,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  followObjectives,
  liveDigest,
  objectiveListing,
  objectiveSignature,
  objectiveStanding,
  objectiveView,
  phaseRowMark,
  refreshObjectives,
  resetObjectives,
  standingShown,
} from "../../../src/workflows/orca/objective-view.ts";
import {
  attemptSessions,
  objectiveSessions,
  objectiveSpawns,
  recordedAgents,
} from "../../../src/workflows/orca/sessions.ts";
import { event, type Repository } from "../../../src/workflows/orca/store.ts";
import { deadPid, plantLock } from "../../core/execution/fixture.ts";
import { recordChild } from "../../core/subagents/fixtures/children.ts";
import {
  commitFile,
  git,
  exec as realExec,
} from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";
import { BASE, draft, phase, SHA } from "./objective-fixture.ts";

/** Git is asked only once every phase is done; few of these get there. */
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
    idea: "Two files, please",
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
/** The log root of `repo`, as the session would resolve it. */
const logsOf = (repo: Repository) => path.join(repo.commonDir, "orca", "logs");
let journalCount = 0;
/**
 * A workflow journal of the attempt at `directory` that names `sessions`,
 * as the runner writes one `agent` line per spawn.
 */
function workflowJournal(directory: string, sessions: string[]): string {
  const dir = path.join(directory, "workflow");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(
    dir,
    `20261106-12000${journalCount++}-objective-loop-abc123.jsonl`,
  );
  fs.writeFileSync(file, "");
  for (const sessionId of sessions) refer(file, sessionId);
  return file;
}
function refer(journalFile: string, sessionId: string): void {
  fs.appendFileSync(
    journalFile,
    `${JSON.stringify({ type: "agent", at: "2026-11-06T12:00:00.000Z", phase: "workflow", name: "implement", sessionId })}\n`,
  );
}
/** A child's recording under `repo`'s log root. */
function recording(repo: Repository, agent = "implement") {
  return recordChild(logsOf(repo), { agent, cwd: "/w" });
}
const tokens = (input: number) => ({
  input,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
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
      "● implement · code-review r2 · loop",
    );
    const loop = phase(1, { state: "active", executor: { kind: "loop" } });
    expect(phaseRowMark(loop, { stage: "code-review", round: 2 })).toBe(
      "● code-review r2 · loop",
    );
    expect(phaseRowMark(loop)).toBe("● starting · loop");
    expect(phaseRowMark(loop, { stage: "code-review", round: 2 }, false)).toBe(
      "● interrupted · code-review r2 · loop",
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
      stage: "code-review",
      cwd: "/w",
    });
    // The attempt's agents are what its workflow journals refer to; a
    // journal that resumed the first names its session again.
    workflowJournal(attempt, ["session-a", "session-b"]);
    workflowJournal(attempt, ["session-a", "session-c"]);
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
        spikes: [],
        executor: {
          kind: "loop",
          label: "loop",
          running: true,
          agents: ["session-a", "session-b", "session-c"],
        },
        sessions: ["session-a", "session-b", "session-c"],
      });
      expect(shown.phases).toEqual([
        {
          id: "P1",
          title: "Create a",
          state: "active",
          dependencies: [],
          mark: "● code-review r1 · loop",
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
        /\n {2}P1 Create a · ● code-review r1 · loop\n[\s\S]*\nExecutor: loop · running · stopping$/,
      );
    } finally {
      lock.release();
    }
    // Its owner died a moment ago: the lock still beats, but nothing runs.
    plantLock(executorLock(repo, key), { pid: await deadPid() }, 1000);
    expect((await objectiveView(exec, repo, key)).executor).toMatchObject({
      running: false,
    });
    fs.rmSync(executorLock(repo, key), { recursive: true });
    // Nobody holds the lock: the phase was interrupted.
    const after = await objectiveView(exec, repo, key);
    expect(after.executor).toMatchObject({ running: false });
    expect(after.phases[0]?.mark).toBe("● interrupted · code-review r1 · loop");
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
    workflowJournal(final, ["session-verify"]);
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
        agents: ["session-verify"],
      });
      expect(shown.open).toEqual([{ id: "D2", question: "Cap the delay?" }]);
    } finally {
      lock.release();
    }
  });

  it("collects every session the objective ran, each once, for its spend", async () => {
    const repo = repository();
    const key = objective(repo);
    // Research and planning run outside a workflow: the objective's own
    // journal holds their references, written from the spawn scope.
    const research = recording(repo, "research");
    objectiveSpawns(repo, key, "research").onSpawn(
      { id: research.id, sessionFile: research.file } as never,
      { name: "research", description: "", systemPrompt: "" },
    );
    const first = path.join(loopDir(repo, key), "P1", "1");
    const second = path.join(loopDir(repo, key), "P1", "2");
    const final = path.join(loopDir(repo, key), "final", "abc-1");
    workflowJournal(first, ["p1-a", "p1-b"]);
    workflowJournal(first, ["p1-a"]);
    workflowJournal(second, ["p1-c"]);
    workflowJournal(final, ["verify-a"]);
    // The directories the format before this one recorded into are nothing.
    for (const dir of [objectiveDir(repo, key), first, final]) {
      fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
      fs.writeFileSync(path.join(dir, "agents", "old.json"), '{"id":"old"}');
      fs.writeFileSync(path.join(dir, "agents", "old.txt"), "an old trace");
    }
    expect(attemptSessions(first)).toEqual(["p1-a", "p1-b"]);
    expect(objectiveSessions(repo, key)).toEqual([
      research.id,
      "p1-a",
      "p1-b",
      "p1-c",
      "verify-a",
    ]);
    expect((await objectiveView(exec, repo, key)).sessions).toEqual(
      objectiveSessions(repo, key),
    );
  });

  it("resolves references under the log root: each child once, the main recording never", () => {
    const repo = repository();
    const main = openMainRecording(logsOf(repo), {
      cwd: "/w",
      session: { id: "pi-1", reason: "startup" },
    });
    main.event({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "stop",
        usage: tokens(1000),
      },
    });
    main.close();
    const done = recording(repo);
    done.end({ status: "completed", exitCode: 0, tokens: tokens(10) });
    const failed = recording(repo, "code-review");
    failed.end({ status: "failed", exitCode: 1, tokens: tokens(5) });
    const agents = recordedAgents(logsOf(repo), [
      done.id,
      failed.id,
      done.id,
      main.id,
      "never-recorded",
    ]);
    expect(agents.map((agent) => agent.id).sort()).toEqual(
      [done.id, failed.id].sort(),
    );
    expect(recordedAgents(undefined, [done.id])).toEqual([]);
  });
});

describe("objective listing", () => {
  it("puts what runs before the rest, then by state, and counts the archived and the unreadable", async () => {
    const repo = repository();
    const ready = objective(repo, "ready-one");
    const discussing = objective(repo, "discussing-one", false);
    const building = objective(repo, "building-one");
    const archived = objective(repo, "archived-one", false);
    archiveObjective(repo, archived, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    const broken = objective(repo, "broken-one");
    fs.writeFileSync(path.join(objectiveDir(repo, broken), "plan.json"), "{");
    const session = acquireOwnership(sessionLock(repo, building));
    const executor = acquireOwnership(executorLock(repo, building));
    try {
      const listed = await objectiveListing(exec, repo);
      expect(
        listed.objectives.map(({ key, state, progress, standing }) => [
          key,
          state,
          progress,
          standing.word,
        ]),
      ).toEqual([
        [building, "ready", "0/2", "building final acceptance"],
        [discussing, "discussing", undefined, "not running"],
        [ready, "ready", "0/2", "not running"],
      ]);
      expect([listed.archived, listed.unreadable]).toEqual([1, 1]);
      expect(listed.objectives[0]?.standing.detail).toContain(
        `pid ${process.pid}`,
      );
      // Followed, it reads again what moved, and that alone.
      updatePhase(repo, building, "P1", {
        state: "active",
        executor: { kind: "loop" },
      });
      event(path.join(loopDir(repo, building), "P1", "1"), "stage", {
        key: "P1/plan",
        stage: "plan",
        cwd: "/w",
      });
      const again = await objectiveListing(exec, repo, { moved: true });
      expect(again.objectives[0]).toMatchObject({
        state: "active",
        standing: { word: "building P1/2 plan" },
      });
      // Its process lives, so it is still built, whatever its lock says.
      const old = new Date(Date.now() - 60_000);
      const lock = executorLock(repo, building);
      fs.utimesSync(path.join(lock, "owner.json"), old, old);
      expect(objectiveStanding(repo, building).word).toBe(
        "building P1/2 plan, does not answer",
      );
      expect(runningBuild(repo, building)).toBe(executor.token);
    } finally {
      executor.release();
      session.release();
    }
    expect(objectiveStanding(repo, building).word).toBe("not running");
  });
});

describe("objective signal", () => {
  it("moves with a reply that counts, and once it was read", () => {
    const repo = repository();
    const session = {
      repo,
      key: objective(repo),
      up: true,
      state: { name: "ready" },
      questions: [],
      queued: [],
      beside: [{ id: "1", what: "a spike" }],
      reply: undefined as Reply | undefined,
    };
    const all = vi
      .spyOn(objectiveHost(), "all")
      .mockReturnValue([session as unknown as ObjectiveSession]);
    try {
      const idle = objectiveSignature(repo);
      session.reply = { id: "r1", says: "Which one?", read: false };
      expect(objectiveSignature(repo)).toBe(idle);
      session.beside = [];
      const unread = objectiveSignature(repo);
      expect(unread).not.toBe(idle);
      session.reply.read = true;
      expect([idle, unread]).not.toContain(objectiveSignature(repo));
    } finally {
      all.mockRestore();
    }
  });

  it("publishes only when what the surfaces read changed", () => {
    const repo = repository();
    const key = objective(repo);
    resetObjectives();
    const seen: string[] = [];
    refreshObjectives(repo);
    let detail: string | undefined = key;
    const stop = followObjectives(
      () => seen.push("moved"),
      () => ({ standing: [key], ...(detail ? { detail } : {}) }),
    );
    expect([standingShown(key), standingShown("other")]).toEqual([true, false]);
    try {
      refreshObjectives(repo);
      refreshObjectives(repo);
      expect(seen).toHaveLength(1);
      // A planning pass that is stopped leaves nothing in the records.
      const unplanned = objectiveSignature(repo);
      const planning = acquireOwnership(planningLock(repo, key));
      expect(objectiveSignature(repo)).not.toBe(unplanned);
      planning.release();
      expect(objectiveSignature(repo)).toBe(unplanned);
      const before = objectiveSignature(repo, [key]);
      updatePhase(repo, key, "P1", {
        state: "active",
        executor: { kind: "loop" },
      });
      const active = objectiveSignature(repo, [key]);
      expect(active).not.toBe(before);
      // The active phase's attempt journal is watched too.
      event(path.join(loopDir(repo, key), "P1", "1"), "stage", {
        key: "P1/plan",
        stage: "plan",
        cwd: "/w",
      });
      expect(objectiveSignature(repo, [key])).not.toBe(active);
      refreshObjectives(repo);
      expect(seen).toHaveLength(2);
      // So are the references its workflow journals hold, and the
      // recordings they name under the log root: each append to one that
      // has not ended, which moves no journal.
      const logs = logsOf(repo);
      const attempt = path.join(loopDir(repo, key), "P1", "1");
      const idle = objectiveSignature(repo, [key], logs);
      const journalFile = workflowJournal(attempt, []);
      const child = recording(repo);
      // Recorded but not yet referred to: nothing the surfaces show.
      const unreferenced = objectiveSignature(repo, [key], logs);
      refer(journalFile, child.id);
      const started = objectiveSignature(repo, [key], logs);
      expect(started).not.toBe(unreferenced);
      expect(started).not.toBe(idle);
      child.write({ type: "notice", level: "stderr", lines: ["working"] });
      const grown = objectiveSignature(repo, [key], logs);
      expect(grown).not.toBe(started);
      child.end({ status: "completed", exitCode: 0 });
      const ended = objectiveSignature(repo, [key], logs);
      expect(ended).not.toBe(grown);
      expect(objectiveSignature(repo, [key], logs)).toBe(ended);
      // A discussion agent's recording is watched through the objective's journal.
      const research = recording(repo, "research");
      objectiveSpawns(repo, key, "research").onSpawn(
        { id: research.id, sessionFile: research.file } as never,
        { name: "research", description: "", systemPrompt: "" },
      );
      const researching = objectiveSignature(repo, [key], logs);
      expect(researching).not.toBe(ended);
      research.write({ type: "notice", level: "stderr", lines: ["reading"] });
      expect(objectiveSignature(repo, [key], logs)).not.toBe(researching);
      research.end({ status: "completed", exitCode: 0 });
      // The log root moved (`/worktree init`): the surfaces read again.
      expect(objectiveSignature(repo, [key], `${logs}-moved`)).not.toBe(
        objectiveSignature(repo, [key], logs),
      );
      // Another one's records count, whichever is in detail.
      const alone = objectiveSignature(repo, [key], logs);
      objective(repo, "another");
      expect(objectiveSignature(repo, [key], logs)).not.toBe(alone);
      detail = undefined;
      refreshObjectives(repo);
      expect(seen).toHaveLength(3);
    } finally {
      stop();
    }
    expect(standingShown(key)).toBe(false);
  });
});

describe("what an objective says of its base and the others", () => {
  async function setup() {
    const f = await fixture();
    roots.push(f.bare.root);
    const objectiveOf = async (idea: string, files: string[][]) => {
      const created = await createObjectiveWorktree(realExec, f.repo, {
        idea,
        base: "main",
        cwd: f.bare.main,
      });
      updateObjective(f.repo, created.key, {
        requirements: [
          { id: "R1", text: "a" },
          { id: "R2", text: "b" },
        ],
      });
      const plan = {
        ...draft(files.map((each, n) => phase(n + 1, { files: each }))),
        constraints: [],
        direction: [],
      };
      const { number } = saveProposal(f.repo, created.key, plan);
      installPlan(f.repo, created.key, number);
      return created;
    };
    const { key, worktree } = await objectiveOf("Two files", [
      ["a.txt"],
      ["b.txt"],
    ]);
    const finish = (id: string, commit: string) => {
      updatePhase(f.repo, key, id, {
        state: "active",
        executor: { kind: "loop" },
      });
      updatePhase(f.repo, key, id, { state: "done", commit });
    };
    const view = () => objectiveView(realExec, f.repo, key);
    return { ...f, key, worktree, objectiveOf, finish, view };
  }

  it("tells how far it is behind, and notices when the base moves", async () => {
    const s = await setup();
    const signature = () => objectiveSignature(s.repo, [s.key], undefined);
    expect(await s.view()).not.toHaveProperty("behind");
    const before = signature();
    commitFile(s.bare.main, "t.txt", "t\n");
    commitFile(s.bare.main, "u.txt", "u\n");
    expect(signature()).not.toBe(before);
    expect(await s.view()).toMatchObject({ behind: 2 });
    expect((await liveDigest(realExec, s.repo, s.key)).split("\n")).toContain(
      "Behind main: 2 commits",
    );
  });

  it("lists it for acceptance again once its branch moved, and asks git only then", async () => {
    const s = await setup();
    const tip = commitFile(s.worktree, "a.txt", "a\n");
    s.finish("P1", tip);
    s.finish("P2", tip);
    const { objective, decisions } = loadRecords(s.repo, s.key);
    const intent = intentDigest(objective, decisions);
    settleFinalAcceptance(s.repo, s.key, tip, true, intent);
    let asked = 0;
    const counting: Exec = {
      exec: (...args) => {
        asked++;
        return realExec.exec(...args);
      },
    };
    const state = async () =>
      (await objectiveListing(counting, s.repo, { moved: true })).objectives[0]
        .state;
    expect(await state()).toBe("idle");
    asked = 0;
    const before = objectiveSignature(s.repo);
    expect(await state()).toBe("idle");
    expect(asked).toBe(0);
    git(s.worktree, "commit", "--amend", "-m", "feat: reworded");
    expect(objectiveSignature(s.repo)).not.toBe(before);
    expect(await state()).toBe("verify");
    expect(await s.view()).toMatchObject({
      state: "verify",
      deliverable: "stale",
    });
  });

  it("names who else plans the same files, until they are done or archived", async () => {
    const s = await setup();
    const other = await s.objectiveOf("Another one", [
      ["a.txt", "src/x.ts"],
      ["c.txt"],
    ]);
    const overlaps = async () => (await s.view()).overlaps;
    expect(await overlaps()).toEqual([
      {
        key: other.key,
        slug: "another-one",
        title: "Another one",
        files: ["a.txt"],
      },
    ]);
    expect(await liveDigest(realExec, s.repo, s.key)).toContain(
      "Plans the same files as Another one (another-one): a.txt",
    );
    updatePhase(s.repo, other.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    expect(await overlaps()).toHaveLength(1);
    archiveObjective(s.repo, other.key, {
      outcome: "set-aside",
      at: "2026-11-07T00:00:00.000Z",
    });
    expect(await overlaps()).toEqual([]);
  });

  it("does not count a phase that is done", async () => {
    const s = await setup();
    await s.objectiveOf("Another one", [["a.txt"], ["c.txt"]]);
    expect((await s.view()).overlaps).toHaveLength(1);
    s.finish("P1", SHA);
    expect((await s.view()).overlaps).toEqual([]);
  });
});
