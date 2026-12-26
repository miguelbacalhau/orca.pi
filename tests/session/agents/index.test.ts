import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifications } from "../../../src/core/notifications/api.ts";
import agentsExtension from "../../../src/session/agents/index.ts";
import { logs, store } from "../../../src/session/agents/logs.ts";
import { spawnOptions } from "../../../src/session/agents/spawn.ts";
import {
  type ConventionalRepo,
  createConventionalRepo,
  exec,
} from "../../core/worktree/fixture.ts";
import { logRootOf } from "../../log-root.ts";
import { liveAgent } from "./fixture.ts";

vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pruneLiveAgents: vi.fn(),
  liveAgents: vi.fn(() => []),
  subscribeLiveAgents: vi.fn(() => () => {}),
  openMainRecording: vi.fn(
    (
      await importOriginal<{
        openMainRecording: (...args: never[]) => unknown;
      }>()
    ).openMainRecording,
  ),
}));

const {
  liveAgents,
  openMainRecording,
  pruneLiveAgents,
  readRecording,
  subscribeLiveAgents,
} = await import("../../../src/core/subagents/api.ts");

type Handler = (event: unknown, ctx: unknown) => unknown;

/** A recording `pi` over real git whose handlers can be fired by event name. */
function fakePi(run: typeof exec.exec = exec.exec) {
  const calls: Array<[string, string]> = [];
  const handlers = new Map<string, Handler>();
  const appendEntry = vi.fn();
  const pi = {
    exec: run,
    appendEntry,
    registerEntryRenderer: (type: string) => {
      calls.push(["registerEntryRenderer", type]);
    },
    on: (event: string, handler: Handler) => {
      calls.push(["on", event]);
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  agentsExtension(pi);
  const fire = (event: string, payload: object, ctx: unknown) =>
    handlers.get(event)?.({ type: event, ...payload }, ctx);
  return { calls, handlers, fire, appendEntry };
}

/** The turns pi already holds for the session: never to be recorded again. */
const EARLIER = [
  { type: "message", message: { role: "user", content: "an earlier turn" } },
  {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "an earlier reply" }],
    },
  },
];

function fakeCtx(cwd: string, mode: string, id: string) {
  const notify = vi.fn();
  const getEntries = vi.fn(() => EARLIER);
  const ctx = {
    cwd,
    mode,
    // pi's `notify` is a no-op without a UI.
    hasUI: mode === "tui" || mode === "rpc",
    model: { provider: "anthropic", id: "claude" },
    thinkingLevel: "high",
    ui: { notify },
    sessionManager: {
      getSessionId: () => id,
      getSessionFile: () => `/sessions/${id}.jsonl`,
      getEntries,
      getBranch: getEntries,
      buildContextEntries: getEntries,
    },
  } as unknown as ExtensionContext;
  return { ctx, notify, getEntries };
}

function records(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function recordingFile(): string {
  const current = logs.get();
  if (current?.recording === undefined) throw new Error("no main recording");
  return path.join(current.root, `${current.recording}.jsonl`);
}

describe("agents session wiring", () => {
  let repo: ConventionalRepo;

  beforeEach(() => {
    repo = createConventionalRepo();
    vi.mocked(pruneLiveAgents).mockClear();
    vi.mocked(subscribeLiveAgents).mockClear();
  });

  afterEach(() => {
    store.set(undefined);
    vi.unstubAllEnvs();
    repo.cleanup();
  });

  it("registers the agents notices and its session hooks", () => {
    expect(fakePi().calls).toEqual([
      ["registerEntryRenderer", "agents:notice"],
      ["on", "session_start"],
      ["on", "message_end"],
      ["on", "tool_execution_end"],
      ["on", "session_compact"],
      ["on", "session_compact_failed"],
      ["on", "session_shutdown"],
    ]);
  });

  it.each([
    ["tui", 1, 0],
    ["rpc", 0, 1],
    ["print", 0, 0],
  ])(
    "tells of a subagent that failed in %s mode: %i among the notifications, %i in the chat",
    async (mode, times, lines) => {
      const { fire, appendEntry } = fakePi();
      const { ctx } = fakeCtx(repo.root, mode, "s1");
      await fire("session_start", { reason: "startup" }, ctx);
      vi.mocked(liveAgents).mockReturnValue([
        liveAgent("lost", { status: "failed" }),
      ]);
      const failed = () =>
        notifications().filter(({ source }) => source === "agent");
      expect(failed().map(({ id }) => id)).toEqual(times ? ["lost"] : []);
      // Where nobody has that list, as in an objective's own session, the
      // chat says it, which is all its reader has.
      for (const [, changed] of vi.mocked(subscribeLiveAgents).mock.calls)
        (changed as () => void)();
      expect(vi.mocked(subscribeLiveAgents).mock.calls).toHaveLength(
        times + lines,
      );
      expect(appendEntry).toHaveBeenCalledTimes(lines);
      // A session that ended has none.
      fire("session_shutdown", {}, ctx);
      expect(failed()).toEqual([]);
      vi.mocked(liveAgents).mockReturnValue([]);
      vi.mocked(subscribeLiveAgents).mockClear();
    },
  );

  it("makes every new session the live registry's current one, TUI or not", async () => {
    const { fire } = fakePi();
    await fire(
      "session_start",
      { reason: "startup" },
      fakeCtx(repo.root, "print", "s1").ctx,
    );
    await fire(
      "session_start",
      { reason: "new" },
      fakeCtx(repo.root, "tui", "s2").ctx,
    );
    fire("session_shutdown", {}, fakeCtx(repo.root, "tui", "s2").ctx);
    expect(vi.mocked(pruneLiveAgents).mock.calls).toEqual([["s1"], ["s2"]]);
  });

  it.each(["print", "json", "rpc", "tui"])(
    "opens the session's own recording in the shared log root in %s mode, and closes it on shutdown",
    async (mode) => {
      const { fire } = fakePi();
      const { ctx } = fakeCtx(repo.root, mode, "pi-1");
      await fire("session_start", { reason: "startup" }, ctx);

      const root = logRootOf(path.join(repo.root, ".git"));
      expect(logs.get()?.root).toBe(root);
      const file = recordingFile();
      expect(path.dirname(file)).toBe(root);
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(records(file)).toEqual([
        expect.objectContaining({
          type: "session.start",
          harness: "pi",
          model: "anthropic/claude",
          thinking: "high",
          cwd: repo.root,
          session: {
            id: "pi-1",
            file: "/sessions/pi-1.jsonl",
            reason: "startup",
          },
        }),
      ]);
      // A child spawned now is recorded beside it and names it as its parent.
      expect(spawnOptions(ctx)).toMatchObject({
        logRoot: root,
        recording: logs.get()?.recording,
      });

      fire("session_shutdown", { reason: "quit" }, ctx);
      expect(readRecording(file)).toMatchObject({
        main: true,
        status: "completed",
      });
      expect(logs.get()).toEqual({
        root,
        place: path.join(repo.root, ".git", "orca", "logs"),
      });
    },
  );

  it.each(["reload", "resume", "fork"])(
    "adds no earlier turn to a recording on %s: only what the instance sees happen",
    async (reason) => {
      // The instance before the replacement, with a turn of its own.
      const before = fakePi();
      const first = fakeCtx(repo.root, "tui", "pi-1");
      await before.fire("session_start", { reason: "startup" }, first.ctx);
      const firstFile = recordingFile();
      before.fire(
        "message_end",
        { message: { role: "user", content: "an earlier turn" } },
        first.ctx,
      );
      before.fire("session_shutdown", { reason }, first.ctx);
      const settled = fs.readFileSync(firstFile, "utf8");
      expect(records(firstFile).map((record) => record.type)).toEqual([
        "session.start",
        "message",
        "session.end",
      ]);

      // The replacement re-imports the extension: a new instance, the same
      // pi session (or its fork), whose entries hold the earlier turns.
      const after = fakePi();
      const next = fakeCtx(repo.root, "tui", "pi-1");
      await after.fire(
        "session_start",
        { reason, previousSessionFile: "/sessions/pi-1.jsonl" },
        next.ctx,
      );
      const file = recordingFile();
      expect(file).not.toBe(firstFile);
      // Nothing was read back from pi's session, and nothing was backfilled.
      expect(next.getEntries).not.toHaveBeenCalled();
      expect(records(file)).toEqual([
        expect.objectContaining({
          type: "session.start",
          session: { id: "pi-1", file: "/sessions/pi-1.jsonl", reason },
        }),
      ]);
      // The recording the earlier instance closed is left exactly as it was.
      expect(fs.readFileSync(firstFile, "utf8")).toBe(settled);

      after.fire(
        "message_end",
        { message: { role: "user", content: "a new turn" } },
        next.ctx,
      );
      after.fire("session_shutdown", { reason: "quit" }, next.ctx);
      const written = records(file);
      expect(written.map((record) => record.type)).toEqual([
        "session.start",
        "message",
        "session.end",
      ]);
      expect(JSON.stringify(written)).not.toContain("an earlier");
      // Two recordings, one pi session; each holds the earlier turn at most once.
      const all = fs
        .readdirSync(path.dirname(file))
        .map((name) =>
          fs.readFileSync(path.join(path.dirname(file), name), "utf8"),
        )
        .join("");
      expect(all.match(/an earlier turn/g)).toHaveLength(1);
    },
  );

  it("records live messages, tool results and compactions once each", async () => {
    const { fire } = fakePi();
    const { ctx } = fakeCtx(repo.root, "tui", "pi-1");
    await fire("session_start", { reason: "startup" }, ctx);
    const file = recordingFile();
    fire(
      "message_end",
      {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
          usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
        },
      },
      ctx,
    );
    fire(
      "tool_execution_end",
      { toolCallId: "c1", toolName: "bash", result: {}, isError: true },
      ctx,
    );
    fire("session_compact", { reason: "manual", compactionEntry: {} }, ctx);
    fire("session_shutdown", { reason: "quit" }, ctx);
    expect(records(file).map((record) => record.type)).toEqual([
      "session.start",
      "message",
      "tool.result",
      "notice",
      "session.end",
    ]);
    expect(readRecording(file)?.usage).toEqual({
      input: 3,
      output: 4,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it("says so, and records nothing in the checkout, when the log root cannot be written", async () => {
    const { fire } = fakePi();
    const { ctx, notify } = fakeCtx(repo.root, "tui", "pi-1");
    // A file where the agent directory would be, beside the checkout.
    const agentDir = `${repo.root}-agent`;
    fs.writeFileSync(agentDir, "");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    await fire("session_start", { reason: "startup" }, ctx);
    fs.rmSync(agentDir);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^This session is not recorded: /),
      "warning",
    );
    expect(logs.get()).toEqual({
      root: logRootOf(path.join(repo.root, ".git"), agentDir),
      place: path.join(repo.root, ".git", "orca", "logs"),
    });
    // Later events and the shutdown have nothing to write to, and say nothing more.
    fire("message_end", { message: { role: "user", content: "hi" } }, ctx);
    fire("session_shutdown", { reason: "quit" }, ctx);
    expect(notify).toHaveBeenCalledOnce();
    const everything = fs.readdirSync(repo.root, { recursive: true });
    expect(
      everything.filter((name) => String(name).endsWith(".jsonl")),
    ).toEqual([]);
  });

  describe("without a UI", () => {
    let stderr: ReturnType<typeof vi.spyOn>;
    const said = () =>
      stderr.mock.calls.map((call: unknown[]) => String(call[0]));

    beforeEach(() => {
      stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    });

    afterEach(() => {
      stderr.mockRestore();
      vi.mocked(openMainRecording).mockClear();
    });

    it("says on stderr that the recording could not be opened", async () => {
      const { fire } = fakePi();
      const { ctx, notify } = fakeCtx(repo.root, "print", "pi-1");
      const agentDir = `${repo.root}-agent`;
      fs.writeFileSync(agentDir, "");
      vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
      await fire("session_start", { reason: "startup" }, ctx);
      fs.rmSync(agentDir);
      expect(said()).toEqual([
        expect.stringMatching(/^orca: This session is not recorded: .+\n$/),
      ]);
      expect(notify).not.toHaveBeenCalled();
    });

    it("says once that a write failed, then stops writing and ends quietly", async () => {
      const { fire } = fakePi();
      const { ctx, notify } = fakeCtx(repo.root, "json", "pi-1");
      const event = vi.fn(() => {
        throw new Error("ENOSPC: no space left on device, write");
      });
      const close = vi.fn(() => {
        throw new Error("ENOSPC: no space left on device, write");
      });
      vi.mocked(openMainRecording).mockReturnValueOnce({
        id: "main-1",
        file: "/nowhere/main-1.jsonl",
        event,
        close,
      });
      await fire("session_start", { reason: "startup" }, ctx);
      const message = { message: { role: "user", content: "hi" } };
      fire("message_end", message, ctx);
      fire("message_end", message, ctx);
      fire("session_shutdown", { reason: "quit" }, ctx);
      expect(event).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(said()).toEqual([
        "orca: Recording this session failed: ENOSPC: no space left on device, write\n",
      ]);
      expect(notify).not.toHaveBeenCalled();
    });

    it("says that the recording could not be ended, which would otherwise read as running for good", async () => {
      const { fire } = fakePi();
      const { ctx } = fakeCtx(repo.root, "print", "pi-1");
      vi.mocked(openMainRecording).mockReturnValueOnce({
        id: "main-1",
        file: "/nowhere/main-1.jsonl",
        event: () => {},
        close: () => {
          throw new Error("ENOSPC: no space left on device, write");
        },
      });
      await fire("session_start", { reason: "startup" }, ctx);
      fire("session_shutdown", { reason: "quit" }, ctx);
      expect(said()).toEqual([
        "orca: Ending this session's recording failed: ENOSPC: no space left on device, write\n",
      ]);
      expect(logs.get()?.recording).toBeUndefined();

      // In the TUI the same failure is a warning there, and stderr stays clean.
      stderr.mockClear();
      const tui = fakeCtx(repo.root, "tui", "pi-2");
      vi.mocked(openMainRecording).mockReturnValueOnce({
        id: "main-2",
        file: "/nowhere/main-2.jsonl",
        event: () => {},
        close: () => {
          throw new Error("EIO");
        },
      });
      await fire("session_start", { reason: "startup" }, tui.ctx);
      fire("session_shutdown", { reason: "quit" }, tui.ctx);
      expect(tui.notify).toHaveBeenCalledExactlyOnceWith(
        "Ending this session's recording failed: EIO",
        "warning",
      );
      expect(said()).toEqual([]);
    });
  });

  it("opens nothing when the session shuts down while git is still being asked", async () => {
    // Git answers only when released, as it does under a deferred switch.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deferred: typeof exec.exec = async (...args) => {
      await held;
      return exec.exec(...args);
    };
    const { fire } = fakePi(deferred);
    const { ctx, notify } = fakeCtx(repo.root, "tui", "pi-1");
    vi.mocked(openMainRecording).mockClear();
    const starting = fire("session_start", { reason: "startup" }, ctx);
    fire("session_shutdown", { reason: "quit" }, ctx);
    release();
    await starting;
    expect(openMainRecording).not.toHaveBeenCalled();
    expect(logs.get()?.recording).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(
      fs
        .readdirSync(repo.root, { recursive: true })
        .filter((name) => String(name).endsWith(".jsonl")),
    ).toEqual([]);

    // A start that a later start overtook opens nothing either: one
    // recording per instance, and it is the later one's.
    let releaseFirst: () => void = () => {};
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const staggered: typeof exec.exec = async (...args) => {
      if (calls++ === 0) await first;
      return exec.exec(...args);
    };
    const again = fakePi(staggered);
    const stale = again.fire("session_start", { reason: "startup" }, ctx);
    await again.fire("session_start", { reason: "reload" }, ctx);
    const current = logs.get()?.recording;
    expect(current).toBeDefined();
    releaseFirst();
    await stale;
    expect(openMainRecording).toHaveBeenCalledOnce();
    expect(logs.get()?.recording).toBe(current);
    again.fire("session_shutdown", { reason: "quit" }, ctx);
  });
});
