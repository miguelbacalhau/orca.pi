import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type TSchema, Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ExecutionScope,
  ManualRecovery,
  withExecutionScope,
} from "../../../src/core/execution/api.ts";
import type { SessionRecord } from "../../../src/core/subagents/events.ts";
import { createClaudeAdapter } from "../../../src/core/subagents/harness/claude.ts";
import {
  injectedSystem,
  LaunchCancelled,
} from "../../../src/core/subagents/harness/host.ts";
import type {
  HarnessAdapter,
  HarnessContext,
  HarnessLaunch,
  HarnessRequest,
} from "../../../src/core/subagents/harness/types.ts";
import { liveAgent } from "../../../src/core/subagents/live.ts";
import {
  type RecordingSummary,
  readRecording,
  readRecordings,
  recordingFile,
  replayRecording,
} from "../../../src/core/subagents/recording.ts";
import {
  openSubagentSession,
  type RunSubagentConfig,
  runSubagent,
  type SpawnChildOptions,
  type SpawnedChild,
} from "../../../src/core/subagents/runner.ts";
import { withSpawnScope } from "../../../src/core/subagents/scope.ts";
import type { TranscriptEntry } from "../../../src/core/subagents/transcript.ts";
import type {
  AgentDefinition,
  SpawnOptions,
} from "../../../src/core/subagents/types.ts";
import { addUsage } from "../../../src/core/subagents/usage.ts";
import { alive, leftBehind } from "../execution/left-behind.ts";
import {
  piCompaction,
  piReply,
  type RpcTurn,
  rpcSpawn,
} from "./fixtures/rpc.ts";

/** While set, every recording write fails with it, as a full disk would. */
const writeFailure = vi.hoisted(() => ({
  error: undefined as Error | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
      if (writeFailure.error !== undefined) throw writeFailure.error;
      return actual.writeSync(...args);
    }) as typeof actual.writeSync,
  };
});

/** The lifeline a gated child reads: every write, and whether it was ended. */
class FakeStdin extends EventEmitter {
  writes: string[] = [];
  ended = false;
  destroyed = false;
  write(data: string): boolean {
    this.writes.push(data);
    return true;
  }
  end(data?: string): void {
    if (data) this.writes.push(data);
    this.ended = true;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

/** A child process stand-in the tests drive by hand; no real pi is ever spawned. */
class FakeChild implements SpawnedChild {
  pid: number | undefined = 4321;
  killed = false;
  /** The gate's permit and lifeline. */
  stdin = new FakeStdin();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  /** The command's own stdin. */
  protocol = new FakeStdin();
  stdio = [this.stdin, this.stdout, this.stderr, null, this.protocol];
  /** Every signal `kill()` was called with, in order. */
  signals: string[] = [];
  /** Signals `kill()` reports as undeliverable, like a real EPERM. */
  undeliverableSignals = new Set<string>();
  private readonly events = new EventEmitter();

  on(event: string, listener: (...args: never[]) => void): unknown {
    this.events.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  kill(signal?: NodeJS.Signals): boolean {
    const sent = signal ?? "SIGTERM";
    this.signals.push(sent);
    if (this.undeliverableSignals.has(sent)) return false;
    this.killed = true;
    return true;
  }

  emitSpawn(): void {
    this.events.emit("spawn");
  }

  emitStdout(chunk: string): void {
    this.stdout.emit("data", Buffer.from(chunk, "utf8"));
  }

  emitStdoutBytes(chunk: Buffer): void {
    this.stdout.emit("data", chunk);
  }

  emitStderrBytes(chunk: Buffer): void {
    this.stderr.emit("data", chunk);
  }

  emitStderr(chunk: string): void {
    this.stderr.emit("data", Buffer.from(chunk, "utf8"));
  }

  emitClose(code: number | null): void {
    this.events.emit("close", code);
  }

  emitError(error: Error): void {
    this.events.emit("error", error);
  }
}

interface SpawnCall {
  /** The command behind the gate, and its own arguments. */
  command: string;
  args: string[];
  /** What was actually spawned: the shell running the gate. */
  shell: string;
  options: SpawnChildOptions;
}

/** Reads the gated command out of the `/bin/sh -c <gate> orca-child …` argv. */
function gatedCall(
  shell: string,
  args: string[],
  options: SpawnChildOptions,
): SpawnCall {
  expect(args[0]).toBe("-c");
  expect(args[2]).toBe("orca-child");
  return { command: String(args[3]), args: args.slice(4), shell, options };
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-runner-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  // Every test starts with an empty live registry.
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/live-agents/2")
  ];
});

afterEach(() => {
  writeFailure.error = undefined;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: "My Agent",
    description: "Does a thing",
    systemPrompt: "be helpful",
    ...overrides,
  };
}

interface RunFixture {
  handle: ReturnType<typeof runSubagent>;
  child: FakeChild;
  call: SpawnCall;
  parentCwd: string;
}

/** Runs a subagent against a fake child and returns everything the tests assert on. */
async function run(
  config: Partial<Omit<RunSubagentConfig, "opts">> & {
    opts?: Partial<SpawnOptions>;
  } = {},
  child = new FakeChild(),
): Promise<RunFixture> {
  const parentCwd = config.parentCwd ?? makeTempDir();
  const calls: SpawnCall[] = [];
  const handle = runSubagent(
    {
      definition: config.definition ?? definition(),
      opts: { prompt: "do the thing", ...config.opts },
      parentCwd,
      logRoot: config.logRoot ?? makeTempDir(),
      ...(config.parentRecording !== undefined
        ? { parentRecording: config.parentRecording }
        : {}),
      ...(config.parentModel !== undefined
        ? { parentModel: config.parentModel }
        : {}),
      ...(config.parentThinking !== undefined
        ? { parentThinking: config.parentThinking }
        : {}),
      ...(config.sessionId !== undefined
        ? { sessionId: config.sessionId }
        : {}),
    },
    {
      spawn: (command, args, options) => {
        calls.push(gatedCall(command, args, options));
        return child;
      },
    },
  );
  // The launch starts a microtask after the handle is returned.
  await Promise.resolve();
  const call = calls[0];
  if (!call) throw new Error("spawn was never called");
  return { handle, child, call, parentCwd };
}

/**
 * The schema'd twin of `run()`. The config literal stays un-annotated on
 * purpose: only its inferred type resolves the schema overload, so `handle`
 * comes back as the structured handle the callers actually get.
 */
async function runStructured<T extends TSchema>(
  schema: T,
  config: Partial<Omit<RunSubagentConfig, "opts" | "outputSchema">> & {
    opts?: Partial<SpawnOptions>;
  } = {},
  child = new FakeChild(),
) {
  const parentCwd = config.parentCwd ?? makeTempDir();
  const calls: SpawnCall[] = [];
  const handle = runSubagent(
    {
      definition: config.definition ?? definition(),
      opts: { prompt: "do the thing", ...config.opts },
      parentCwd,
      logRoot: config.logRoot ?? makeTempDir(),
      outputSchema: schema,
    },
    {
      spawn: (command, args, options) => {
        calls.push(gatedCall(command, args, options));
        return child;
      },
    },
  );
  // The launch starts a microtask after the handle is returned.
  await Promise.resolve();
  const call = calls[0];
  if (!call) throw new Error("spawn was never called");
  return { handle, child, call, parentCwd };
}

/** The recording as a listing reads it: its first record and its last. */
function readSidecar(handle: { sessionFile: string }): RecordingSummary {
  const summary = readRecording(handle.sessionFile);
  if (summary === undefined) throw new Error("not a recording");
  return summary;
}

/** Every complete record of the recording, in file order. */
function readRecords(handle: { sessionFile: string }): SessionRecord[] {
  const lines = fs.readFileSync(handle.sessionFile, "utf8").split("\n");
  lines.pop();
  return lines.map((line) => JSON.parse(line) as SessionRecord);
}

/**
 * The recording read as a plain trace: assistant text verbatim, a marker per
 * tool call and result, and each notice line under its level.
 */
function readOutput(handle: { sessionFile: string }): string {
  const lines: string[] = [];
  for (const record of readRecords(handle)) {
    if (record.type === "message" && record.role === "assistant") {
      for (const block of record.content) {
        if (block.type === "text") lines.push(block.text);
        else if (block.type === "toolCall")
          lines.push(`[tool] ${block.name} ${JSON.stringify(block.arguments)}`);
      }
    } else if (record.type === "tool.result") {
      lines.push(
        `[tool done] ${record.name}${record.isError ? " (error)" : ""}`,
      );
    } else if (record.type === "notice") {
      for (const line of record.lines) lines.push(`[${record.level}] ${line}`);
    }
  }
  return lines.map((line) => `${line}\n`).join("");
}

/** The promise's value if it has already settled, otherwise `"pending"`. */
function raceSettled(promise: Promise<unknown>): Promise<unknown> {
  return Promise.race([promise, Promise.resolve("pending")]);
}

/** One line of the child's `--mode json` stdout carrying assistant text. */
function assistantEvent(text: string): string {
  return JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
}

/** An assistant `message_end` whose reply ended in `stopReason`. */
function failedAssistantEvent(
  stopReason: "error" | "aborted",
  errorMessage?: string,
): string {
  return JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      stopReason,
      ...(errorMessage === undefined ? {} : { errorMessage }),
    },
  });
}

/** The value following `flag` in an argv, or undefined when the flag is absent. */
function argAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

describe("runSubagent argument resolution", () => {
  it.each([
    {
      source: "per-spawn options",
      definition: { model: "def/model", thinking: "low" as const },
      opts: { model: "opt/model", thinking: "high" as const },
      parent: true,
      model: "opt/model",
      thinking: "high",
    },
    {
      source: "the definition",
      definition: { model: "def/model", thinking: "low" as const },
      opts: {},
      parent: true,
      model: "def/model",
      thinking: "low",
    },
    {
      source: "the parent session",
      definition: {},
      opts: {},
      parent: true,
      model: "parent/model",
      thinking: "medium",
    },
    {
      source: "no source",
      definition: {},
      opts: {},
      parent: false,
      model: undefined,
      thinking: undefined,
    },
  ])("resolves model and thinking from $source", async (row) => {
    const { call, child, handle } = await run({
      definition: definition(row.definition),
      opts: row.opts,
      ...(row.parent
        ? { parentModel: "parent/model", parentThinking: "medium" as const }
        : {}),
    });

    expect(call.command).toBe("pi");
    expect(call.args.slice(0, 4)).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
    ]);
    expect(call.args).not.toContain("do the thing");
    expect(child.protocol.writes).toEqual(["do the thing"]);
    expect(child.protocol.ended).toBe(true);
    expect(argAfter(call.args, "--model")).toBe(row.model);
    expect(argAfter(call.args, "--thinking")).toBe(row.thinking);
    if (row.model === undefined) {
      expect(call.args).not.toContain("--model");
      expect(call.args).not.toContain("--thinking");
    }
    expect(readSidecar(handle).model).toBe(row.model ?? null);
  });

  it("passes the system prompt through a temp file that exists while the child runs, and omits a blank one", async () => {
    const { call, child, handle } = await run({
      definition: definition({ systemPrompt: "you are terse" }),
    });

    const promptFile = argAfter(call.args, "--append-system-prompt");
    expect(promptFile).toBeDefined();
    expect(fs.readFileSync(String(promptFile), "utf8")).toBe("you are terse");

    child.emitClose(0);
    await handle.wait();
    expect(fs.existsSync(String(promptFile))).toBe(false);

    const blank = await run({
      definition: definition({ systemPrompt: "   " }),
    });
    expect(blank.call.args).not.toContain("--append-system-prompt");
  });

  it("runs the child in opts.cwd, else the parent cwd, while its recording goes to the log root", async () => {
    const childCwd = makeTempDir();
    const logRoot = path.join(makeTempDir(), "orca", "logs");
    const { call, handle, parentCwd } = await run({
      opts: { cwd: childCwd },
      logRoot,
    });

    expect(call.options.cwd).toBe(childCwd);
    expect(handle.sessionFile).toBe(path.join(logRoot, `${handle.id}.jsonl`));
    // Private to its owner, and in neither directory the child or its parent work in.
    expect(fs.statSync(logRoot).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(logRoot)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(handle.sessionFile).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(childCwd)).toEqual([]);
    expect(fs.readdirSync(parentCwd)).toEqual([]);
    expect(readSidecar(handle).cwd).toBe(childCwd);
    expect(call.options.shell).toBe(false);
    // Fd 0 is the gate's permit and lifeline; pi itself reads fd 4.
    expect(call.shell).toBe("/bin/sh");
    expect(call.options.stdio).toEqual([
      "pipe",
      "pipe",
      "pipe",
      "ignore",
      "pipe",
    ]);
    expect(call.options.detached).toBe(true);

    const noOverride = await run();
    expect(noOverride.call.options.cwd).toBe(noOverride.parentCwd);
  });
});

describe("runSubagent output tee", () => {
  it("transcribes stdout chunks split mid-JSON and flushes a trailing partial line", async () => {
    const { handle, child } = await run();
    const first = assistantEvent("hello");

    child.emitStdout(first.slice(0, 20));
    child.emitStdout(`${first.slice(20)}\n`);
    // No trailing newline: only the close-time flush can render this one.
    child.emitStdout(assistantEvent("done"));
    expect(readOutput(handle)).toBe("hello\n");

    child.emitClose(0);
    await handle.wait();
    expect(readOutput(handle)).toBe("hello\ndone\n");
  });

  it("decodes multibyte characters split across stdout and stderr chunks", async () => {
    const { handle, child } = await run();
    const bytes = Buffer.from(`${assistantEvent("olá — ✓ 🎉")}\n`, "utf8");
    // Cut inside the four-byte emoji and inside the three-byte check mark.
    const emoji = bytes.indexOf(Buffer.from("🎉", "utf8"));
    const check = bytes.indexOf(Buffer.from("✓", "utf8"));
    child.emitStdoutBytes(bytes.subarray(0, check + 1));
    child.emitStdoutBytes(bytes.subarray(check + 1, emoji + 2));
    child.emitStdoutBytes(bytes.subarray(emoji + 2));
    const errBytes = Buffer.from("naïve\n", "utf8");
    const cut = errBytes.indexOf(Buffer.from("ï", "utf8")) + 1;
    child.emitStderrBytes(errBytes.subarray(0, cut));
    child.emitStderrBytes(errBytes.subarray(cut));
    child.emitClose(0);

    expect(readOutput(handle)).toBe("olá — ✓ 🎉\n[stderr] naïve\n");
    await expect(handle.wait()).resolves.toMatchObject({
      output: "olá — ✓ 🎉",
    });
  });

  it("marks stderr lines and flushes an unterminated trailing fragment", async () => {
    const { handle, child } = await run();

    child.emitStderr("boom\n");
    child.emitStderr("\n");
    expect(readOutput(handle)).toBe("[stderr] boom\n");

    child.emitStderr("half a line");
    child.emitClose(1);
    expect(readOutput(handle)).toBe("[stderr] boom\n[stderr] half a line\n");
  });
});

describe("runSubagent lifecycle", () => {
  it("lists a running recording before the child finishes", async () => {
    const { handle } = await run({ parentModel: "parent/model" });

    const meta = readSidecar(handle);
    expect(meta).toMatchObject({
      id: handle.id,
      name: "My Agent",
      description: "Does a thing",
      harness: "pi",
      model: "parent/model",
      status: "running",
    });
    expect(meta.endedAt).toBeUndefined();
    expect(Date.parse(meta.startedAt)).not.toBeNaN();
  });

  it("has the recording, with its header and the turn's input, before the handle is returned", () => {
    const parentCwd = makeTempDir();
    const schema = Type.Object({ answer: Type.Number() });
    const handle = runSubagent(
      {
        definition: definition(),
        opts: { prompt: "do the thing", tools: ["read"], thinking: "low" },
        parentCwd,
        logRoot: makeTempDir(),
        outputSchema: schema,
      },
      { spawn: () => new FakeChild() },
    );
    // Nothing has launched yet: the file is whole all the same.
    expect(fs.readFileSync(handle.sessionFile, "utf8").endsWith("\n")).toBe(
      true,
    );
    expect(fs.statSync(handle.sessionFile).mode & 0o777).toBe(0o600);
    expect(readRecords(handle)).toMatchObject([
      {
        seq: 0,
        type: "session.start",
        id: handle.id,
        harness: "pi",
        thinking: "low",
        agent: "My Agent",
        description: "Does a thing",
        cwd: parentCwd,
      },
      {
        seq: 1,
        type: "session.input",
        prompt: "do the thing",
        instructions: "be helpful",
        schema: { type: "object" },
        cwd: parentCwd,
        tools: ["read"],
      },
    ]);
    expect(readSidecar(handle).status).toBe("running");
    handle.kill();
  });

  it("writes token totals, and no cost, into the recording and the result on every outcome", async () => {
    const spent = (text: string, input: number, cost: number) =>
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
          usage: {
            input,
            output: 2,
            cacheRead: 3,
            cacheWrite: 4,
            cost: { total: cost },
          },
        },
      });
    const outcomes = [
      ["completed", (c: FakeChild) => c.emitClose(0)],
      ["failed", (c: FakeChild) => c.emitClose(1)],
    ] as const;
    for (const [status, finish] of outcomes) {
      const { handle, child } = await run();
      child.emitStdout(`${spent("one", 10, 0.5)}\n${spent("two", 5, 0.25)}\n`);
      finish(child);
      const usage = { input: 15, output: 4, cacheRead: 6, cacheWrite: 8 };
      const result = await handle.wait();
      expect(result).toMatchObject({ status });
      expect(result.usage).toEqual(usage);
      expect(readSidecar(handle).usage).toEqual(usage);
      expect(readSidecar(handle).status).toBe(status);
      // The fixture priced every message; nothing stored says so.
      expect(fs.readFileSync(handle.sessionFile, "utf8")).not.toMatch(/cost/i);
    }
    const { handle, child } = await run();
    child.emitStdout(`${spent("one", 10, 0.5)}\n`);
    handle.kill();
    child.emitClose(null);
    const usage = { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 };
    const result = await handle.wait();
    expect(result.status).toBe("aborted");
    expect(result.usage).toEqual(usage);
    expect(readSidecar(handle)).toMatchObject({ status: "aborted", usage });
    expect(fs.readFileSync(handle.sessionFile, "utf8")).not.toMatch(/cost/i);
  });

  it("takes the harness's own final totals over the counts it streamed", async () => {
    const totals = { input: 900, output: 80, cacheRead: 7, cacheWrite: 6 };
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      run: async (_request, context) => {
        context.emit({
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        });
        // A provider's usage object: the four counts, and its bill.
        const priced = { ...totals, totalTokens: 993, cost: { total: 4.5 } };
        return { ok: true, output: "done", exitCode: 0, tokens: priced };
      },
    };
    const handle = runSubagent(
      {
        definition: definition(),
        opts: { prompt: "go" },
        parentCwd: makeTempDir(),
        logRoot: makeTempDir(),
      },
      { adapter, spawn: () => new FakeChild() },
    );
    expect((await handle.wait()).usage).toEqual(totals);
    expect(readSidecar(handle).usage).toEqual(totals);
    expect(live(handle.id).transcript.usage).toEqual(totals);
    // The bill came with the totals and went no further.
    expect(readRecords(handle).at(-1)).toMatchObject({
      type: "session.end",
      tokens: totals,
    });
    expect(fs.readFileSync(handle.sessionFile, "utf8")).not.toMatch(
      /cost|totalTokens/i,
    );
  });

  it("resolves completed with the final assistant text on a zero exit", async () => {
    const { handle, child } = await run({ parentModel: "parent/model" });

    child.emitStdout(`${assistantEvent("first")}\n${assistantEvent("last")}\n`);
    child.emitClose(0);

    // No message reported usage: it stays unreported, never zero.
    await expect(handle.wait()).resolves.toEqual({
      status: "completed",
      output: "last",
      exitCode: 0,
    });
    const meta = readSidecar(handle);
    expect(meta.status).toBe("completed");
    expect(meta.model).toBe("parent/model");
    expect(meta.exitCode).toBe(0);
    expect(meta.usage).toBeUndefined();
    expect(Date.parse(String(meta.endedAt))).not.toBeNaN();
  });

  it("resolves failed on a non-zero exit, naming the status and what stderr last said", async () => {
    const { handle, child } = await run();

    child.emitClose(1);

    await expect(handle.wait()).resolves.toEqual({
      status: "failed",
      output: "",
      exitCode: 1,
      errorMessage: "pi exited with status 1",
    });
    expect(readSidecar(handle).status).toBe("failed");

    const spoke = await run();
    spoke.child.emitStderr("error: unknown option '--bogus'\n");
    spoke.child.emitStderr(`${"x".repeat(5000)}\nsee --help\n`);
    spoke.child.emitClose(2);
    const result = await spoke.handle.wait();
    expect(result).toMatchObject({ status: "failed", exitCode: 2 });
    expect(result.errorMessage).toMatch(
      /^pi exited with status 2: …x+\nsee --help$/,
    );
    expect(result.errorMessage?.length).toBeLessThan(1100);

    const signalled = await run();
    signalled.child.emitClose(null);
    await expect(signalled.handle.wait()).resolves.toMatchObject({
      status: "failed",
      errorMessage: "pi exited abnormally",
    });
  });

  it("resolves a relative target against the spawning session's cwd, not the process's", async () => {
    const { call, handle, parentCwd } = await run({ opts: { cwd: "nested" } });
    const target = path.join(parentCwd, "nested");
    expect(target).not.toBe(path.resolve("nested"));
    expect(call.options.cwd).toBe(target);
    expect(readSidecar(handle).cwd).toBe(target);
    expect(() =>
      runSubagent(
        {
          definition: definition(),
          opts: { prompt: "go" },
          parentCwd: "relative/session",
          logRoot: makeTempDir(),
        },
        { spawn: () => new FakeChild() },
      ),
    ).toThrow(/parent cwd must be absolute/);
    expect(() =>
      runSubagent(
        {
          definition: definition(),
          opts: { prompt: "go" },
          parentCwd: makeTempDir(),
          logRoot: "relative/logs",
        },
        { spawn: () => new FakeChild() },
      ),
    ).toThrow(/log root must be absolute/);
  });

  it.skipIf(process.getuid?.() === 0)(
    "settles, live and waiting, when the recording cannot be written",
    async () => {
      const { handle, child } = await run();
      // Streaming fails to append, and so does the settlement's last record.
      writeFailure.error = new Error("ENOSPC: no space left on device");
      child.emitStdout(`${assistantEvent("done")}\n`);
      child.emitStderr("a warning\n");
      child.emitClose(0);
      await expect(handle.wait()).resolves.toMatchObject({
        status: "completed",
        output: "done",
      });
      writeFailure.error = undefined;
      const agent = live(handle.id);
      expect(agent.status).toBe("completed");
      expect(agent.endedAt).toBeTypeOf("number");
      const failures = agent.transcript.entries.filter(
        (entry) =>
          entry.kind === "notice" && entry.text.startsWith("recording failed"),
      );
      expect(failures).toHaveLength(1);
      expect(readOutput(handle)).toBe("");
      expect(readSidecar(handle).status).toBe("running");
    },
  );

  it("kills with SIGTERM, resolves aborted, and is idempotent", async () => {
    const { handle, child } = await run();

    handle.kill();
    handle.kill();
    expect(child.signals).toEqual(["SIGTERM"]);

    child.emitClose(null);
    handle.kill();

    await expect(handle.wait()).resolves.toEqual({
      status: "aborted",
      output: "",
      exitCode: null,
      abortReason: "owner",
    });
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(readSidecar(handle)).toMatchObject({
      status: "aborted",
      abortReason: "owner",
    });
  });

  it.each([
    {
      stop: "error" as const,
      given: "overloaded",
      errorMessage: "overloaded",
      outage: "certain",
      output: "partial answer",
    },
    {
      stop: "aborted" as const,
      given: undefined,
      errorMessage: "Request aborted",
      output: "partial answer",
    },
  ])(
    "fails a zero exit whose final reply stopped with $stop, and notes it in the live transcript",
    async (row) => {
      const { handle, child } = await run();

      child.emitStdout(`${assistantEvent("partial answer")}\n`);
      child.emitStdout(`${failedAssistantEvent(row.stop, row.given)}\n`);
      child.emitClose(0);

      await expect(handle.wait()).resolves.toEqual({
        status: "failed",
        output: row.output,
        exitCode: 0,
        errorMessage: row.errorMessage,
        ...(row.outage ? { outage: row.outage } : {}),
      });
      expect(readSidecar(handle).status).toBe("failed");
      expect(readSidecar(handle).abortReason).toBeUndefined();
      expect(live(handle.id).transcript.entries.at(-1)).toMatchObject({
        kind: "notice",
        level: "error",
        text: row.errorMessage,
      });
    },
  );

  it("completes with a part where the final reply reached the most its model may write, and says so", async () => {
    const { handle, child } = await run();
    const reply = JSON.parse(assistantEvent("The first half"));
    reply.message.stopReason = "length";
    child.emitStdout(`${JSON.stringify(reply)}\n`);
    child.emitClose(0);
    await expect(handle.wait()).resolves.toEqual({
      status: "completed",
      output: "The first half",
      exitCode: 0,
      cut: true,
    });
  });

  it("completes when a retry supersedes an errored reply", async () => {
    const { handle, child } = await run();

    child.emitStdout(`${failedAssistantEvent("error", "overloaded")}\n`);
    child.emitStdout(
      `${JSON.stringify({ type: "agent_end", messages: [], willRetry: true })}\n`,
    );
    child.emitStdout(`${assistantEvent("recovered")}\n`);
    child.emitClose(0);

    await expect(handle.wait()).resolves.toEqual({
      status: "completed",
      output: "recovered",
      exitCode: 0,
    });
  });

  it("escalates to SIGKILL only when the child outlives the grace period", async () => {
    vi.useFakeTimers();
    try {
      const stubborn = await run();
      const prompt = await run();

      stubborn.handle.kill();
      prompt.handle.kill();
      // A SIGTERM-ignoring child keeps running: `killed` is already true from
      // the delivered signal, so only the unsettled state can trigger escalation.
      expect(stubborn.child.signals).toEqual(["SIGTERM"]);
      prompt.child.emitClose(null);

      vi.advanceTimersByTime(5000);
      expect(stubborn.child.signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(prompt.child.signals).toEqual(["SIGTERM"]);

      stubborn.child.emitClose(null);
      await expect(stubborn.handle.wait()).resolves.toMatchObject({
        status: "aborted",
      });
      await expect(prompt.handle.wait()).resolves.toMatchObject({
        status: "aborted",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves failed naming the pi binary when the child cannot be spawned", async () => {
    const child = new FakeChild();
    child.pid = undefined;
    const { handle } = await run({}, child);

    // No `spawn` event ever fires for a child that never started.
    child.emitError(new Error("spawn pi ENOENT"));

    const result = await handle.wait();
    expect(result).toMatchObject({ status: "failed", exitCode: null });
    expect(result.errorMessage).toMatch(/"pi"/);
    expect(result.errorMessage).toMatch(/ENOENT/);
    expect(readOutput(handle)).toContain("ENOENT");
    expect(readSidecar(handle)).toMatchObject({
      status: "failed",
      exitCode: null,
    });

    // A close arriving after the error must not overwrite the settled outcome.
    child.emitClose(1);
    await expect(handle.wait()).resolves.toEqual(result);
    expect(readSidecar(handle).status).toBe("failed");
  });

  it("records an error from a live child, in the trace and live transcript, without settling the run", async () => {
    const { handle, child } = await run();
    child.emitSpawn();

    child.emitError(new Error("kill EPERM"));

    // The child is still alive, so nothing is terminal yet.
    await expect(raceSettled(handle.wait())).resolves.toBe("pending");
    expect(readOutput(handle)).toContain("kill EPERM");
    expect(readSidecar(handle).status).toBe("running");
    expect(live(handle.id).transcript.entries).toEqual([
      expect.objectContaining({ kind: "user", text: "do the thing" }),
      expect.objectContaining({ kind: "notice", text: "kill EPERM" }),
    ]);

    child.emitClose(0);
    await expect(handle.wait()).resolves.toMatchObject({ status: "completed" });
  });

  it("escalates to SIGKILL at once when SIGTERM cannot be delivered", async () => {
    const child = new FakeChild();
    child.undeliverableSignals.add("SIGTERM");
    const { handle } = await run({}, child);
    child.emitSpawn();

    handle.kill();
    expect(child.signals).toEqual(["SIGTERM"]);
    child.emitError(new Error("kill EPERM"));

    // No grace period is waited out: the signal is known not to have landed.
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await expect(raceSettled(handle.wait())).resolves.toBe("pending");

    child.emitClose(null);
    await expect(handle.wait()).resolves.toMatchObject({ status: "aborted" });
  });

  it("reports failure when the child survives an undeliverable SIGKILL", async () => {
    const child = new FakeChild();
    child.undeliverableSignals.add("SIGTERM");
    child.undeliverableSignals.add("SIGKILL");
    const { handle } = await run({}, child);
    child.emitSpawn();

    handle.kill();
    child.emitError(new Error("kill EPERM"));

    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    const result = await handle.wait();
    expect(result).toMatchObject({ status: "failed", exitCode: null });
    expect(result.errorMessage).toMatch(/SIGKILL/);
    expect(result.errorMessage).toMatch(/may still be running/);
    expect(readSidecar(handle).status).toBe("failed");

    // Further errors from the abandoned child cannot re-signal or re-settle it.
    child.emitError(new Error("kill EPERM"));
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await expect(handle.wait()).resolves.toEqual(result);
  });

  it("resolves failed, and registers a failed live agent, when spawning throws synchronously", async () => {
    const parentCwd = makeTempDir();

    const handle = runSubagent(
      {
        definition: definition(),
        opts: { prompt: "go" },
        parentCwd,
        logRoot: makeTempDir(),
        sessionId: "session-1",
      },
      {
        spawn: () => {
          throw new Error("EACCES");
        },
      },
    );

    const result = await handle.wait();
    expect(result).toMatchObject({ status: "failed", exitCode: null });
    expect(result.errorMessage).toMatch(/"pi"/);
    expect(readSidecar(handle)).toMatchObject({
      status: "failed",
      exitCode: null,
    });
    expect(() => {
      handle.kill();
    }).not.toThrow();

    // The stillborn spawn is still registered live, as a failed agent.
    const agent = live(handle.id);
    expect(agent).toMatchObject({ status: "failed", sessionId: "session-1" });
    expect(agent.endedAt).toBeTypeOf("number");
    expect(agent.transcript.entries).toEqual([
      expect.objectContaining({ kind: "user" }),
      expect.objectContaining({
        kind: "notice",
        level: "error",
        text: result.errorMessage,
      }),
    ]);
  });
});

describe("runSubagent structured output", () => {
  const schema = Type.Object({ answer: Type.Number() });

  it("resolves completed with the parsed value when the final message conforms", async () => {
    const { handle, child } = await runStructured(schema);

    child.emitStdout(`${assistantEvent('{"answer":42}')}\n`);
    child.emitClose(0);

    await expect(handle.wait()).resolves.toEqual({
      status: "completed",
      output: '{"answer":42}',
      exitCode: 0,
      value: { answer: 42 },
    });
    expect(readSidecar(handle).status).toBe("completed");
  });

  it.each([
    ['{"answer":"nope"}', /structured output does not conform/],
    ['Here you go: {"answer":42}', /not valid JSON/],
  ])(
    "fails validation for %j, keeping the raw text and noting the failure live",
    async (text, error) => {
      const { handle, child } = await runStructured(schema);

      child.emitStdout(`${assistantEvent(text)}\n`);
      child.emitClose(0);

      const result = await handle.wait();
      expect(result).toMatchObject({
        status: "failed",
        exitCode: 0,
        output: text,
      });
      expect(result.errorMessage).toMatch(error);
      expect("value" in result).toBe(false);
      expect(readSidecar(handle).status).toBe("failed");
      // A schema failure exists nowhere else in the stream.
      const agent = live(handle.id);
      expect(agent.status).toBe("failed");
      expect(agent.transcript.entries.at(-1)).toMatchObject({
        kind: "notice",
        level: "error",
        text: result.errorMessage,
      });
    },
  );

  it("never validates an earlier turn's JSON when the final reply has no text", async () => {
    const { handle, child } = await runStructured(schema);
    child.emitStdout(
      `${JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: '{"answer":42}' },
            { type: "toolCall", name: "read", arguments: {} },
          ],
        },
      })}\n`,
    );
    child.emitStdout(
      `${JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "hm" }],
        },
      })}\n`,
    );
    child.emitClose(0);
    const result = await handle.wait();
    expect(result).toMatchObject({ status: "failed", output: "" });
    expect(result.errorMessage).toMatch(/not valid JSON/);
  });

  it("skips validation on a non-zero exit or a killed child, leaving the outcome as it found it", async () => {
    const failed = await runStructured(schema);
    failed.child.emitStdout(`${assistantEvent('{"answer":42}')}\n`);
    failed.child.emitClose(1);
    await expect(failed.handle.wait()).resolves.toEqual({
      status: "failed",
      output: '{"answer":42}',
      exitCode: 1,
      errorMessage: "pi exited with status 1",
    });
    expect(readSidecar(failed.handle).status).toBe("failed");

    const killed = await runStructured(schema);
    killed.child.emitStdout(`${assistantEvent('{"answer":42}')}\n`);
    killed.handle.kill();
    killed.child.emitClose(null);
    await expect(killed.handle.wait()).resolves.toEqual({
      status: "aborted",
      output: '{"answer":42}',
      exitCode: null,
      abortReason: "owner",
    });
    expect(readSidecar(killed.handle).status).toBe("aborted");
  });

  it("fails an errored final reply before validating it", async () => {
    const { handle, child } = await runStructured(schema);

    child.emitStdout(`${assistantEvent('{"answer":42}')}\n`);
    child.emitStdout(`${failedAssistantEvent("error", "rate limited")}\n`);
    child.emitClose(0);

    const result = await handle.wait();
    expect(result).toMatchObject({
      status: "failed",
      errorMessage: "rate limited",
    });
    expect("value" in result).toBe(false);
  });

  it("appends the schema instruction after the system prompt, keeping a prompt file and the argv order even when it is blank", async () => {
    const { call } = await runStructured(schema, {
      definition: definition({ systemPrompt: "" }),
    });

    const promptFile = argAfter(call.args, "--append-system-prompt");
    expect(promptFile).toBeDefined();
    expect(fs.readFileSync(String(promptFile), "utf8")).toContain(
      JSON.stringify(schema),
    );
    expect(call.args).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--append-system-prompt",
      String(promptFile),
      "--no-extensions",
      "-e",
      expect.stringMatching(/\/pi-shells\.ts$/),
    ]);

    const withPrompt = await runStructured(schema);
    const text = fs.readFileSync(
      String(argAfter(withPrompt.call.args, "--append-system-prompt")),
      "utf8",
    );
    expect(text.startsWith("be helpful")).toBe(true);
    expect(text.indexOf(JSON.stringify(schema))).toBeGreaterThan(
      text.indexOf("be helpful"),
    );
  });
});

describe.skipIf(process.platform === "win32")("a spawned pi", () => {
  /** More than macOS takes for a whole argv, and Linux for one argument. */
  const long = `-${"é 0123456789\n".repeat(120_000)}@end`;

  /** Puts a `pi` running `body` first on PATH; `say(text)` is its final reply. */
  function fakePi(body: string): void {
    const bin = makeTempDir();
    fs.writeFileSync(
      path.join(bin, "pi"),
      `#!${process.execPath}
const say = (text) => process.stdout.write(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text }] },
}) + "\\n");
${body}
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  }
  const start = (prompt: string) =>
    runSubagent({
      definition: definition(),
      opts: { prompt },
      parentCwd: makeTempDir(),
      logRoot: makeTempDir(),
    });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads a prompt over 1 MB whole, and none of it in argv", async () => {
    expect(Buffer.byteLength(long)).toBeGreaterThan(1024 * 1024);
    fakePi(`
const { createHash } = require("node:crypto");
const hash = createHash("sha256");
process.stdin.on("data", (chunk) => hash.update(chunk));
process.stdin.on("end", () => say(JSON.stringify({
  prompt: hash.digest("hex"),
  args: process.argv.slice(2),
})));`);
    const result = await start(long).wait();
    expect(result).toMatchObject({ status: "completed", exitCode: 0 });
    const { prompt, args } = JSON.parse(result.output);
    expect(prompt).toBe(createHash("sha256").update(long).digest("hex"));
    expect(args).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--append-system-prompt",
      expect.any(String),
      "--no-extensions",
      "-e",
      expect.stringMatching(/\/pi-shells\.ts$/),
    ]);
    expect(fs.existsSync(path.dirname(args[5]))).toBe(false);
  });

  it("fails with its own status when it exits without reading the prompt", async () => {
    fakePi('console.error("no such model"); process.exit(3);');
    const handle = start(long);
    await expect(handle.wait()).resolves.toMatchObject({
      status: "failed",
      exitCode: 3,
    });
    expect(readOutput(handle)).toContain("no such model");
  });

  it("is ended by a kill while its prompt is still being written", async () => {
    // It never reads, so the pipe stays full.
    fakePi('say("up"); setInterval(() => {}, 1000);');
    const handle = start(long);
    await vi.waitFor(() => expect(readOutput(handle)).toContain("up"));
    handle.kill();
    await expect(handle.wait()).resolves.toMatchObject({ status: "aborted" });
  });
});

describe("a log root that moves", () => {
  it("settles a running child through its open file after the root is renamed", async () => {
    const base = makeTempDir();
    const before = path.join(base, ".git", "orca", "logs");
    const { handle, child } = await run({ logRoot: before });
    child.emitStdout(`${assistantEvent("half way")}\n`);

    // `/git worktree init` renames `.git` to `.bare` under the running child.
    fs.renameSync(path.join(base, ".git"), path.join(base, ".bare"));
    const after = path.join(base, ".bare", "orca", "logs");

    child.emitStdout(`${assistantEvent("done")}\n`);
    child.emitClose(0);
    expect((await handle.wait()).status).toBe("completed");
    // Nothing was reopened by path: the old place was not created again.
    expect(fs.existsSync(path.join(base, ".git"))).toBe(false);
    // The reference still resolves, under the root as it is now.
    expect(readRecordings(after, [handle.id])).toMatchObject([
      { id: handle.id, status: "completed" },
    ]);
    const written = fs.readFileSync(recordingFile(after, handle.id), "utf8");
    expect(written).toContain("half way");
    expect(written).toContain("done");
    expect(written.trimEnd().split("\n").at(-1)).toContain("session.end");
  });
});

describe("the log root and child capabilities", () => {
  it("keeps transcripts outside child/session worktrees, names its parent and subject, and restricts argv", async () => {
    const logRoot = makeTempDir();
    const childCwd = makeTempDir();
    const f = await run({
      logRoot,
      parentRecording: "20261215-000000-session-abc123",
      opts: {
        cwd: childCwd,
        subject: { objective: "obj-1", attempt: "attempt-1", phase: "P1" },
        tools: ["read", "grep"],
        noExtensions: true,
        approve: true,
      },
    });
    expect(path.dirname(f.handle.sessionFile)).toBe(logRoot);
    expect(readRecords(f.handle)[0]).toMatchObject({
      type: "session.start",
      id: f.handle.id,
      parent: "20261215-000000-session-abc123",
      objective: "obj-1",
      attempt: "attempt-1",
      phase: "P1",
    });
    expect(readSidecar(f.handle)).toMatchObject({
      parent: "20261215-000000-session-abc123",
      objective: "obj-1",
      attempt: "attempt-1",
      phase: "P1",
    });
    expect(f.call.options.cwd).toBe(childCwd);
    expect(f.call.args).toEqual(
      expect.arrayContaining([
        "--tools",
        "read,grep",
        "--no-extensions",
        "--approve",
      ]),
    );
    expect(fs.existsSync(path.join(f.parentCwd, ".pi"))).toBe(false);
    expect(f.call.args).not.toContain("-e");
    f.child.emitClose(0);
    await f.handle.wait();
  });

  it("restricts a child to its definition's tools, and never lets a spawn re-enable extensions", async () => {
    const f = await run({
      definition: {
        ...definition(),
        tools: ["read", "bash"],
        noExtensions: true,
      },
      opts: { noExtensions: false },
    });
    expect(argAfter(f.call.args, "--tools")).toBe("read,bash");
    expect(f.call.args).toContain("--no-extensions");
    f.child.emitClose(0);
    await f.handle.wait();

    const narrowed = await run({
      definition: { ...definition(), tools: ["read", "bash"] },
      opts: { tools: ["read"] },
    });
    expect(argAfter(narrowed.call.args, "--tools")).toBe("read");
    // An ordinary launch asks for no isolation and still loads no
    // discovered extension: one would open a main recording of its own.
    expect(narrowed.call.args).toContain("--no-extensions");
    expect(narrowed.call.args).not.toContain("-e");
    narrowed.child.emitClose(0);
    await narrowed.handle.wait();

    const ordinary = await run({ opts: { model: "llama.cpp/qwen3-8b" } });
    expect(ordinary.call.args.slice(0, 9)).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--model",
      "llama.cpp/qwen3-8b",
      "--append-system-prompt",
      expect.any(String),
      "--no-extensions",
    ]);
    expect(argAfter(ordinary.call.args, "--no-extensions")).toBe("-e");
    expect(argAfter(ordinary.call.args, "-e")).toBe("builtin:llama.cpp");
    ordinary.child.emitClose(0);
    await ordinary.handle.wait();
  });

  it("loads back the built-in extension that supplies an isolated child's model", async () => {
    const f = await run({
      opts: { noExtensions: true, model: "llama.cpp/qwen3-8b" },
    });
    expect(argAfter(f.call.args, "--no-extensions")).toBe("-e");
    expect(argAfter(f.call.args, "-e")).toBe("builtin:llama.cpp");
    f.child.emitClose(0);
    await f.handle.wait();
  });
});

describe("gated children", () => {
  /** A child behind the gate, with no pid so no real group is ever signalled. */
  async function gated() {
    const child = new FakeChild();
    child.pid = undefined;
    const stdin = new FakeStdin();
    Object.assign(child, { stdin });
    const scope = new ExecutionScope();
    const f = await withExecutionScope(scope, () => run({}, child));
    return { ...f, stdin, scope };
  }

  it("spawns through the gate and completes while its stdin stays open", async () => {
    const f = await gated();
    expect(f.call.shell).toBe("/bin/sh");
    expect(f.call.options.detached).toBe(true);
    expect(f.stdin.writes).toEqual(["go\n"]);
    expect(f.stdin.ended).toBe(false);
    f.child.emitSpawn();
    f.child.emitStdout(`${assistantEvent("done")}\n`);
    f.child.emitClose(0);
    expect((await f.handle.wait()).status).toBe("completed");
    expect(f.stdin.ended).toBe(false);
    f.scope.close();
    await f.scope.drain();
  });

  it("reports a signalled child as aborted", async () => {
    const f = await gated();
    f.child.emitSpawn();
    f.handle.kill();
    expect(f.child.signals).toEqual(["SIGTERM"]);
    // The gate reports its command's signal as 128+N.
    f.child.emitClose(143);
    expect((await f.handle.wait()).status).toBe("aborted");
  });
});

/** Whether group `pid` still exists; a group of zombies (EPERM) counts as gone. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH" && code !== "EPERM";
  }
}

describe.skipIf(process.platform === "win32")("the launch lifecycle", () => {
  const leftovers: number[] = [];
  afterEach(() => {
    for (const pid of leftovers.splice(0)) {
      for (const target of [-pid, pid]) {
        try {
          process.kill(target, "SIGKILL");
        } catch {}
      }
    }
  });

  /** An adapter that loads lazily, then runs a real command that leaves `marker`. */
  function lazyAdapter(marker: string) {
    let release: () => void = () => {};
    const loading = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: { context?: HarnessContext; refused?: unknown } = {};
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      async run(_request, context) {
        seen.context = context;
        await loading;
        try {
          const child = context.host.spawn({
            command: "/bin/sh",
            args: ["-c", ': > "$1"', "sh", marker],
          });
          const exit = await child.closed;
          return { ok: exit.code === 0, output: "ran", exitCode: exit.code };
        } catch (error) {
          seen.refused = error;
          throw error;
        }
      },
    };
    return { adapter, release, seen };
  }

  it("hands a launch that is to be exact on to its harness, with its model's provider", async () => {
    const requests: HarnessRequest[] = [];
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      async run(request) {
        requests.push(request);
        return { ok: true, output: "", exitCode: 0 };
      },
    };
    const spawn = (opts: Partial<SpawnOptions>) =>
      runSubagent(
        {
          definition: definition(),
          opts: { prompt: "go", ...opts },
          parentCwd: makeTempDir(),
          logRoot: makeTempDir(),
          parentModel: "fake/model",
        },
        { adapter },
      ).wait();
    await spawn({ model: "openai/gpt", provider: "openai", exact: true });
    await spawn({});
    // A provider says nothing of a model that the spawn did not name.
    await spawn({ provider: "openai" });
    expect(requests[0]).toMatchObject({
      model: "openai/gpt",
      provider: "openai",
      exact: true,
    });
    for (const request of requests.slice(1)) {
      expect(request).not.toHaveProperty("exact");
      expect(request).not.toHaveProperty("provider");
    }
  });

  it("inherits the session's thinking level only when the harness accepts it, and its model only on pi", async () => {
    const requests: HarnessRequest[] = [];
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: ["off", "low", "high"],
      async run(request) {
        requests.push(request);
        return { ok: true, output: "", exitCode: 0 };
      },
    };
    const spawn = (
      parentThinking: "medium" | "high",
      opts: { thinking?: "xhigh" } = {},
    ) =>
      runSubagent(
        {
          definition: definition(),
          opts: { prompt: "go", harness: "scripted" as never, ...opts },
          parentCwd: makeTempDir(),
          logRoot: makeTempDir(),
          parentModel: "fake/model",
          parentThinking,
        },
        { adapter },
      ).wait();
    await spawn("medium");
    await spawn("high");
    // What the caller names is the caller's to get right.
    await spawn("medium", { thinking: "xhigh" });
    expect(requests.map((request) => request.thinking)).toEqual([
      undefined,
      "high",
      "xhigh",
    ]);
    expect(requests.every((request) => request.model === undefined)).toBe(true);
  });

  it("reads an adapter's project instructions once, records their files and hands them to the launch", async () => {
    const requests: HarnessRequest[] = [];
    let reads = 0;
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      projectInstructions(cwd) {
        reads += 1;
        return { files: [path.join(cwd, "AGENTS.md")], text: "the rules" };
      },
      async run(request) {
        requests.push(request);
        return { ok: true, output: "", exitCode: 0 };
      },
    };
    const parentCwd = makeTempDir();
    const handle = runSubagent(
      {
        definition: definition(),
        opts: { prompt: "go", harness: "scripted" as never },
        parentCwd,
        logRoot: makeTempDir(),
      },
      { adapter },
    );
    await handle.wait();
    expect(reads).toBe(1);
    expect(requests[0]?.projectInstructions).toEqual({
      files: [path.join(parentCwd, "AGENTS.md")],
      text: "the rules",
    });
    expect(
      readRecords(handle).find((record) => record.type === "session.input"),
    ).toMatchObject({ instructionFiles: [path.join(parentCwd, "AGENTS.md")] });
  });

  it.each(["a run", "a session", "a run that is stopped"])(
    "ends what the shells of %s left running before it settles, unless its spawner sees to that",
    async (what) => {
      const requests: HarnessLaunch[] = [];
      const left: number[] = [];
      /** An agent with a shell that leaves a command in the background. */
      const works = async (request: HarnessLaunch) => {
        requests.push(request);
        if (request.shells) left.push(await leftBehind(request.shells));
      };
      const answer = { ok: true, output: '{"a":1}', exitCode: 0 };
      const structured = { structured: { value: { a: 1 } } };
      const stuck = new Promise<never>(() => {});
      const adapter: HarnessAdapter = {
        available: async () => ({ ok: true }),
        thinking: [],
        async run(request, { signal }) {
          await works(request);
          if (what === "a run that is stopped")
            await Promise.race([stuck, once(signal, "abort")]);
          return answer;
        },
        async launch(request) {
          return {
            send: async () => {
              await works(request);
              return { ...answer, ...structured };
            },
            close: async () => {},
            exited: stuck,
          };
        },
      };
      const config = (tools: string[], shells?: string) => ({
        definition: definition({ tools }),
        opts: { prompt: "go", ...(shells ? { shells } : {}) },
        parentCwd: makeTempDir(),
        logRoot: makeTempDir(),
      });
      const goes = async (tools: string[], shells?: string) => {
        const given = config(tools, shells);
        if (what === "a session") {
          const session = openSubagentSession(
            { ...given, outputSchema: Type.Object({ a: Type.Number() }) },
            { adapter },
          );
          await session.send("go");
          // Its next turn may still want it.
          for (const pid of left) expect(alive(pid)).toBe(true);
          await session.close();
          return;
        }
        const handle = runSubagent(given, { adapter });
        if (what === "a run that is stopped") {
          await vi.waitFor(() => expect(left).toHaveLength(1));
          handle.kill();
        }
        await handle.wait();
      };
      await goes(["read", "bash"]);
      expect(left).toHaveLength(1);
      expect(alive(Number(left[0]))).toBe(false);
      expect(fs.existsSync(String(requests[0]?.shells))).toBe(false);
      if (what === "a run that is stopped") return;
      left.length = 0;
      await goes(["read"]);
      expect(requests[1]).not.toHaveProperty("shells");
      const own = path.join(makeTempDir(), "started");
      await goes(["bash"], own);
      expect(requests[2]?.shells).toBe(own);
      expect(alive(Number(left[0]))).toBe(true);
    },
  );

  it("fails the launch, as a result, when the project instructions cannot be read", async () => {
    let ran = false;
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      projectInstructions() {
        throw new Error("project instructions /x/CLAUDE.md could not be read");
      },
      async run() {
        ran = true;
        return { ok: true, output: "", exitCode: 0 };
      },
    };
    const result = await launchNow(adapter).wait();
    expect(result).toMatchObject({
      status: "failed",
      errorMessage: "project instructions /x/CLAUDE.md could not be read",
    });
    expect(ran).toBe(false);
  });

  it("hands a claude launch's errors to the caller: an unavailable harness, then a harness error", async () => {
    const bin = makeTempDir();
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const cwd = makeTempDir();
    const launchClaude = (adapter: HarnessAdapter) =>
      runSubagent(
        {
          definition: definition(),
          opts: {
            prompt: "go",
            harness: "claude",
            tools: ["read"],
            web: true,
          },
          parentCwd: cwd,
          logRoot: makeTempDir(),
        },
        { adapter },
      );
    const missing = createClaudeAdapter({
      loadSdk: async () => {
        throw new Error("Cannot find package '@anthropic-ai/claude-agent-sdk'");
      },
      version: async () => "2.1.347 (Claude Code)",
      env: { PATH: bin },
    });
    const unavailable = launchClaude(missing);
    expect(await unavailable.wait()).toMatchObject({
      status: "failed",
      errorMessage: expect.stringMatching(
        /claude harness is unavailable: the Claude Agent SDK could not be imported/,
      ),
    });
    expect(readRecords(unavailable)[0]).toMatchObject({
      type: "session.start",
      harness: "claude",
    });

    let offered: unknown;
    const failing = createClaudeAdapter({
      loadSdk: async () => ({
        query: ({ prompt, options }) => ({
          async *[Symbol.asyncIterator]() {
            await prompt[Symbol.asyncIterator]().next();
            offered = options.tools;
            yield { type: "system", subtype: "init", tools: ["Read"] };
            yield {
              type: "result",
              subtype: "success",
              is_error: true,
              result: "Invalid API key · Please run /login",
              total_cost_usd: 0.01,
            };
          },
          interrupt: async () => {},
          initializationResult: async () => ({}),
        }),
      }),
      version: async () => "2.1.347 (Claude Code)",
      env: { PATH: bin },
    });
    const failed = launchClaude(failing);
    expect(await failed.wait()).toMatchObject({
      status: "failed",
      errorMessage: "Invalid API key · Please run /login",
    });
    // The spawn's `web` reached the harness.
    expect(offered).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    expect(fs.readFileSync(failed.sessionFile, "utf8")).not.toMatch(/cost/i);
  });

  function launchNow(adapter: HarnessAdapter) {
    const parentCwd = makeTempDir();
    return runSubagent(
      {
        definition: definition(),
        opts: { prompt: "go" },
        parentCwd,
        logRoot: makeTempDir(),
      },
      { adapter },
    );
  }

  /** Launches and lets the adapter run its synchronous prefix. */
  async function launch(adapter: HarnessAdapter) {
    const handle = launchNow(adapter);
    await Promise.resolve();
    return handle;
  }

  /** An adapter with nothing to load: it spawns in its synchronous prefix, as pi's does. */
  function eagerAdapter(marker: string) {
    const seen: { ran: boolean; refused?: unknown } = { ran: false };
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      async run(_request, context) {
        seen.ran = true;
        const child = context.host.spawn({
          command: "/bin/sh",
          args: ["-c", ': > "$1"', "sh", marker],
        });
        const exit = await child.closed;
        return { ok: exit.code === 0, output: "ran", exitCode: exit.code };
      },
    };
    return { adapter, seen };
  }

  it("never starts a launch killed as soon as its handle is returned", async () => {
    const marker = path.join(makeTempDir(), "started");
    const { adapter, seen } = eagerAdapter(marker);

    const handle = launchNow(adapter);
    handle.kill();

    await expect(handle.wait()).resolves.toMatchObject({
      status: "aborted",
      abortReason: "owner",
    });
    expect(seen.ran).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(marker)).toBe(false);

    // The same adapter, left alone, does run its command.
    const other = path.join(makeTempDir(), "started");
    const ran = launchNow(eagerAdapter(other).adapter);
    expect((await ran.wait()).status).toBe("completed");
    expect(fs.existsSync(other)).toBe(true);
  });

  it("refuses a spawn an adapter attempts from its abort listener", async () => {
    const marker = path.join(makeTempDir(), "started");
    const seen: { refused?: unknown } = {};
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      run: (_request, context) =>
        new Promise((_resolve, reject) => {
          context.signal.addEventListener("abort", () => {
            try {
              context.host.spawn({
                command: "/bin/sh",
                args: ["-c", ': > "$1"', "sh", marker],
              });
            } catch (error) {
              seen.refused = error;
            }
            reject(new Error("aborted"));
          });
        }),
    };
    const handle = await launch(adapter);
    handle.kill();
    expect(seen.refused).toBeInstanceOf(LaunchCancelled);
    expect((await handle.wait()).status).toBe("aborted");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("runs the adapter's command once it has loaded", async () => {
    const marker = path.join(makeTempDir(), "started");
    const { adapter, release } = lazyAdapter(marker);
    const handle = await launch(adapter);
    release();
    await expect(handle.wait()).resolves.toMatchObject({
      status: "completed",
      output: "ran",
      exitCode: 0,
    });
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("never starts a launch its owner killed while the adapter was still loading", async () => {
    const marker = path.join(makeTempDir(), "started");
    const { adapter, release, seen } = lazyAdapter(marker);
    const handle = await launch(adapter);

    handle.kill();
    expect(seen.context?.signal.aborted).toBe(true);
    // The run is not settled by the kill alone: the adapter is still out.
    await expect(raceSettled(handle.wait())).resolves.toBe("pending");
    release();

    await expect(handle.wait()).resolves.toMatchObject({
      status: "aborted",
      abortReason: "owner",
      exitCode: null,
    });
    expect(seen.refused).toBeInstanceOf(LaunchCancelled);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(marker)).toBe(false);
    expect(readSidecar(handle)).toMatchObject({
      status: "aborted",
      abortReason: "owner",
      exitCode: null,
    });
    // It never launched, so it never reported a token.
    expect(readSidecar(handle).usage).toBeUndefined();
  });

  it("never starts a launch whose execution scope was cancelled while the adapter was still loading", async () => {
    const marker = path.join(makeTempDir(), "started");
    const { adapter, release, seen } = lazyAdapter(marker);
    const scope = new ExecutionScope();
    const handle = await withExecutionScope(scope, () => launch(adapter));

    scope.cancel();
    release();
    scope.close();
    await scope.drain();

    expect((await handle.wait()).status).toBe("aborted");
    expect(seen.refused).toBeInstanceOf(LaunchCancelled);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("refuses a launch whose execution scope closed while the adapter was still loading", async () => {
    const marker = path.join(makeTempDir(), "started");
    const { adapter, release } = lazyAdapter(marker);
    const scope = new ExecutionScope();
    const handle = await withExecutionScope(scope, () => launch(adapter));

    scope.close();
    release();
    await scope.drain();

    await expect(handle.wait()).resolves.toMatchObject({
      status: "failed",
      errorMessage: "execution scope is closed",
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("leaves no process behind when the result arrives before the exit", async () => {
    const dir = makeTempDir();
    const pidFile = path.join(dir, "grandchild.pid");
    const pids: { group?: number } = {};
    // The harness answers, then lingers with a TERM-ignoring grandchild.
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      async run(_request, context) {
        const child = context.host.spawn({
          command: "/bin/sh",
          args: [
            "-c",
            `(trap '' TERM; exec sleep 600) & echo $! > "$1"; echo answered; sleep 600`,
            "sh",
            pidFile,
          ],
        });
        pids.group = child.pid;
        if (child.pid) leftovers.push(child.pid);
        await new Promise<void>((resolve) => {
          child.stdout?.on("data", () => resolve());
        });
        return { ok: true, output: "early", exitCode: null };
      },
    };
    const scope = new ExecutionScope();
    const handle = await withExecutionScope(scope, () => launch(adapter));

    const result = await handle.wait();
    expect(result).toMatchObject({ status: "completed", output: "early" });
    // Settled means stopped: the group and its stubborn grandchild are gone.
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    leftovers.push(grandchild);
    expect(groupAlive(pids.group as number)).toBe(false);
    expect(alive(grandchild)).toBe(false);
    scope.close();
    await scope.drain();
  });

  it("fails a launch whose adapter throws, and ends what it had started", async () => {
    const pids: { group?: number } = {};
    const adapter: HarnessAdapter = {
      available: async () => ({ ok: true }),
      thinking: [],
      async run(_request, context) {
        const child = context.host.spawn({
          command: "/bin/sh",
          args: ["-c", "echo up; sleep 600"],
        });
        pids.group = child.pid;
        if (child.pid) leftovers.push(child.pid);
        await new Promise<void>((resolve) => {
          child.stdout?.on("data", () => resolve());
        });
        throw new Error("protocol broke");
      },
    };
    const handle = await launch(adapter);
    await expect(handle.wait()).resolves.toMatchObject({
      status: "failed",
      errorMessage: "protocol broke",
    });
    expect(groupAlive(pids.group as number)).toBe(false);
    expect(readOutput(handle)).toContain("[error] protocol broke");
  });
});

/** A recorded `pi --mode json` stream, as `fixtures/record.ts` wrote it. */
function recorded(name: string): string {
  return fs.readFileSync(
    path.join(import.meta.dirname, "fixtures", `${name}.jsonl`),
    "utf8",
  );
}

function live(id: string) {
  const agent = liveAgent(id);
  if (agent === undefined) throw new Error(`${id} is not live`);
  return agent;
}

describe("runSubagent live transcript", () => {
  it("registers the agent under its session as it spawns", async () => {
    const { handle } = await run({
      sessionId: "session-1",
      parentModel: "p/m",
    });
    expect(live(handle.id)).toMatchObject({
      id: handle.id,
      name: "My Agent",
      sessionId: "session-1",
      model: "p/m",
      status: "running",
    });
    expect(live(handle.id).reportsFailure).toBeUndefined();
  });

  it("marks an agent whose spawner reports its failure itself", async () => {
    const { handle } = await run({ opts: { reportsFailure: true } });
    expect(live(handle.id).reportsFailure).toBe(true);
  });

  /** Entries as a replay must reproduce them: all but the ids and revs. */
  const settledEntries = (entries: readonly TranscriptEntry[]) =>
    entries.map(({ id: _id, rev: _rev, ...entry }) => entry);

  it("records normalized events only, and replays them to the transcript it settled live", async () => {
    // Every message of the fixture priced, so a raw event would show.
    const stream = recorded("tools").replaceAll('"total":0}', '"total":0.125}');
    expect(stream).toContain('"total":0.125}');
    const { handle, child } = await run();
    // Uneven chunks, cut through lines and multibyte characters alike.
    const bytes = Buffer.from(stream, "utf8");
    const middle = Math.floor(bytes.length / 2 / 97) * 97;
    for (let at = 0; at < bytes.length; at += 97) {
      // A diagnostic in the middle of the stream, most likely mid-reply.
      if (at === middle) child.emitStderr("warning: slow provider\n");
      child.emitStdoutBytes(bytes.subarray(at, at + 97));
    }
    child.emitClose(0);
    const result = await handle.wait();

    const agent = live(handle.id);
    expect(agent.status).toBe("completed");
    expect(
      agent.transcript.entries
        .map((entry) => entry.kind)
        .filter((kind) => kind !== "notice"),
    ).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);

    const records = readRecords(handle);
    expect(records.map((record) => record.seq)).toEqual(
      records.map((_, index) => index),
    );
    expect(records.map((record) => record.type)).toEqual(
      expect.arrayContaining([
        "session.start",
        "session.input",
        "session.init",
        "message",
        "tool.result",
        "notice",
        "session.end",
      ]),
    );
    expect(records[0]?.type).toBe("session.start");
    expect(records.at(-1)).toMatchObject({
      type: "session.end",
      status: "completed",
      exitCode: 0,
      tokens: result.usage,
    });
    // Deltas and partial results are live only, and no price is stored.
    const text = fs.readFileSync(handle.sessionFile, "utf8");
    expect(text).not.toMatch(/delta|tool\.update|message\.start/);
    expect(text).not.toMatch(/cost/i);

    const replayed = await replayRecording(handle.sessionFile);
    expect(replayed?.summary).toEqual(readSidecar(handle));
    expect(replayed?.cwd).toBe(agent.cwd);
    expect(settledEntries(replayed?.transcript.entries ?? [])).toEqual(
      settledEntries(agent.transcript.entries),
    );
    expect(replayed?.transcript.usage).toEqual(agent.transcript.usage);
  });

  it.each([
    ["error", 1],
    ["aborted", 1],
    ["retry", 0],
    // Its bash tool had only a partial result when the child died.
    ["killed", null],
  ] as const)(
    "replays a recorded %s run to the transcript it settled live",
    async (name, code) => {
      const { handle, child } = await run();
      child.emitStdout(recorded(name));
      child.emitStderr("fatal: something\n");
      child.emitClose(code);
      await handle.wait();
      if (name === "killed")
        expect(
          live(handle.id).transcript.entries.find((e) => e.kind === "tool"),
        ).toMatchObject({
          partial: true,
          interrupted: "agent exited",
          result: { content: [{ type: "text", text: "started\n" }] },
        });
      const replayed = await replayRecording(handle.sessionFile);
      expect(settledEntries(replayed?.transcript.entries ?? [])).toEqual(
        settledEntries(live(handle.id).transcript.entries),
      );
      expect(replayed?.summary.status).toBe(live(handle.id).status);
    },
  );

  it.each([
    ["text_delta", "mid-text"],
    ["toolcall_delta", "mid-arguments"],
  ])(
    "replays a run cut off at its first %s to the partial reply it settled live",
    async (marker) => {
      const stream = recorded("tools");
      const { handle, child } = await run();
      // Through the end of the line holding the first such delta.
      const cut = stream.indexOf("\n", stream.indexOf(marker)) + 1;
      child.emitStdout(stream.slice(0, cut));
      child.emitStderr("warning: mid-reply\n");
      handle.kill();
      child.emitClose(null);
      await handle.wait();

      const entries = live(handle.id).transcript.entries;
      const reply = entries.find((e) => e.kind === "assistant");
      expect(reply).toMatchObject({ streaming: false });
      expect(
        reply?.kind === "assistant" && reply.message.content.length,
      ).toBeGreaterThan(0);
      expect(readRecords(handle).map((record) => record.type)).toEqual([
        "session.start",
        "session.input",
        "session.init",
        "notice",
        "message",
        // The tokens, which a reply that was cut off does not report.
        "message",
        "session.end",
      ]);
      expect(readRecords(handle)[4]).toMatchObject({ partial: true });
      const replayed = await replayRecording(handle.sessionFile);
      expect(settledEntries(replayed?.transcript.entries ?? [])).toEqual(
        settledEntries(entries),
      );
    },
  );

  it("counts the tokens a compaction, a tool's own model calls and standalone usage took, once each and unpriced", async () => {
    const usage = (input: number) => ({
      input,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + 1,
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
    });
    const line = (event: object) => `${JSON.stringify(event)}\n`;
    const { handle, child } = await run();
    child.emitStdout(
      line({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          usage: usage(10),
        },
      }) +
        line({ type: "compaction_start", reason: "threshold" }) +
        line({
          type: "compaction_end",
          reason: "threshold",
          aborted: false,
          result: {
            summary: "…",
            tokensBefore: 150_000,
            estimatedTokensAfter: 32_000,
            usage: usage(100_000),
          },
        }) +
        // The tool's result message carries the nested usage; the execution
        // event beside it must not count it a second time.
        line({
          type: "tool_execution_end",
          toolCallId: "c1",
          toolName: "task",
          result: {
            content: [{ type: "text", text: "sub done" }],
            details: { usage: usage(5_000) },
          },
          isError: false,
        }) +
        line({
          type: "message_end",
          message: {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "task",
            content: [{ type: "text", text: "sub done" }],
            usage: usage(5_000),
          },
        }) +
        line({
          type: "entry_appended",
          entry: { type: "usage", kind: "cache_warm", usage: usage(700) },
        }) +
        line({
          type: "entry_appended",
          entry: { type: "custom", usage: usage(9_999_999) },
        }),
    );
    child.emitClose(0);
    const result = await handle.wait();
    const total = { input: 105_710, output: 4, cacheRead: 0, cacheWrite: 0 };
    expect(result.usage).toEqual(total);
    expect(readSidecar(handle).usage).toEqual(total);
    expect(fs.readFileSync(handle.sessionFile, "utf8")).not.toMatch(/cost/i);
    expect(
      readRecords(handle).filter((record) => record.type === "notice"),
    ).toMatchObject([
      { lines: ["context compaction started (threshold)"] },
      {
        lines: ["context compacted (threshold): 150000 → 32000 tokens"],
        tokens: { input: 100_000, output: 1, cacheRead: 0, cacheWrite: 0 },
      },
      { lines: [], tokens: { input: 5_000 } },
      { lines: [], tokens: { input: 700 } },
    ]);
    // A notice that only reports tokens draws nothing, live or replayed.
    const kinds = live(handle.id).transcript.entries.map((e) => e.kind);
    expect(kinds).toEqual(["user", "assistant", "notice", "notice"]);
    const replayed = await replayRecording(handle.sessionFile);
    expect(replayed?.transcript.usage).toEqual(total);
    expect(settledEntries(replayed?.transcript.entries ?? [])).toEqual(
      settledEntries(live(handle.id).transcript.entries),
    );
  });

  it("finalizes a transcript whose child was killed mid-tool", async () => {
    const { handle, child } = await run();
    child.emitStdout(recorded("killed"));
    handle.kill();
    child.emitClose(null);
    await handle.wait();

    const agent = live(handle.id);
    expect(agent).toMatchObject({ status: "aborted", abortReason: "owner" });
    const bash = agent.transcript.entries.find((e) => e.kind === "tool");
    expect(bash).toMatchObject({ interrupted: "agent exited" });
    expect(
      agent.transcript.entries.some(
        (e) => e.kind === "assistant" && e.streaming,
      ),
    ).toBe(false);
  });

  it("finalizes a transcript cut off mid-text with the exit's failure", async () => {
    const stream = recorded("tools");
    const { handle, child } = await run();
    child.emitStdout(stream.slice(0, stream.indexOf("text_delta") + 200));
    child.emitStderr("fatal: provider went away\n");
    child.emitClose(1);
    await handle.wait();

    const agent = live(handle.id);
    expect(agent.status).toBe("failed");
    const reply = agent.transcript.entries.find((e) => e.kind === "assistant");
    expect(reply).toMatchObject({ streaming: false });
    // The diagnostic came mid-reply: it reads before the reply it cut into.
    expect(agent.transcript.entries.slice(-3)).toMatchObject([
      { kind: "notice", level: "stderr", text: "fatal: provider went away" },
      { kind: "assistant", streaming: false },
      {
        kind: "notice",
        level: "error",
        text: "pi exited with status 1: fatal: provider went away",
      },
    ]);
  });
});

describe("a multi-turn session", () => {
  const answerSchema = Type.Object(
    { done: Type.Boolean(), declines: Type.Array(Type.String()) },
    { additionalProperties: false },
  );
  const answer = (declines: string[] = []) =>
    JSON.stringify({ done: true, declines });

  /** A turn whose reply the provider, or what lies before it, failed. */
  const failed = (errorMessage: string): RpcTurn => ({
    events: [
      ...piReply("", { stopReason: "error", errorMessage }),
      { type: "agent_end", messages: [], willRetry: false },
      { type: "agent_settled", aborted: false },
    ],
  });

  /** Opens a session on a scripted `pi --mode rpc` child. */
  function open(
    script: (prompt: string, turn: number) => RpcTurn | Promise<RpcTurn>,
    options: {
      closeGraceMs?: number;
      opts?: Partial<SpawnOptions>;
      /** The process group never goes: every wait for it fails with this. */
      stuck?: Error;
    } = {},
  ) {
    const rpc = rpcSpawn(script);
    const stuck = options.stuck;
    const session = openSubagentSession(
      {
        definition: definition(),
        opts: { tools: ["read", "bash"], ...options.opts },
        parentCwd: makeTempDir(),
        logRoot: makeTempDir(),
        sessionId: "pi-session",
        outputSchema: answerSchema,
      },
      {
        ...(stuck === undefined
          ? { spawn: rpc.spawn }
          : {
              system: {
                ...injectedSystem(rpc.spawn),
                stopped: async () => {
                  throw stuck;
                },
              },
            }),
        ...(options.closeGraceMs === undefined
          ? {}
          : { closeGraceMs: options.closeGraceMs }),
      },
    );
    return { session, rpc, child: () => rpc.children[0] };
  }

  it("keeps one recording for every turn, with session.end only once it is closed", async () => {
    const { session, rpc, child } = open((_prompt, turn) => ({
      text: answer(turn === 2 ? ["F2"] : []),
    }));
    const first = await session.send("implement the phase");
    expect(first).toMatchObject({
      status: "completed",
      value: { done: true, declines: [] },
      exitCode: null,
      compacted: false,
    });
    // Between turns the session is running, and its recording has no end.
    expect(readSidecar(session)).toMatchObject({ status: "running" });
    expect(live(session.id).status).toBe("running");

    const second = await session.send("fix F1 and F2");
    expect(second).toMatchObject({
      status: "completed",
      value: { done: true, declines: ["F2"] },
    });
    // The session's totals so far, never the turn's alone.
    expect(first.usage).toMatchObject({ input: 10, output: 5 });
    expect(second.usage).toMatchObject({ input: 20, output: 10 });
    expect(readRecords(session).some((r) => r.type === "session.end")).toBe(
      false,
    );

    await session.close();
    // One process and one recording took both turns.
    expect(rpc.children).toHaveLength(1);
    // Behind the duplex gate: the protocol is on fd 4, the lifeline on fd 0.
    expect(child().args.slice(2, 7)).toEqual([
      "orca-child",
      "pi",
      "--mode",
      "rpc",
      "--no-session",
    ]);
    expect(child().options.stdio).toEqual([
      "pipe",
      "pipe",
      "pipe",
      "ignore",
      "pipe",
    ]);
    expect(child().stdin.writes).toEqual(["go\n"]);
    const records = readRecords(session);
    expect(records.map((r) => r.type)).toEqual([
      "session.start",
      "session.input",
      "session.init",
      "message",
      "session.input",
      "message",
      "session.end",
    ]);
    // The first input says what holds for every turn; each carries its prompt.
    expect(records[1]).toMatchObject({
      prompt: "implement the phase",
      instructions: "be helpful",
      schema: expect.objectContaining({ type: "object" }),
      tools: ["read", "bash"],
    });
    expect(records[4]).toMatchObject({ prompt: "fix F1 and F2" });
    expect(records[4]).not.toHaveProperty("schema");
    expect(records[4]).not.toHaveProperty("instructions");
    expect(records.at(-1)).toMatchObject({
      status: "completed",
      exitCode: 0,
      turns: 2,
      tokens: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
    });
    expect(JSON.stringify(records)).not.toContain("cost");
    // A listing counts it once and says how many turns it took.
    expect(readSidecar(session)).toMatchObject({
      status: "completed",
      turns: 2,
      usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
    });
    // A replay shows every turn: each prompt, then its reply.
    const replayed = await replayRecording(session.sessionFile);
    expect(replayed?.transcript.entries.map((e) => e.kind)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(live(session.id).status).toBe("completed");
  });

  it("is journaled once when it opens, whatever number of turns follow", async () => {
    const spawned: string[] = [];
    const { session } = withSpawnScope(
      {
        runId: "run-1",
        phase: "workflow",
        onSpawn: (handle) => spawned.push(handle.id),
      },
      () => open(() => ({ text: answer() })),
    );
    expect(spawned).toEqual([session.id]);
    await session.send("one");
    await session.send("two");
    await session.close();
    expect(spawned).toEqual([session.id]);
    expect(readRecords(session)[0]).toMatchObject({
      workflow: { runId: "run-1", phase: "workflow" },
    });
  });

  it("validates every turn against the launch schema, and a turn that fails it ends the session", async () => {
    const { session, child } = open((_prompt, turn) => ({
      text: turn === 1 ? answer() : '{"done":"yes"}',
    }));
    expect((await session.send("one")).status).toBe("completed");
    const bad = await session.send("two");
    expect(bad).toMatchObject({ status: "failed", output: '{"done":"yes"}' });
    expect(bad.errorMessage).toMatch(/structured output/);
    // The session is over: its process is gone and its recording has ended.
    expect(child().closed).toBe(true);
    expect(readSidecar(session)).toMatchObject({ status: "failed", turns: 2 });
    await expect(session.send("three")).resolves.toMatchObject({
      status: "failed",
      errorMessage: "the session has ended",
    });
    expect(child().commands.filter((c) => c.type === "prompt")).toHaveLength(2);
    await session.close();
  });

  it("says which turn the harness compacted its context in", async () => {
    const { session } = open((_prompt, turn) => ({
      text: answer(),
      ...(turn === 2 ? { before: piCompaction() } : {}),
    }));
    expect((await session.send("one")).compacted).toBe(false);
    expect((await session.send("two")).compacted).toBe(true);
    // The flag is the turn's own: the next turn starts without it.
    expect((await session.send("three")).compacted).toBe(false);
    await session.close();
    // The recording holds the notice, where a later reader finds it.
    expect(
      readRecords(session).filter(
        (r) => r.type === "notice" && r.compaction !== undefined,
      ),
    ).toHaveLength(2);
  });

  it("fails the turn pi refuses, and one whose reply errors after it was accepted", async () => {
    const refused = open(() => ({ refuse: "no model" }));
    await expect(refused.session.send("go")).resolves.toMatchObject({
      status: "failed",
      errorMessage: "pi refused the prompt: no model",
    });
    expect(readSidecar(refused.session).status).toBe("failed");

    const errored = open(() => failed("401: invalid api key"));
    const result = await errored.session.send("go");
    expect(result).toMatchObject({
      status: "failed",
      errorMessage: "401: invalid api key",
    });
    expect(result).not.toHaveProperty("outage");
    expect(errored.session.ended).toBe(true);
  });

  it("goes on in the same conversation after a turn that met an outage, and ends as failed without another", async () => {
    const { session, rpc } = open((_prompt, turn) =>
      turn === 2 ? { text: answer() } : failed("WebSocket error"),
    );
    await expect(session.send("one")).resolves.toMatchObject({
      status: "failed",
      errorMessage: "WebSocket error",
      outage: "certain",
    });
    expect(session.ended).toBe(false);
    expect(readSidecar(session).status).toBe("running");
    expect((await session.send("finish it")).status).toBe("completed");
    expect((await session.send("three")).status).toBe("failed");
    await session.close();
    expect(rpc.children).toHaveLength(1);
    expect(readRecords(session).at(-1)).toMatchObject({
      type: "session.end",
      status: "failed",
      error: "WebSocket error",
      turns: 3,
    });
  });

  it("fails the turn pi dies under, with what it said on stderr", async () => {
    const { session } = open(() => ({ exit: 1 }));
    const result = await session.send("go");
    expect(result).toMatchObject({
      status: "failed",
      exitCode: 1,
      errorMessage: "pi exited with status 1",
    });
    expect(readSidecar(session)).toMatchObject({ status: "failed", turns: 1 });
  });

  it("closes by ending the protocol pipe, and never signals a harness that leaves", async () => {
    const { session, child } = open(() => ({ text: answer() }));
    await session.send("one");
    await session.close();
    expect(child().protocol.ended).toBe(true);
    expect(child().signals).toEqual([]);
    // Closing again, or killing a closed session, does nothing more.
    await session.close();
    session.kill();
    expect(
      readRecords(session).filter((r) => r.type === "session.end"),
    ).toHaveLength(1);
  });

  it("terminates a closed harness that will not leave", async () => {
    const { session, child } = open(() => ({ text: answer() }), {
      closeGraceMs: 5,
    });
    await session.send("one");
    // Stdin EOF does nothing to this one.
    child().protocol.removeAllListeners("ended");
    await session.close();
    expect(child().signals).toEqual(["SIGTERM"]);
    // Its work was done: the session ends as it stood.
    expect(readSidecar(session)).toMatchObject({ status: "completed" });
  });

  it("aborts the running turn on kill: pi is asked to stop, then terminated", async () => {
    const { session, child } = open(() => ({ hang: true }));
    const turn = session.send("go");
    await vi.waitFor(() => expect(child().commands).toHaveLength(1));
    // The fake abort settles the turn before the signal lands.
    session.kill();
    expect(child().commands.at(-1)).toEqual({ type: "abort" });
    expect(child().signals).toEqual(["SIGTERM"]);
    await expect(turn).resolves.toMatchObject({
      status: "aborted",
      abortReason: "owner",
    });
    expect(readSidecar(session)).toMatchObject({
      status: "aborted",
      abortReason: "owner",
    });
  });

  it("adds what a cut-off turn's replies reported to the totals of the one before", async () => {
    const reply = (output: number) => ({
      type: "message" as const,
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "hm" }],
      stopReason: "toolUse" as const,
      tokens: { input: 10, output, cacheRead: 7, cacheWrite: 3 },
    });
    let turns = 0;
    let second: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      second = resolve;
    });
    const adapter: HarnessAdapter = {
      thinking: [],
      available: async () => ({ ok: true }),
      run: () => Promise.reject(new Error("one turn at a time")),
      launch: async (_request, context) => ({
        send: async () => {
          turns += 1;
          context.emit(reply(turns));
          if (turns === 1)
            return {
              ok: true,
              output: answer(),
              exitCode: null,
              // Its side calls are in it, which no reply reports.
              tokens: { input: 100, output: 50, cacheRead: 40, cacheWrite: 30 },
              structured: { value: JSON.parse(answer()) as unknown },
            };
          second();
          return new Promise((resolve) => {
            context.signal.addEventListener("abort", () =>
              resolve({ ok: false, output: "", exitCode: null }),
            );
          });
        },
        close: async () => {},
        exited: new Promise(() => {}),
      }),
    };
    const cwd = makeTempDir();
    const session = openSubagentSession(
      {
        definition: definition(),
        opts: { cwd, model: "anthropic/claude" },
        parentCwd: cwd,
        logRoot: makeTempDir(),
        sessionId: "s1",
        outputSchema: answerSchema,
      },
      { adapter },
    );
    expect(await session.send("one")).toMatchObject({
      status: "completed",
      usage: { input: 100, output: 50 },
    });
    const cut = session.send("two");
    await running;
    session.kill();
    const all = { input: 110, output: 52, cacheRead: 47, cacheWrite: 33 };
    expect((await cut).usage).toEqual(all);
    const kept = readRecords(session) as unknown as {
      type: string;
      timestamp?: string;
      message?: {
        role: string;
        model?: string;
        usage: typeof all;
      };
      tokens?: typeof all;
    }[];
    expect(kept.at(-1)?.tokens).toEqual(all);
    // What a tool that counts them adds up to is the same.
    const rows = kept.flatMap(({ type, timestamp, message }) =>
      type === "message" &&
      timestamp !== undefined &&
      message?.role === "assistant" &&
      message.model === "claude"
        ? [message.usage]
        : [],
    );
    expect(rows).toHaveLength(3);
    expect(rows.reduce(addUsage)).toEqual(all);
  });

  it("never launches a session killed before its harness started", async () => {
    const { session, rpc } = open(() => ({ text: answer() }));
    session.kill();
    await expect(session.send("go")).resolves.toMatchObject({
      status: "failed",
      errorMessage: "the session has ended",
    });
    await session.close();
    expect(rpc.children).toHaveLength(0);
    expect(readSidecar(session)).toMatchObject({ status: "aborted" });
  });

  it("belongs to the scope it was opened in, not to the step that sends a turn", async () => {
    const run = new ExecutionScope();
    const { session, child } = withExecutionScope(run, () =>
      open(() => ({ text: answer() })),
    );
    // A step: a scope of its own, which ends once the turn is in.
    const step = run.fork();
    const first = await withExecutionScope(step, () => session.send("one"));
    expect(first.status).toBe("completed");
    step.close();
    await step.drain();
    expect(child().closed).toBe(false);
    // The next step's turn reaches the same process.
    const next = run.fork();
    expect(
      (await withExecutionScope(next, () => session.send("two"))).status,
    ).toBe("completed");
    next.close();
    await next.drain();
    // A turn from a step that already closed is refused.
    await expect(
      withExecutionScope(next, () => session.send("late")),
    ).resolves.toMatchObject({ status: "failed" });
  });

  it("is closed by its scope's drain and killed by its cancellation", async () => {
    const draining = new ExecutionScope();
    const drained = withExecutionScope(draining, () =>
      open(() => ({ text: answer() })),
    );
    await drained.session.send("one");
    draining.close();
    await draining.drain();
    expect(drained.child().protocol.ended).toBe(true);
    expect(readSidecar(drained.session)).toMatchObject({
      status: "completed",
      turns: 1,
    });

    const cancelling = new ExecutionScope();
    const cancelled = withExecutionScope(cancelling, () =>
      open(() => ({ hang: true })),
    );
    const turn = cancelled.session.send("go");
    await vi.waitFor(() => expect(cancelled.child().commands).toHaveLength(1));
    cancelling.cancel();
    await expect(turn).resolves.toMatchObject({ status: "aborted" });
    await cancelling.drain();
    expect(readSidecar(cancelled.session).status).toBe("aborted");
  });

  it("ends as failed when its harness dies between two turns, and takes no turn after", async () => {
    const { session, child } = open(() => ({ text: answer() }));
    expect((await session.send("one")).status).toBe("completed");
    expect(session.ended).toBe(false);
    // pi crashes while nothing is asked of it.
    child().stderr.emit("data", Buffer.from("fatal: out of memory\n"));
    child().exit(1);
    await vi.waitFor(() => expect(session.ended).toBe(true));
    await vi.waitFor(() =>
      expect(readSidecar(session)).toMatchObject({
        status: "failed",
        turns: 1,
      }),
    );
    expect(readRecords(session).at(-1)).toMatchObject({
      type: "session.end",
      status: "failed",
      exitCode: 1,
      error: "pi exited with status 1: fatal: out of memory",
    });
    expect(live(session.id).status).toBe("failed");
    // Nothing is written to the dead process, and closing changes nothing.
    await expect(session.send("two")).resolves.toMatchObject({
      status: "failed",
      errorMessage: "the session has ended",
    });
    expect(child().commands.filter((c) => c.type === "prompt")).toHaveLength(1);
    await session.close();
    expect(readSidecar(session).status).toBe("failed");
    expect(
      readRecords(session).filter((r) => r.type === "session.end"),
    ).toHaveLength(1);
  });

  it("rejects, as no result may, when the turn's process group would not go", async () => {
    const stuck = new ManualRecovery("child process group 7000 still exists");
    const { session, rpc } = open(() => ({ exit: 1 }), { stuck });
    // Not a failed turn to retry: something may still be writing.
    await expect(session.send("go")).rejects.toBe(stuck);
    expect(session.ended).toBe(true);
    expect(readSidecar(session)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("child process group 7000 still exists"),
    });
    // Every later call says so again, and nothing is launched or written.
    await expect(session.send("again")).rejects.toBe(stuck);
    await expect(session.close()).rejects.toBe(stuck);
    expect(rpc.children).toHaveLength(1);
    expect(
      rpc.children[0].commands.filter((c) => c.type === "prompt"),
    ).toHaveLength(1);
  });

  it("reports a group that would not go to the scope that owns the session", async () => {
    const stuck = new ManualRecovery("child process group 7000 still exists");
    const scope = new ExecutionScope();
    const { session } = withExecutionScope(scope, () =>
      open(() => ({ text: answer() }), { stuck }),
    );
    await session.send("one");
    scope.close();
    await expect(scope.drain()).rejects.toBe(stuck);
  });

  it("writes no prompt after a cancellation that came while the turn was being sent", async () => {
    const { session, child } = open(() => ({ text: answer() }));
    await session.send("one");
    // The session is open: only the turn's own await stands before the write.
    const turn = session.send("two");
    session.kill();
    await expect(turn).resolves.toMatchObject({ status: "aborted" });
    const written = child().commands.map((c) => c.message ?? c.type);
    expect(written).not.toContain("two");
    // The abort that was written is the last thing pi heard.
    expect(written).toEqual(["one", "abort"]);
    expect(readSidecar(session).status).toBe("aborted");
  });

  it("writes no prompt for a step that closed while the turn was being sent", async () => {
    const run = new ExecutionScope();
    const { session, child } = withExecutionScope(run, () =>
      open(() => ({ text: answer() })),
    );
    await session.send("one");
    const step = run.fork();
    const turn = withExecutionScope(step, () => session.send("two"));
    step.close();
    await expect(turn).resolves.toMatchObject({ status: "failed" });
    expect(child().commands.filter((c) => c.type === "prompt")).toHaveLength(1);
    await session.close();
  });

  it("refuses a second turn while one runs, without disturbing it", async () => {
    let release: (turn: RpcTurn) => void = () => {};
    const { session } = open(
      () =>
        new Promise<RpcTurn>((resolve) => {
          release = resolve;
        }),
    );
    const first = session.send("one");
    await expect(session.send("two")).resolves.toMatchObject({
      status: "failed",
      errorMessage: "a turn of the session is already running",
    });
    await vi.waitFor(() => expect(release).not.toBe(undefined));
    await Promise.resolve();
    release({ text: answer() });
    await expect(first).resolves.toMatchObject({ status: "completed" });
    await session.close();
  });

  it("refuses a harness that runs no session, before anything is recorded", () => {
    const logRoot = makeTempDir();
    expect(() =>
      openSubagentSession(
        {
          definition: definition(),
          opts: {},
          parentCwd: makeTempDir(),
          logRoot,
          outputSchema: answerSchema,
        },
        {
          adapter: {
            thinking: [],
            available: async () => ({ ok: true }),
            run: async () => ({ ok: true, output: "", exitCode: 0 }),
          },
        },
      ),
    ).toThrow("runs no multi-turn session");
    expect(fs.readdirSync(logRoot)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "runs a claude implementer's implement and fix turns as one hosted session that writes only in its target",
    async () => {
      const bin = makeTempDir();
      fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", {
        mode: 0o755,
      });
      // Two checkouts: the session's own, and the worktree the stage runs in.
      const parentCwd = fs.realpathSync(makeTempDir());
      const target = fs.realpathSync(makeTempDir());
      for (const dir of [parentCwd, target])
        fs.mkdirSync(path.join(dir, ".git"));
      fs.writeFileSync(path.join(target, "AGENTS.md"), "target rules");
      // What stands in for Claude Code: a real process on the launch's host,
      // which writes the file each line of its input names, where it runs.
      const writer = path.join(makeTempDir(), "writer.mjs");
      fs.writeFileSync(
        writer,
        [
          'import * as fs from "node:fs";',
          'import * as readline from "node:readline";',
          "const lines = readline.createInterface({ input: process.stdin });",
          'lines.on("line", (name) => {',
          '  fs.writeFileSync(name, "written");',
          '  process.stdout.write(process.cwd() + "\\n");',
          "});",
        ].join("\n"),
      );
      type Piped = {
        stdin: { write(text: string): void; end(): void };
        stdout: NodeJS.EventEmitter;
        once(event: "exit", listener: () => void): void;
      };
      const seen: { options?: Record<string, unknown>; ran: string[] } = {
        ran: [],
      };
      const adapter = createClaudeAdapter({
        loadSdk: async () => ({
          query: ({ prompt, options }) => {
            seen.options = options;
            const start = options.spawnClaudeCodeProcess as (spawn: {
              command: string;
              args: string[];
              cwd?: string;
              env: NodeJS.ProcessEnv;
              signal: AbortSignal;
            }) => Piped;
            const child = start({
              command: process.execPath,
              args: [writer],
              cwd: options.cwd as string,
              env: process.env,
              signal: new AbortController().signal,
            });
            const left = new Promise<void>((resolve) => {
              child.once("exit", () => resolve());
            });
            return {
              async *[Symbol.asyncIterator]() {
                let turn = 0;
                for await (const message of prompt) {
                  turn += 1;
                  const text = (message as { message: { content: string } })
                    .message.content;
                  const wrote = new Promise<string>((resolve) => {
                    child.stdout.once("data", (chunk) =>
                      resolve(String(chunk).trim()),
                    );
                  });
                  child.stdin.write(`turn-${turn}.txt\n`);
                  seen.ran.push(await wrote);
                  yield {
                    type: "system",
                    subtype: "init",
                    model: "claude-opus-5-5",
                    claude_code_version: "2.1.347",
                    tools: [
                      "Bash",
                      "Edit",
                      "Glob",
                      "Grep",
                      "Read",
                      "Write",
                      "StructuredOutput",
                    ],
                  };
                  yield {
                    type: "result",
                    subtype: "success",
                    is_error: false,
                    result: `did: ${text}`,
                    structured_output: {
                      done: true,
                      declines: turn === 2 ? ["F2"] : [],
                    },
                    modelUsage: {
                      "claude-opus-5-5": {
                        inputTokens: 10 * turn,
                        outputTokens: 5 * turn,
                      },
                    },
                  };
                }
                // The input ended: Claude Code leaves, and the stream with it.
                child.stdin.end();
                await left;
              },
              interrupt: async () => {},
              initializationResult: async () => ({}),
            };
          },
        }),
        version: async () => "2.1.347 (Claude Code)",
        env: { PATH: bin },
        sdkLocation: () => undefined,
      });
      const session = openSubagentSession(
        {
          definition: definition(),
          opts: {
            harness: "claude",
            cwd: target,
            tools: ["read", "grep", "find", "bash", "edit", "write"],
          },
          parentCwd,
          logRoot: makeTempDir(),
          sessionId: "claude-session",
          outputSchema: answerSchema,
        },
        { adapter },
      );

      const first = await session.send("implement the phase");
      expect(first).toMatchObject({
        status: "completed",
        output: "did: implement the phase",
        value: { done: true, declines: [] },
      });
      const second = await session.send("fix F1 and F2");
      expect(second).toMatchObject({
        status: "completed",
        value: { done: true, declines: ["F2"] },
      });
      // The session's totals so far, never the turn's alone.
      expect(second.usage).toMatchObject({ input: 20, output: 10 });
      await session.close();
      // One process took both turns, in the target and nowhere else.
      expect(seen.ran).toEqual([target, target]);
      expect(seen.options).toMatchObject({ cwd: target });
      expect(fs.readdirSync(target).sort()).toEqual([
        ".git",
        "AGENTS.md",
        "turn-1.txt",
        "turn-2.txt",
      ]);
      expect(fs.readdirSync(parentCwd)).toEqual([".git"]);
      // And one recording, with the target's instructions on its first input.
      const records = readRecords(session);
      expect(records.map((r) => r.type)).toEqual([
        "session.start",
        "session.input",
        "session.init",
        "session.input",
        "message",
        "session.end",
      ]);
      expect(records[0]).toMatchObject({ harness: "claude", cwd: target });
      expect(records[1]).toMatchObject({
        instructionFiles: [path.join(target, "AGENTS.md")],
      });
      expect(records[3]).not.toHaveProperty("instructionFiles");
      expect(records.at(-1)).toMatchObject({
        status: "completed",
        exitCode: 0,
        turns: 2,
        tokens: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
      });
    },
  );
});
