import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enterRoom,
  leaveRoom,
  type Room,
} from "../../../src/core/modal/api.ts";
import { installSetup, setupFile } from "../../../src/core/provision/api.ts";
import { installChecks } from "../../../src/workflows/orca/checks.ts";
import {
  followHealth,
  healthBoard,
  refreshHealth,
  registerHealth,
  validatorTask,
} from "../../../src/workflows/orca/health.ts";
import {
  healthPlace,
  readBoard,
} from "../../../src/workflows/orca/health-board.ts";
import {
  HEALTH_NOTICE,
  type HealthAnswer,
} from "../../../src/workflows/orca/health-runner.ts";
import {
  decide,
  evidenceRoot,
  fileSignal,
  healthDir,
  improvementsDir,
  outsideHealthDir,
  readEntries,
  readMarks,
  readSignals,
  validatorLock,
} from "../../../src/workflows/orca/health-store.ts";
import { OBJECTIVE_FLAG } from "../../../src/workflows/orca/objective-child.ts";
import { executorLock } from "../../../src/workflows/orca/objective-store.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  leaveRoom();
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const wait = { interval: 10 };

const confirmed: HealthAnswer = {
  verdict: "confirmed",
  owner: "orca",
  title: "A sleep counts as a failed retry",
  cause: "The retry counts a sleep as a failure",
  improvement: "Do not count it",
  size: "small",
  evidence: ["power.log: slept"],
  confidence: 0.8,
  guess: "no_guess",
  same_as: "",
  fix: "none",
};

/** Health wired into a recording `pi`, in a bare repository's main worktree. */
async function setup(
  options: { hosted?: string; mode?: string; cwd?: string } = {},
) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-home-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, ((...args: never[]) => unknown)[]>();
  const sent = vi.fn();
  const requests: AgentRequest[] = [];
  let reply: unknown = confirmed;
  const agent: StageRunner = async (request) => {
    requests.push(request);
    // What the validator reads is there while it runs, and only then.
    expect(
      fs.existsSync(path.join(request.options.cwd ?? "", "signal.json")),
    ).toBe(true);
    return structuredClone(reply) as never;
  };
  const pi = Object.assign(f.pi, {
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    on: (name: string, handler: (...args: never[]) => unknown) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    getFlag: (name: string) =>
      name === OBJECTIVE_FLAG ? options.hosted : undefined,
    sendMessage: sent,
    sendUserMessage: sent,
  }) as unknown as ExtensionAPI & typeof f.pi;
  const ctx = {
    ...f.ctx,
    mode: options.mode ?? "tui",
    cwd: options.cwd ?? f.ctx.cwd,
  } as ExtensionContext;
  const health = registerHealth(pi, { agent, home, platform: "linux" });
  const emit = async (name: string) => {
    for (const handler of handlers.get(name) ?? [])
      await (handler as (event: unknown, ctx: ExtensionContext) => unknown)(
        {},
        ctx,
      );
  };
  cleanups.push(() => emit("session_shutdown"));
  const signal = (params: Record<string, unknown>) =>
    tools
      .get("health_signal")
      ?.execute("call", params as never, undefined, undefined, ctx as never);
  const lines = () =>
    f.pi.appendEntry.mock.calls
      .filter(([type]) => type === HEALTH_NOTICE)
      .map(
        ([, data]) =>
          data as { id: string; text: string; level: string; closed?: string },
      );
  /** The pills of the signals, and apart the lines about live issues. */
  const pills = () => lines().filter((pill) => !pill.id.startsWith("live:"));
  const live = () => lines().filter((pill) => pill.id.startsWith("live:"));
  const statuses = new Map<string, string | undefined>();
  Object.assign(ctx.ui, {
    setStatus: (key: string, text: string | undefined) =>
      statuses.set(key, text),
  });
  return {
    ...f,
    ctx,
    home,
    dir: healthDir(f.repo.storage),
    tools,
    health,
    emit,
    signal,
    pills,
    live,
    statuses,
    sent,
    requests,
    answer: (value: unknown) => {
      reply = value;
    },
  };
}

/** Gives the repository a setup and checks that are current: no live issue. */
async function ready(f: Awaited<ReturnType<typeof setup>>) {
  await installSetup(f.pi, f.repo.root, "true\n", {
    sources: [],
    verified: "-",
  });
  await installChecks(
    f.pi,
    f.repo.root,
    [{ id: "ok", run: "true", timeout: 30, gate: "phase" }],
    { sources: [] },
  );
}
/** Lets what a look began settle, where nothing is expected to come of it. */
const refreshNothing = () => new Promise((resolve) => setImmediate(resolve));

describe("health in a session", () => {
  it("files a signal in one call that returns at once, wherever the session is", async () => {
    const f = await setup();
    const tool = f.tools.get("health_signal");
    expect(tool?.promptGuidelines?.join(" ")).toMatch(/carry on/);
    // Before any session started, and so before any validator.
    const result = await f.signal({
      what: "the check p1 can never pass",
      where: "P1",
      guess: "the plan is wrong",
      objective: "no-such-objective",
    });
    expect(result?.content).toEqual([
      {
        type: "text",
        text: "Noted. Carry on: nothing about it comes back here.",
      },
    ]);
    expect(readSignals(f.dir)).toMatchObject([
      {
        from: { kind: "session" },
        what: "the check p1 can never pass",
        where: "P1 · no-such-objective",
        guess: "the plan is wrong",
        count: 1,
      },
    ]);
    expect(readSignals(f.dir)[0].objective).toBeUndefined();
  });

  it("tells the user alone of a signal that could not be saved", async () => {
    const f = await setup();
    // Where the signals go there is a file: nothing can be saved.
    fs.mkdirSync(f.dir, { recursive: true });
    fs.writeFileSync(path.join(f.dir, "signals"), "");
    const result = await f.signal({ what: "the build stopped overnight" });
    expect(result?.content).toEqual([
      {
        type: "text",
        text: "Noted. Carry on: nothing about it comes back here.",
      },
    ]);
    expect(f.pills()).toMatchObject([
      {
        level: "warning",
        closed:
          "Could not save a report of a possible problem, so nobody looks into it",
        text: expect.stringContaining(
          "What was noticed: the build stopped overnight",
        ),
      },
    ]);
  });

  it("validates in the Pi the user sits at, and tells its chat in pills that no model reads", async () => {
    const f = await setup();
    await f.emit("session_start");
    await f.signal({ what: "the build stopped overnight" });
    await vi.waitFor(() => expect(f.pills()).toHaveLength(2), wait);
    expect(f.pills().map((pill) => pill.text.split("\n")[0])).toEqual([
      "Checking a possible problem in the background",
      expect.stringMatching(
        /^Problem found in Orca itself: A sleep counts as a failed retry · \/orca doctor H-\S+$/,
      ),
    ]);
    expect(f.sent).not.toHaveBeenCalled();
    const [request] = f.requests;
    expect(request).toMatchObject({
      stage: "health",
      options: { tools: ["read", "grep", "find", "ls"], noExtensions: true },
    });
    const task = JSON.parse(request.prompt);
    expect(task.signal.saw).toBe("the build stopped overnight");
    expect(task.files.join("\n")).toContain("orca/: the source");
    // The folder is gone with the validation; the entry about Orca is under the home.
    expect(fs.existsSync(request.options.cwd ?? "")).toBe(false);
    expect(fs.readdirSync(evidenceRoot(f.dir))).toEqual([]);
    expect(readEntries(improvementsDir(f.home))).toMatchObject([
      { about: "orca", repository: f.repo.root },
    ]);
    expect(fs.existsSync(validatorLock(f.dir))).toBe(true);
    await f.emit("session_shutdown");
    expect(fs.existsSync(validatorLock(f.dir))).toBe(false);
    // After a reload the same conversation is told nothing twice.
    await f.emit("session_start");
    await f.signal({ what: "another thing" });
    await vi.waitFor(() => expect(f.pills()).toHaveLength(4), wait);
    expect(new Set(f.pills().map((pill) => pill.id)).size).toBe(4);
  });

  it("counts in a room's footer the pills that wait in the hub's chat", async () => {
    const f = await setup();
    f.answer({ ...confirmed, verdict: "not_a_problem", owner: "none" });
    await ready(f);
    await f.emit("session_start");
    expect(f.health.footer()).toBeUndefined();
    enterRoom({} as Room);
    await f.signal({ what: "odd" });
    await vi.waitFor(() => expect(f.pills()).toHaveLength(2), wait);
    expect(f.health.footer()).toBe("health 2 new notices in the hub");
    leaveRoom();
    expect(f.health.footer()).toBeUndefined();
  });

  it("counts what is open in the footer, in the hub and in a room, and follows a mark at once", async () => {
    const f = await setup();
    await f.emit("session_start");
    // A new repository opens with what it lacks: the first stops a build.
    await vi.waitFor(
      () => expect(f.statuses.get("health")).toBe("! health 2 open"),
      wait,
    );
    expect(f.health.footer()).toBe("! health 2 open");
    expect(f.health.ids()).toEqual(["checks", "setup"]);
    expect(healthBoard()?.listing.open).toBe(2);
    const followed = vi.fn();
    const unfollow = followHealth(followed);
    decide(f.dir, "setup", { state: "dismissed", bound: "absent" });
    f.health.look();
    await vi.waitFor(
      () => expect(f.statuses.get("health")).toBe("! health 1 open"),
      wait,
    );
    expect(followed).toHaveBeenCalled();
    unfollow();
    // In a room the pills that wait in the hub's chat are counted beside it.
    f.answer({ ...confirmed, verdict: "not_a_problem", owner: "none" });
    enterRoom({} as Room);
    await f.signal({ what: "odd" });
    await vi.waitFor(() => expect(f.pills()).toHaveLength(2), wait);
    expect(f.health.footer()).toBe(
      "! health 1 open · 2 new notices in the hub",
    );
    leaveRoom();
    await ready(f);
    f.health.look();
    await vi.waitFor(
      () => expect(f.statuses.get("health")).toBeUndefined(),
      wait,
    );
    await f.emit("session_shutdown");
    expect(healthBoard()).toBeUndefined();
  });

  it("says a live issue in one line when it appears, and not again on a start, a reload or in another Pi", async () => {
    const f = await setup();
    await f.emit("session_start");
    await vi.waitFor(() => expect(f.live()).toHaveLength(1), wait);
    expect(f.live()[0]).toMatchObject({
      level: "warning",
      // One line until it is opened: the finding, and the command.
      closed:
        "Builds cannot start: this repository has no checks yet · /orca doctor says what to do",
      text: [
        "Builds cannot start: this repository has no checks yet · /orca doctor says what to do",
        "There is no setup script either: new worktrees get only the files git tracks.",
        "/orca doctor setup works out the checks and the setup script, tests them, and asks before installing.",
      ].join("\n"),
    });
    expect(f.sent).not.toHaveBeenCalled();
    // A new start, with a chat that never had the line.
    await f.emit("session_shutdown");
    f.pi.appendEntry.mockClear();
    await f.emit("session_start");
    await vi.waitFor(() => expect(healthBoard()).toBeDefined(), wait);
    await refreshHealth();
    expect(f.live()).toEqual([]);
    // One of the two is fixed and comes back: that one is news, alone.
    await ready(f);
    await refreshHealth();
    expect(f.live()).toEqual([]);
    fs.rmSync(setupFile(f.repo.root));
    await refreshHealth();
    expect(f.live().map((pill) => pill.text.split("\n")[0])).toEqual([
      "No setup script yet · builds still work · /orca doctor says what to do",
    ]);
    expect(f.live()[0].level).toBe("info");
  });

  it("says nothing again of an issue another Pi saw go, from what this one remembers of it", async () => {
    const f = await setup();
    await ready(f);
    const key = "20260102-100000-two-files";
    const records = path.join(f.repo.storage, "objectives", key);
    fs.mkdirSync(records, { recursive: true });
    fs.writeFileSync(path.join(records, "objective.json"), "{}");
    // A lock an older Orca left: no record of its owner.
    fs.mkdirSync(executorLock(f.repo, key));
    await f.emit("session_start");
    await vi.waitFor(() => expect(f.live()).toHaveLength(1), wait);
    // It is removed, and another Pi looks: the mark of what was told goes.
    fs.rmSync(executorLock(f.repo, key), { recursive: true });
    await readBoard(f.pi, await healthPlace(f.pi, f.ctx.cwd, f.home));
    expect(readMarks(f.dir).size).toBe(0);
    // A record changes: this Pi reads again with the lock it remembers.
    decide(f.dir, "H-none", { state: "done" });
    f.health.look();
    await vi.waitFor(() => expect(readMarks(f.dir).has("H-none")).toBe(true));
    await refreshNothing();
    await refreshNothing();
    expect(f.live()).toHaveLength(1);
    expect([...readMarks(f.dir).keys()]).toEqual(["H-none"]);
    // Its own next look at git sees it gone.
    await refreshHealth();
    expect(healthBoard()?.listing.open).toBe(0);
    expect(f.live()).toHaveLength(1);
  });

  it("says that a look failed until one succeeds, and keeps what it knew", async () => {
    const f = await setup();
    await f.emit("session_start");
    await vi.waitFor(() => expect(healthBoard()?.listing.open).toBe(2), wait);
    // The objectives' place is no directory: the look for old locks fails.
    const blocked = path.join(f.repo.storage, "objectives");
    fs.writeFileSync(blocked, "");
    await refreshHealth();
    expect(healthBoard()).toMatchObject({
      failed: expect.any(String),
      listing: { open: 2 },
    });
    // A record changes: read again from what it knew, and still said.
    decide(f.dir, "H-none", { state: "done" });
    f.health.look();
    await vi.waitFor(() => expect(readMarks(f.dir).has("H-none")).toBe(true));
    await refreshNothing();
    await refreshNothing();
    expect(healthBoard()).toMatchObject({
      failed: expect.any(String),
      listing: { open: 2 },
    });
    fs.rmSync(blocked);
    await refreshHealth();
    expect(healthBoard()?.failed).toBeUndefined();
    // Records that do not read: the list stays as it was, and says so.
    const entries = path.join(f.dir, "entries");
    fs.rmSync(entries, { recursive: true, force: true });
    fs.writeFileSync(entries, "");
    await refreshHealth();
    expect(healthBoard()).toMatchObject({
      failed: expect.stringMatching(/^the health records: /),
      listing: { open: 2 },
    });
    fs.rmSync(entries);
    await refreshHealth();
    expect(healthBoard()?.failed).toBeUndefined();
  });

  it("shows what git said although the marks could not be settled, and tells nothing from before", async () => {
    const f = await setup();
    await f.emit("session_start");
    await vi.waitFor(() => expect(f.live()).toHaveLength(1), wait);
    // Both are fixed, and the records stop taking writes: their place is a link.
    await ready(f);
    const moved = `${f.dir}-moved`;
    fs.renameSync(f.dir, moved);
    fs.symlinkSync(moved, f.dir);
    // The look takes the files' change with it: after it, only what is owed asks git again.
    f.health.look();
    await vi.waitFor(() => expect(healthBoard()?.failed).toBeDefined(), wait);
    expect(healthBoard()).toMatchObject({
      failed: expect.any(String),
      listing: { open: 0 },
    });
    expect(f.statuses.get("health")).toBeUndefined();
    expect(f.live()).toHaveLength(1);
    // The look is owed until it comes through whole: any change of a record asks git again.
    fs.rmSync(f.dir);
    fs.renameSync(moved, f.dir);
    decide(f.dir, "H-none", { state: "done" });
    f.health.look();
    await vi.waitFor(() => expect(healthBoard()?.failed).toBeUndefined(), wait);
    expect([...readMarks(f.dir).keys()]).toEqual(["H-none"]);
  });

  it("asks git again once the records read, after a look that their failure cut short", async () => {
    const f = await setup();
    await f.emit("session_start");
    await vi.waitFor(() => expect(healthBoard()?.listing.open).toBe(2), wait);
    // The entries do not read while the setup and the checks are installed.
    const entries = path.join(f.dir, "entries");
    fs.rmSync(entries, { recursive: true, force: true });
    fs.writeFileSync(entries, "");
    await ready(f);
    f.health.look();
    await vi.waitFor(
      () => expect(healthBoard()?.failed).toMatch(/^the health records/),
      wait,
    );
    expect(healthBoard()?.listing.open).toBe(2);
    // They read again: the next look, which no file of the setup asks for, asks git.
    fs.rmSync(entries);
    decide(f.dir, "H-none", { state: "done" });
    f.health.look();
    await vi.waitFor(
      () => expect(healthBoard()).toMatchObject({ listing: { open: 0 } }),
      wait,
    );
    expect(healthBoard()?.failed).toBeUndefined();
    expect(f.statuses.get("health")).toBeUndefined();
  });

  it("writes nothing into the chat that a terminal would obey", async () => {
    const f = await setup();
    await ready(f);
    await f.emit("session_start");
    await f.signal({ what: "odd \x1b]0;owned\x07output\x1b[2J" });
    await vi.waitFor(() => expect(f.pills()).toHaveLength(2), wait);
    expect(
      f
        .pills()
        .map((pill) => pill.text)
        .join(),
    ).not.toContain("\x1b");
  });

  it("asks git nothing on its look every second, and reads again when a record or the setup was written", async () => {
    const f = await setup();
    await ready(f);
    await f.emit("session_start");
    await vi.waitFor(() => expect(healthBoard()).toBeDefined(), wait);
    const exec = vi.spyOn(f.pi, "exec");
    const read = vi.fn();
    cleanups.push(followHealth(read));
    for (let i = 0; i < 3; i++) f.health.look();
    await refreshNothing();
    expect([exec.mock.calls.length, read.mock.calls.length]).toEqual([0, 0]);
    // A record: read again, from the files alone.
    decide(f.dir, "H-none", { state: "done" });
    f.health.look();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1), wait);
    expect(exec).not.toHaveBeenCalled();
    // The setup's file: now git is asked.
    fs.rmSync(setupFile(f.repo.root));
    f.health.look();
    await vi.waitFor(() => expect(healthBoard()?.listing.open).toBe(1), wait);
  });

  it("shows no list and sets no footer in an objective's own session", async () => {
    const hosted = "20260102-100000-two-files";
    const f = await setup({ hosted });
    await f.emit("session_start");
    await refreshNothing();
    expect([healthBoard(), f.statuses.size, f.live()]).toEqual([
      undefined,
      0,
      [],
    ]);
  });

  it("only signals from an objective's own session, which never validates", async () => {
    const hosted = "20260102-100000-two-files";
    const f = await setup({ hosted });
    fs.mkdirSync(path.join(f.repo.storage, "objectives", hosted), {
      recursive: true,
    });
    vi.useFakeTimers();
    await f.emit("session_start");
    await f.signal({ what: "the reviewer repeats itself" });
    expect(readSignals(f.dir)).toMatchObject([{ objective: hosted }]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fs.existsSync(validatorLock(f.dir))).toBe(false);
    expect(f.requests).toEqual([]);
    expect(f.pills()).toEqual([]);
  });

  it("validates nothing in a Pi nobody sits at", async () => {
    const f = await setup({ mode: "rpc" });
    fileSignal(f.dir, { from: { kind: "orca" }, what: "odd" });
    vi.useFakeTimers();
    await f.emit("session_start");
    await vi.advanceTimersByTimeAsync(3000);
    expect(fs.existsSync(validatorLock(f.dir))).toBe(false);
    expect(f.requests).toEqual([]);
  });

  it("answers the model the same when nothing can be filed", async () => {
    const f = await setup();
    // A file where the directory would be.
    fs.mkdirSync(path.dirname(f.dir), { recursive: true });
    fs.writeFileSync(f.dir, "");
    const result = await f.signal({ what: "the reviewer repeats itself" });
    expect(result?.content).toEqual([
      {
        type: "text",
        text: "Noted. Carry on: nothing about it comes back here.",
      },
    ]);
  });

  it("files nothing under a home that is itself a checkout", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-plain-"));
    cleanups.push(() => fs.rmSync(plain, { recursive: true, force: true }));
    const f = await setup({ cwd: plain });
    fs.mkdirSync(path.join(f.home, ".git"));
    await f.emit("session_start");
    await f.signal({ what: "odd" });
    expect(fs.existsSync(path.join(f.home, ".orca"))).toBe(false);
  });

  it("keeps the health of a directory without a bare layout under the home", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-plain-"));
    cleanups.push(() => fs.rmSync(plain, { recursive: true, force: true }));
    const f = await setup({ cwd: plain });
    f.answer({ ...confirmed, owner: "project" });
    await f.emit("session_start");
    await f.signal({ what: "odd here" });
    const dir = outsideHealthDir(f.home, path.resolve(plain));
    await vi.waitFor(() => expect(readEntries(dir)).toHaveLength(1), wait);
    expect(readSignals(f.dir)).toEqual([]);
    expect(f.requests[0].options.cwd?.startsWith(evidenceRoot(dir))).toBe(true);
  });

  it("gives the validator the note, what it may read and what is logged already", () => {
    const signal = fileSignal(
      path.join(
        fs.mkdtempSync(path.join(os.tmpdir(), "orca-health-task-")),
        "h",
      ),
      {
        from: { kind: "agent", stage: "implement" },
        objective: "o1",
        phase: "P2",
        what: "saw it",
        guess: "a guess",
      },
    );
    const task = JSON.parse(
      validatorTask(
        { ...signal, count: 3, early: { at: "t0", summary: "it still ran" } },
        ["signal.json: the signal"],
        [{ id: "H-1", about: "orca", cause: "a cause" }],
        new Date("2026-01-02T10:00:00Z"),
      ),
    );
    expect(task).toMatchObject({
      now: "2026-01-02T10:00:00.000Z",
      signal: {
        noticedBy: "agent",
        stage: "implement",
        objective: "o1",
        phase: "P2",
        saw: "saw it",
        guess: "a guess",
        timesSeen: 3,
      },
      files: ["signal.json: the signal"],
      openEntries: [{ id: "H-1", about: "orca", cause: "a cause" }],
    });
    expect(task.earlier).toMatch(/too early to tell: it still ran/);
  });
});
