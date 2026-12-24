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
import {
  registerHealth,
  validatorTask,
} from "../../../src/workflows/orca/health.ts";
import {
  HEALTH_NOTICE,
  type HealthAnswer,
} from "../../../src/workflows/orca/health-runner.ts";
import {
  evidenceRoot,
  fileSignal,
  healthDir,
  improvementsDir,
  outsideHealthDir,
  readEntries,
  readSignals,
  validatorLock,
} from "../../../src/workflows/orca/health-store.ts";
import { OBJECTIVE_FLAG } from "../../../src/workflows/orca/objective-child.ts";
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
const wait = { timeout: 10_000, interval: 10 };

const confirmed: HealthAnswer = {
  verdict: "confirmed",
  owner: "orca",
  cause: "The retry counts a sleep as a failure",
  improvement: "Do not count it",
  size: "small",
  evidence: ["power.log: slept"],
  confidence: 0.8,
  guess: "no_guess",
  same_as: "",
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
  const pills = () =>
    f.pi.appendEntry.mock.calls
      .filter(([type]) => type === HEALTH_NOTICE)
      .map(([, data]) => data as { id: string; text: string; level: string });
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
    sent,
    requests,
    answer: (value: unknown) => {
      reply = value;
    },
  };
}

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

  it("validates in the Pi the user sits at, and tells its chat in pills that no model reads", async () => {
    const f = await setup();
    await f.emit("session_start");
    await f.signal({ what: "the build stopped overnight" });
    await vi.waitFor(() => expect(f.pills()).toHaveLength(2), wait);
    expect(f.pills().map((pill) => pill.text.split("\n")[0])).toEqual([
      "Possible problem · the build stopped overnight",
      "Confirmed · Orca · The retry counts a sleep as a failure",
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
    await f.emit("session_start");
    expect(f.health.footer()).toBeUndefined();
    enterRoom({} as Room);
    await f.signal({ what: "odd" });
    await vi.waitFor(() => expect(f.pills()).toHaveLength(2), wait);
    expect(f.health.footer()).toBe("health 2");
    leaveRoom();
    expect(f.health.footer()).toBeUndefined();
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
