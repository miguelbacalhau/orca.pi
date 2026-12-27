import builtin, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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
import * as planning from "../../../src/workflows/orca/objective-planning.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  continueSpike,
  createObjective,
  endSpike,
  executorLock,
  installPlan,
  journal,
  loadRecords,
  objectiveDir,
  planningLock,
  researchLock,
  saveDecision,
  saveProposal,
  settleFinalAcceptance,
  spikeLock,
  startSpike,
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
  tellInvestigating,
} from "../../../src/workflows/orca/objective-view.ts";
import { selectObjective } from "../../../src/workflows/orca/selection.ts";
import {
  attemptSessions,
  objectiveSessions,
  objectiveSpawns,
  recordedAgents,
} from "../../../src/workflows/orca/sessions.ts";
import { event, type Repository } from "../../../src/workflows/orca/store.ts";
import {
  deadPid,
  plantLegacyLock,
  plantLock,
} from "../../core/execution/fixture.ts";
import { recordChild } from "../../core/subagents/fixtures/children.ts";
import {
  commitFile,
  git,
  exec as realExec,
} from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";
import {
  BASE,
  conversationAt,
  draft,
  phase,
  SHA,
} from "./objective-fixture.ts";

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
/** A log root for `repo`: these read whichever directory they are handed. */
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
      "● implement · code-review round 2 · loop",
    );
    const loop = phase(1, { state: "active", executor: { kind: "loop" } });
    expect(phaseRowMark(loop, { stage: "code-review", round: 2 })).toBe(
      "● code-review round 2 · loop",
    );
    expect(phaseRowMark(loop)).toBe("● starting · loop");
    expect(phaseRowMark(loop, { stage: "code-review", round: 2 }, false)).toBe(
      "● interrupted · code-review round 2 · loop",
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
          mark: "● code-review round 1 · loop",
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
      expect(await liveDigest(exec, repo, key, true)).toMatch(
        /\n {2}P1 Create a · ● code-review round 1 · loop\n[\s\S]*\nExecutor: loop · running · stopping$/,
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
    expect(after.phases[0]?.mark).toBe(
      "● interrupted · code-review round 1 · loop",
    );
    expect(await liveDigest(exec, repo, key)).toContain(
      "Executor: loop · interrupted",
    );
  });

  it("has how the last build ended, until another runs, and what was decided for the user", async () => {
    const repo = repository();
    const key = objective(repo);
    const loop = { executor: { kind: "loop" as const } };
    const start = () =>
      journal(repo, key, "executor-started", { ...loop, phases: ["P1"] });
    start();
    saveDecision(repo, key, {
      question: "Tabs or spaces?",
      state: "decided",
      source: "P1 (question)",
      options: [],
      decision: "Spaces",
      own: { by: "default", behavior: true, instead: [] },
    });
    expect((await objectiveView(exec, repo, key)).ended).toBeUndefined();
    const ended = { says: "Stopped after P1", level: "warning" } as const;
    journal(repo, key, "executor-stopped", { ...loop, reason: "Why", ended });
    const line = "D2 · P1 · changes behavior: Tabs or spaces? → Spaces";
    expect(await objectiveView(exec, repo, key)).toMatchObject({
      ended,
      decided: { count: "1", lines: [line] },
    });
    // `/obj status` and the conversation have the same words.
    expect(await liveDigest(exec, repo, key)).toContain(
      `\nLast build: Stopped after P1\nDecided for you: 1\n  ${line}\n`,
    );
    start();
    expect((await objectiveView(exec, repo, key)).ended).toBeUndefined();
    // Once a build told it, the next one says that it is not its own.
    journal(repo, key, "executor-stopped", {
      ...{ ...loop, reason: "Why", ended, told: true },
    });
    start();
    expect((await objectiveView(exec, repo, key)).decided?.lines).toEqual([
      line.replace("D2", "D2 · earlier build"),
    ]);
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

describe("what an objective does now", () => {
  /** A session this Pi hosts, as far as the view reads one. */
  function hosted(repo: Repository, key: string) {
    const session = {
      ...{ repo, key, up: true, over: false, busy: true },
      state: { name: "ready" } as ObjectiveSession["state"],
      questions: [] as unknown[],
      asked: [] as object[],
      queued: [],
      beside: [] as object[],
      reply: undefined as Reply | undefined,
    };
    const found = session as unknown as ObjectiveSession;
    vi.spyOn(objectiveHost(), "get").mockReturnValue(found);
    vi.spyOn(objectiveHost(), "all").mockReturnValue([found]);
    return session;
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const asks = (request: string, question: object, record: object = {}) => ({
    ...{ request, method: "select", question, record },
  });

  it("has all of the question it waits with, and notices one like the last", async () => {
    const repo = repository();
    const key = objective(repo);
    const session = hosted(repo, key);
    const view = () => objectiveView(exec, repo, key);
    expect(await view()).not.toHaveProperty("says");
    const ask = {
      title: "Which\u001b[31m order?",
      message: "Up:\n\ta, b\u0007",
    };
    session.questions = [asks("1", ask), asks("2", { title: "Later?" })];
    expect(await view()).toMatchObject({
      standing: { word: "needs you", detail: "Which order?" },
      says: "Which order?\n\nUp:\n\ta, b",
    });
    const first = objectiveSignature(repo);
    session.questions = [asks("3", ask)];
    expect(objectiveSignature(repo)).not.toBe(first);
    // Another extension's, and one about a document, which is in the chat.
    session.questions = [
      { request: "4", method: "confirm", record: { title: "A", message: "B" } },
    ];
    expect((await view()).says).toBe("A\n\nB");
    const document = { title: "Plan", text: "# Plan" };
    session.questions = [asks("5", { title: "C", message: "D", document })];
    expect((await view()).says).toBe("C");
    session.questions = [asks("6", { title: "E", message: "x".repeat(9000) })];
    expect((await view()).says).toHaveLength(2001);
    // One in its chat, which their word there answers.
    session.questions = [];
    session.asked = [{ id: "7", title: "Build it?" }];
    expect((await view()).says).toBe("Build it?");
  });

  it("has the whole question of a plan that no session of this Pi asks, but while a build runs", async () => {
    const repo = repository();
    const key = objective(repo);
    const view = () => objectiveView(exec, repo, key);
    const plan = { id: "p1", title: "Build plan 1?" };
    vi.spyOn(planning, "waitingPlan").mockReturnValue({ asks: plan } as never);
    const planText = "Build plan 1?";
    expect(await view()).toMatchObject({
      standing: { word: "needs you", detail: "Build plan 1?" },
      says: planText,
    });

    updatePhase(repo, key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    const lock = executorLock(repo, key);
    const held = acquireOwnership(lock);
    selectObjective(repo, key);
    try {
      // The plan can only be approved, and is asked about, once it is over.
      const built = await view();
      expect(built).not.toHaveProperty("says");
      expect(built.standing.word).not.toBe("needs you");
    } finally {
      held.release();
    }
    expect((await view()).says).toBe(planText);
    selectObjective(repo, null);
  });

  it("has why its session ended", async () => {
    const repo = repository();
    const key = objective(repo);
    const reason = "Exited with 1:\u001b[1m no login";
    Object.assign(hosted(repo, key), {
      ...{ up: false, over: true, state: { name: "exited", reason } },
    });
    expect(await objectiveView(exec, repo, key)).toMatchObject({
      standing: { word: "ended" },
      says: "Exited with 1: no login",
    });
  });

  it("counts from when the build or the planning took its lock, not from when a Pi took it", async () => {
    const repo = repository();
    const key = objective(repo);
    const hold = (lock: string, at: string) => {
      const held = acquireOwnership(lock);
      const file = path.join(lock, "owner.json");
      const owner = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...owner, at }));
      return held;
    };
    const [t1, t2, t3] = [1, 2, 3].map((n) => `2026-11-06T1${n}:00:00.000Z`);
    const locks = [hold(sessionLock(repo, key), t1)];
    const view = () => objectiveView(exec, repo, key);
    try {
      expect(await view()).toMatchObject({ ownedSince: t1 });
      expect(await view()).not.toHaveProperty("work");
      locks.unshift(hold(planningLock(repo, key), t2));
      expect((await view()).work).toEqual({ since: t2 });
      locks.unshift(hold(executorLock(repo, key), t3));
      expect(await view()).toMatchObject({
        standing: { word: "building final acceptance" },
        work: { build: { total: 2 }, since: t3 },
        ownedSince: t1,
      });
    } finally {
      for (const lock of locks) lock.release();
    }
  });

  it("names what runs beside the conversation, each once, and no spike a dead session left", async () => {
    const repo = repository();
    const key = objective(repo);
    const locks: ReturnType<typeof acquireOwnership>[] = [];
    const spike = (question: string, turn = false) =>
      startSpike(repo, key, { question, minutes: 5, commit: SHA }, (id) => {
        // A turn takes the spike's lock before it is recorded as running.
        if (turn) locks.push(acquireOwnership(spikeLock(repo, key, id)));
        return {};
      });
    spike("Left behind?");
    spike("Does it\nwork?", true);
    const [lock] = locks as [ReturnType<typeof acquireOwnership>];
    const beside = async () => (await objectiveView(exec, repo, key)).beside;
    try {
      expect(await beside()).toEqual(["spike S2: Does it work?"]);
      const session = hosted(repo, key);
      const before = objectiveSignature(repo);
      session.beside = [
        { id: "1", what: "an investigation" },
        { id: "2", what: "spike S2" },
      ];
      expect(objectiveSignature(repo)).not.toBe(before);
      expect(await beside()).toEqual([
        "spike S2: Does it work?",
        "an investigation",
      ]);
    } finally {
      lock.release();
    }
  });

  it("says what runs beside the conversation of a session it hosts, by the locks and by what the session says", async () => {
    const repo = repository();
    const key = objective(repo, "new-one", false);
    const session = hosted(repo, key);
    const does = () => objectiveStanding(repo, key).word;
    const moves = (change: () => void) => {
      const before = objectiveSignature(repo);
      change();
      expect(objectiveSignature(repo)).not.toBe(before);
    };
    // In a turn, and nothing beside it.
    expect(does()).toBe("working");
    let research: ReturnType<typeof acquireOwnership> | undefined;
    moves(() => {
      research = acquireOwnership(researchLock(repo, key));
    });
    expect(does()).toBe("researching");
    moves(() => research?.release());
    expect(does()).toBe("working");

    // A spike outlives the turn that started it.
    session.busy = false;
    expect(does()).toBe("waits for a prompt");
    const held: ReturnType<typeof acquireOwnership>[] = [];
    /** A turn of a new spike: it takes the lock, then records that it runs. */
    const spike = () =>
      startSpike(
        repo,
        key,
        { question: "Does it work?", minutes: 5, commit: SHA, judge: true },
        (id) => {
          held.push(acquireOwnership(spikeLock(repo, key, id)));
          return {};
        },
      );
    moves(spike);
    expect(does()).toBe("spike S1 runs");
    moves(spike);
    expect(does()).toBe("2 spikes run");
    // Its agent answered, and it waits to be judged: nothing of it runs,
    // also while its end is still being settled under its lock.
    endSpike(
      repo,
      key,
      "S2",
      {
        state: "waiting",
        ...{ verdict: "yes", answer: "It does", tried: [], learned: [] },
        ...{ limits: [], faked: [] },
      },
      "kept",
    );
    expect(does()).toBe("spike S1 runs");
    for (const lock of held) moves(() => lock.release());
    // S1 is still recorded as running: its session is gone.
    expect(does()).toBe("waits for a prompt");
    // Whoever settles what that session left takes the same lock, later
    // than the turn began: no turn of the spike, though its record says so.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
    const sweep = acquireOwnership(spikeLock(repo, key, "S1"));
    vi.useRealTimers();
    try {
      expect(does()).toBe("waits for a prompt");
      expect((await objectiveView(exec, repo, key)).beside).toEqual([]);
    } finally {
      sweep.release();
    }
    // S2 waits to be judged and nothing runs: the reply that tells of it
    // needs the user, as any reply they have not read.
    session.reply = {
      ...{ id: "r1", says: "What do you make of it?" },
      ...{ read: false, at: 0 },
    };
    expect(loadRecords(repo, key).spikes.map((s) => s.state)).toEqual([
      "running",
      "waiting",
    ]);
    expect(objectiveStanding(repo, key)).toMatchObject({
      rank: 0,
      word: "needs you",
      detail: "What do you make of it?",
    });
    session.reply = undefined;
    // What the user wanted changed has S2, which waited, run another turn:
    // its lock is taken anew, and the journal says that it went on.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2000 });
    let turn: ReturnType<typeof acquireOwnership> | undefined;
    continueSpike(repo, key, "S2", { feedback: "Bluer", minutes: 5 }, () => {
      turn = acquireOwnership(spikeLock(repo, key, "S2"));
      return undefined;
    });
    vi.useRealTimers();
    expect(does()).toBe("spike S2 runs");
    turn?.release();
    expect(does()).toBe("waits for a prompt");

    // An investigation has no lock: the session says that it is one.
    moves(() => {
      session.beside = [{ id: "1", what: "an investigation" }];
    });
    // One of an Orca from before does not, and reads as it did.
    expect(does()).toBe("waits for a prompt");
    moves(() => {
      session.beside = [
        { id: "1", what: "an investigation", kind: "investigation" },
        { id: "2", what: "an investigation", kind: "investigation" },
      ];
    });
    expect(does()).toBe("investigating");
    // The standing says it: no line under it says it again.
    const beside = async () => (await objectiveView(exec, repo, key)).beside;
    expect(await beside()).toEqual([]);
    // Under a standing that names something else, each has its line.
    const planning = acquireOwnership(planningLock(repo, key));
    try {
      expect(does()).toBe("planning");
      expect(await beside()).toEqual(["an investigation", "an investigation"]);
    } finally {
      planning.release();
    }
  });

  it("leaves nothing running of a research or a spike whose process died", async () => {
    const repo = repository();
    const key = objective(repo, "new-one", false);
    hosted(repo, key).busy = false;
    const pid = await deadPid();
    plantLock(researchLock(repo, key), { pid });
    // As its turn took it: before the journal says that the spike began, so
    // that only its owner's death says that it runs no more.
    const { id } = startSpike(
      repo,
      key,
      { question: "Left behind?", minutes: 5, commit: SHA },
      (id) => {
        plantLock(spikeLock(repo, key, id), { pid });
        return {};
      },
    );
    const reads = async () => [
      objectiveStanding(repo, key).word,
      (await objectiveListing(exec, repo)).objectives[0]?.state,
    ];
    expect(await reads()).toEqual(["waits for a prompt", "discussing"]);
    // Nor of a lock that an older build left, under which nobody works.
    for (const lock of [
      researchLock(repo, key),
      planningLock(repo, key),
      spikeLock(repo, key, id),
    ]) {
      fs.rmSync(lock, { recursive: true, force: true });
      plantLegacyLock(lock);
    }
    expect(await reads()).toEqual(["waits for a prompt", "discussing"]);
    // Nor of what is no lock at all, which reads as nothing and stops no
    // surface: the list, the view and the signal go on.
    for (const lock of [researchLock(repo, key), spikeLock(repo, key, id)]) {
      fs.rmSync(lock, { recursive: true });
      fs.writeFileSync(lock, "");
    }
    expect(await reads()).toEqual(["waits for a prompt", "discussing"]);
    expect((await objectiveView(exec, repo, key)).state).toBe("discussing");
    expect(objectiveSignature(repo)).toEqual(expect.any(String));
    // Nor of one whose owner record does not read: it names nobody.
    fs.rmSync(researchLock(repo, key));
    fs.mkdirSync(researchLock(repo, key));
    fs.writeFileSync(path.join(researchLock(repo, key), "owner.json"), "{");
    expect(await reads()).toEqual(["waits for a prompt", "discussing"]);
    // The planning lock an older build left hides nothing that does run, in
    // a session this Pi hosts or in this very conversation.
    fs.rmSync(researchLock(repo, key), { recursive: true });
    const research = acquireOwnership(researchLock(repo, key));
    try {
      expect(await reads()).toEqual(["researching", "researching"]);
      vi.restoreAllMocks();
      selectObjective(repo, key);
      expect(await reads()).toEqual(["researching", "researching"]);
    } finally {
      research.release();
    }
  });

  it("says what runs in this very conversation, and in another Pi what its locks tell", () => {
    const repo = repository();
    const key = objective(repo, "new-one", false);
    const does = () => {
      const { word, detail } = objectiveStanding(repo, key);
      return detail === undefined ? word : `${word}: ${detail}`;
    };
    // Nobody is known to run it: a lock alone names no one.
    const research = acquireOwnership(researchLock(repo, key));
    try {
      expect(does()).toBe("not running");
      const lease = acquireOwnership(sessionLock(repo, key));
      try {
        expect(does()).toMatch(/^researching: in another Pi, pid \d+/);
      } finally {
        lease.release();
      }
      selectObjective(repo, key);
      expect(does()).toBe("researching");
    } finally {
      research.release();
    }
    try {
      expect(does()).toBe("this conversation");
      const idle = objectiveSignature(repo);
      const asked: string[] = [];
      tellInvestigating((of) => asked.push(of) > 0);
      expect(does()).toBe("investigating");
      expect(asked).toEqual([key]);
      expect(objectiveSignature(repo)).not.toBe(idle);
    } finally {
      tellInvestigating(() => false);
    }
  });

  it("has the last reply, and notices the next only where it is in detail", async () => {
    const repo = repository();
    const key = objective(repo);
    const at = "2026-11-06T12:00:00.000Z";
    const logs = logsOf(repo);
    const first = conversationAt(logs, key);
    let file = first;
    const view = () => objectiveView(exec, repo, key, { logs });
    const signature = () => objectiveSignature(repo, [key], logs);
    const reply = (text: string) =>
      fs.appendFileSync(
        file,
        `${JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "text", text }] } })}\n`,
      );
    expect(await view()).not.toHaveProperty("lastReply");
    const all = objectiveSignature(repo, [], logs);
    const detail = signature();
    reply("Done.\u001b[2J\nNext?");
    expect(objectiveSignature(repo, [], logs)).toBe(all);
    expect(signature()).not.toBe(detail);
    expect((await view()).lastReply).toEqual({ at, text: "Done.\nNext?" });
    // Another file in its place, as long and as old.
    const written = signature();
    const then = new Date("2026-11-06T12:00:00.000Z");
    fs.utimesSync(file, then, then);
    const old = signature();
    expect(old).not.toBe(written);
    fs.copyFileSync(file, `${file}.new`);
    fs.utimesSync(`${file}.new`, then, then);
    fs.renameSync(`${file}.new`, file);
    expect(signature()).not.toBe(old);
    // A new session of the objective is its conversation from then on: the
    // one before says nothing more, whatever is written to it.
    const before = signature();
    file = conversationAt(logs, key, "20261106-120001");
    const renewed = signature();
    expect(renewed).not.toBe(before);
    expect(await view()).not.toHaveProperty("lastReply");
    fs.appendFileSync(first, "{}\n");
    expect(signature()).toBe(renewed);
    reply("Anew.");
    expect(signature()).not.toBe(renewed);
    expect((await view()).lastReply).toEqual({ at, text: "Anew." });
    // Without a log root there is no conversation to say anything.
    expect(await objectiveView(exec, repo, key)).not.toHaveProperty(
      "lastReply",
    );
    // `/obj status` says none of it, and does not look at it.
    const open = vi.spyOn(builtin, "openSync");
    syncBuiltinESMExports();
    try {
      await liveDigest(exec, repo, key);
      expect(open.mock.calls.map(([name]) => name)).not.toContain(file);
      reply("Once more.");
      await view();
      expect(open.mock.calls.map(([name]) => name)).toContain(file);
    } finally {
      open.mockRestore();
      syncBuiltinESMExports();
    }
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
        standing: { word: "building P1 of 2 plan" },
      });
      // Its process lives, so it is still built, whatever its lock says.
      const old = new Date(Date.now() - 60_000);
      const lock = executorLock(repo, building);
      fs.utimesSync(path.join(lock, "owner.json"), old, old);
      expect(objectiveStanding(repo, building).word).toBe(
        "building P1 of 2 plan, does not answer",
      );
      expect(runningBuild(repo, building)).toBe(executor.token);
    } finally {
      executor.release();
      session.release();
    }
    expect(objectiveStanding(repo, building).word).toBe("not running");
  });
});

describe("an objective's state while something runs", () => {
  it("is researching or planning while a live process holds the lock, in a row that was read before too", async () => {
    const repo = repository();
    const key = objective(repo, "new-one", false);
    const planned = objective(repo);
    // Followed: a row is read again only when what it rests on moved.
    const states = async () => {
      const { objectives } = await objectiveListing(exec, repo, {
        moved: true,
      });
      return [key, planned].map(
        (of) => objectives.find((row) => row.key === of)?.state,
      );
    };
    expect(await states()).toEqual(["discussing", "ready"]);
    const idle = objectiveSignature(repo);
    for (const [lock, state] of [
      [researchLock, "researching"],
      [planningLock, "planning"],
    ] as const) {
      const held = [key, planned].map((of) => acquireOwnership(lock(repo, of)));
      expect(objectiveSignature(repo)).not.toBe(idle);
      // One that has a plan keeps the state its plan gives it.
      expect(await states()).toEqual([state, "ready"]);
      expect((await objectiveView(exec, repo, key)).state).toBe(state);
      expect(await liveDigest(exec, repo, key)).toContain(`new-one · ${state}`);
      for (const one of held) one.release();
      expect(await states()).toEqual(["discussing", "ready"]);
      expect((await objectiveView(exec, repo, key)).state).toBe("discussing");
      expect(objectiveSignature(repo)).toBe(idle);
    }
  });
});

describe("a row that is kept, and the locks", () => {
  it("keeps no state that a lock decided, whenever the lock came", async () => {
    const repo = repository();
    const key = objective(repo, "new-one", false);
    const state = async () =>
      (await objectiveListing(exec, repo, { moved: true })).objectives[0]
        ?.state;
    // Another Pi begins to plan while the row is read, after its stamp was taken.
    const real = builtin.readFileSync;
    let planning: ReturnType<typeof acquireOwnership> | undefined;
    let reading = false;
    const read = vi.spyOn(builtin, "readFileSync").mockImplementation(((
      ...args: Parameters<typeof real>
    ) => {
      const records = String(args[0]).endsWith("objective.json");
      if (records && !planning && !reading) {
        reading = true;
        planning = acquireOwnership(planningLock(repo, key));
        reading = false;
      }
      return real(...args);
    }) as typeof real);
    syncBuiltinESMExports();
    try {
      expect(await state()).toBe("planning");
    } finally {
      read.mockRestore();
      syncBuiltinESMExports();
    }
    // It stopped before it wrote anything: no record moved.
    planning?.release();
    expect(planning).toBeDefined();
    expect(await state()).toBe("discussing");
  });
});

describe("the order of what runs in the list", () => {
  it("lists one that is planned before one that is researched, and both before one that is discussed", async () => {
    const repo = repository();
    const [discussed, researched, planned] = ["one", "two", "three"].map(
      (slug) => objective(repo, slug, false),
    ) as [string, string, string];
    const locks = [
      acquireOwnership(researchLock(repo, researched)),
      acquireOwnership(planningLock(repo, planned)),
    ];
    try {
      const { objectives } = await objectiveListing(exec, repo);
      expect(objectives.map(({ key, state }) => [key, state])).toEqual([
        [planned, "planning"],
        [researched, "researching"],
        [discussed, "discussing"],
      ]);
    } finally {
      for (const lock of locks) lock.release();
    }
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
      session.reply = { id: "r1", says: "Which one?", read: false, at: 0 };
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
    const looked = vi.fn();
    const stop = followObjectives(
      () => seen.push("moved"),
      () => (detail ? { detail } : {}),
      looked,
    );
    try {
      refreshObjectives(repo);
      refreshObjectives(repo);
      expect(seen).toHaveLength(1);
      // A clock goes on by every look, whether or not it found a change.
      expect(looked).toHaveBeenCalledTimes(2);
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
      // The log root moved (`/git worktree init`): the surfaces read again.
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
    // A pass that plans again moves no record, and asks git nothing.
    const planning = acquireOwnership(planningLock(s.repo, s.key));
    expect(objectiveSignature(s.repo)).not.toBe(before);
    expect(await state()).toBe("idle");
    planning.release();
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

  it("asks git again only once a ref moved, and compares the plans only once one did", async () => {
    const s = await setup();
    const other = await s.objectiveOf("Another one", [["a.txt"], ["c.txt"]]);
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
    /** The view, and whether git was asked for it. */
    const look = async (moved = true) => {
      asked = 0;
      const view = await objectiveView(counting, s.repo, s.key, {
        moved,
        logs: logsOf(s.repo),
      });
      return { view, git: asked > 0 };
    };
    const final = path.join(loopDir(s.repo, s.key), "final", "abc-1");
    const child = recording(s.repo, "verify");
    const journalFile = workflowJournal(final, [child.id]);
    const first = await look(false);
    expect(first).toMatchObject({
      git: true,
      view: { deliverable: "verified", sessions: [child.id] },
    });

    // A recording that grows, a reply: nothing of the sort is looked at.
    child.write({ type: "notice", level: "stderr", lines: ["working"] });
    fs.appendFileSync(conversationAt(logsOf(s.repo), s.key), "{}\n");
    const grown = await look();
    expect(grown.git).toBe(false);
    expect(grown.view.overlaps).toBe(first.view.overlaps);
    expect(grown.view.sessions).toBe(first.view.sessions);
    // A look that is not one of the same visit asks anew.
    expect((await look(false)).git).toBe(true);

    refer(journalFile, "session-b");
    const spawned = await look();
    expect(spawned.git).toBe(false);
    expect(spawned.view.sessions).toEqual([child.id, "session-b"]);
    expect(spawned.view.overlaps).toBe(first.view.overlaps);

    // The records: what git said of the refs stands.
    const raise = saveDecision(s.repo, s.key, {
      question: "Cap it?",
      state: "open",
      source: "discussion",
      options: [],
    });
    const raised = await look();
    expect(raised).toMatchObject({
      git: false,
      view: { open: [{ question: "Cap it?" }] },
    });
    expect(raised.view.overlaps).toBe(first.view.overlaps);

    updateObjective(s.repo, other.key, { title: "Renamed" });
    const renamed = await look();
    expect(renamed.git).toBe(false);
    expect(renamed.view.overlaps).not.toBe(first.view.overlaps);

    commitFile(s.bare.main, "t.txt", "t\n");
    expect(await look()).toMatchObject({ git: true, view: { behind: 1 } });
    expect((await look()).git).toBe(false);
    git(s.worktree, "commit", "--amend", "-m", "feat: reworded");
    expect(await look()).toMatchObject({
      git: true,
      view: { deliverable: "stale", behind: 1 },
    });
    saveDecision(s.repo, s.key, {
      ...raise,
      state: "decided",
      decision: "No",
    });
    expect((await look()).git).toBe(false);
    git(s.bare.main, "merge", "feature/two-files");
    expect(await look()).toMatchObject({
      git: true,
      view: { state: "landed" },
    });
  });

  it("follows a base that stands for another ref", async () => {
    const s = await setup();
    const { objective } = loadRecords(s.repo, s.key);
    const tip = git(s.bare.main, "rev-parse", "HEAD").trim();
    const remote = "refs/remotes/origin";
    git(s.bare.main, "update-ref", `${remote}/main`, tip);
    git(s.bare.main, "symbolic-ref", `${remote}/HEAD`, `${remote}/main`);
    const file = path.join(objectiveDir(s.repo, s.key), "objective.json");
    for (const ref of ["origin/HEAD", "origin", "remotes/origin/HEAD"]) {
      const base = { ...objective.base, ref };
      fs.writeFileSync(file, JSON.stringify({ ...objective, base }));
      const look = () =>
        objectiveView(realExec, s.repo, s.key, { moved: true });
      const { behind = 0 } = await look();
      const before = objectiveSignature(s.repo, [s.key], undefined);
      // As a fetch does: no branch here moves.
      const parent = `${remote}/main`;
      const next = git(
        s.bare.main,
        ...["commit-tree", "-p", parent, "-m", "next", `${parent}^{tree}`],
      ).trim();
      git(s.bare.main, "update-ref", parent, next);
      expect(objectiveSignature(s.repo, [s.key], undefined)).not.toBe(before);
      expect(await look()).toMatchObject({ behind: behind + 1 });
    }
  });

  it("compares the plan as it is once git has answered", async () => {
    const s = await setup();
    await s.objectiveOf("Another one", [["a.txt"], ["c.txt"]]);
    let finished = false;
    const slow: Exec = {
      exec: async (...args) => {
        const answer = await realExec.exec(...args);
        if (!finished) s.finish("P1", SHA);
        finished = true;
        return answer;
      },
    };
    await objectiveView(slow, s.repo, s.key);
    expect(finished).toBe(true);
    expect((await s.view()).overlaps).toEqual([]);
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
