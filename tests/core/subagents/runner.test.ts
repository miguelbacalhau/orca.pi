import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type TSchema, Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ExecutionScope,
  withExecutionScope,
} from "../../../src/core/execution/api.ts";
import { createTranscriber } from "../../../src/core/subagents/events.ts";
import { LaunchCancelled } from "../../../src/core/subagents/harness/host.ts";
import type {
  HarnessAdapter,
  HarnessContext,
} from "../../../src/core/subagents/harness/types.ts";
import { liveAgent } from "../../../src/core/subagents/live.ts";
import {
  type RunSubagentConfig,
  runSubagent,
  type SpawnChildOptions,
  type SpawnedChild,
} from "../../../src/core/subagents/runner.ts";
import type {
  AgentDefinition,
  AgentMetadata,
  SpawnOptions,
} from "../../../src/core/subagents/types.ts";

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
  stdin = new FakeStdin();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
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

/** What a run whose messages report no usage spent. */
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-runner-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  // Every test starts with an empty live registry.
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/live-agents")
  ];
});

afterEach(() => {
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

function readSidecar(handle: { metadataFile: string }): AgentMetadata {
  return JSON.parse(fs.readFileSync(handle.metadataFile, "utf8"));
}

function readOutput(handle: { outputFile: string }): string {
  return fs.readFileSync(handle.outputFile, "utf8");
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
    const { call, handle } = await run({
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
    expect(call.args.at(-1)).toBe("do the thing");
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

  it("runs the child in opts.cwd, else the parent cwd, while its trace files stay under the parent cwd", async () => {
    const childCwd = makeTempDir();
    const { call, handle, parentCwd } = await run({ opts: { cwd: childCwd } });

    const traceDir = path.join(parentCwd, ".pi", "subagents");
    expect(call.options.cwd).toBe(childCwd);
    expect(path.dirname(handle.outputFile)).toBe(traceDir);
    expect(path.dirname(handle.metadataFile)).toBe(traceDir);
    expect(readSidecar(handle).cwd).toBe(childCwd);
    expect(call.options.shell).toBe(false);
    // Fd 0 is the gate's permit and lifeline; one-shot pi itself reads /dev/null.
    expect(call.shell).toBe("/bin/sh");
    expect(call.options.stdio).toEqual(["pipe", "pipe", "pipe"]);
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
  it("writes a running sidecar before the child finishes", async () => {
    const { handle } = await run({ parentModel: "parent/model" });

    const meta = readSidecar(handle);
    expect(meta).toMatchObject({
      id: handle.id,
      name: "My Agent",
      description: "Does a thing",
      pid: 4321,
      model: "parent/model",
      status: "running",
    });
    expect(meta.endedAt).toBeUndefined();
    expect(Date.parse(meta.startedAt)).not.toBeNaN();
  });

  it("writes usage and cost into the sidecar and the result on every outcome", async () => {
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
      const usage = {
        input: 15,
        output: 4,
        cacheRead: 6,
        cacheWrite: 8,
        cost: 0.75,
      };
      await expect(handle.wait()).resolves.toMatchObject({ status, usage });
      expect(readSidecar(handle)).toMatchObject({ status, usage });
    }
    const { handle, child } = await run();
    child.emitStdout(`${spent("one", 10, 0.5)}\n`);
    handle.kill();
    child.emitClose(null);
    const usage = {
      input: 10,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      cost: 0.5,
    };
    await expect(handle.wait()).resolves.toMatchObject({
      status: "aborted",
      usage,
    });
    expect(readSidecar(handle)).toMatchObject({ status: "aborted", usage });
  });

  it("resolves completed with the final assistant text on a zero exit", async () => {
    const { handle, child } = await run({ parentModel: "parent/model" });

    child.emitStdout(`${assistantEvent("first")}\n${assistantEvent("last")}\n`);
    child.emitClose(0);

    await expect(handle.wait()).resolves.toEqual({
      usage: NO_USAGE,
      status: "completed",
      output: "last",
      exitCode: 0,
    });
    const meta = readSidecar(handle);
    expect(meta.status).toBe("completed");
    expect(meta.model).toBe("parent/model");
    expect(meta.pid).toBe(4321);
    expect(Date.parse(String(meta.endedAt))).not.toBeNaN();
  });

  it("resolves failed on a non-zero exit, naming the status and what stderr last said", async () => {
    const { handle, child } = await run();

    child.emitClose(1);

    await expect(handle.wait()).resolves.toEqual({
      usage: NO_USAGE,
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
        },
        { spawn: () => new FakeChild() },
      ),
    ).toThrow(/must be absolute/);
  });

  it.skipIf(process.getuid?.() === 0)(
    "settles, live and waiting, when the recording cannot be written",
    async () => {
      const { handle, child } = await run();
      const dir = path.dirname(handle.outputFile);
      fs.chmodSync(handle.outputFile, 0o444);
      fs.chmodSync(dir, 0o555);
      try {
        // Streaming fails to append, settlement fails to replace the sidecar.
        child.emitStdout(`${assistantEvent("done")}\n`);
        child.emitStderr("a warning\n");
        child.emitClose(0);
        await expect(handle.wait()).resolves.toMatchObject({
          status: "completed",
          output: "done",
        });
      } finally {
        fs.chmodSync(dir, 0o755);
        fs.chmodSync(handle.outputFile, 0o644);
      }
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
      usage: NO_USAGE,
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
        usage: NO_USAGE,
        status: "failed",
        output: row.output,
        exitCode: 0,
        errorMessage: row.errorMessage,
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

  it("completes when a retry supersedes an errored reply", async () => {
    const { handle, child } = await run();

    child.emitStdout(`${failedAssistantEvent("error", "overloaded")}\n`);
    child.emitStdout(
      `${JSON.stringify({ type: "agent_end", messages: [], willRetry: true })}\n`,
    );
    child.emitStdout(`${assistantEvent("recovered")}\n`);
    child.emitClose(0);

    await expect(handle.wait()).resolves.toEqual({
      usage: NO_USAGE,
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
    expect(readSidecar(handle)).toMatchObject({ status: "failed", pid: null });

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
    expect(readSidecar(handle)).toMatchObject({ status: "failed", pid: null });
    expect(() => {
      handle.kill();
    }).not.toThrow();

    // The stillborn spawn is still registered live, as a failed agent.
    const agent = live(handle.id);
    expect(agent).toMatchObject({ status: "failed", sessionId: "session-1" });
    expect(agent.endedAt).toBeTypeOf("number");
    expect(agent.transcript.entries).toEqual([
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
      usage: NO_USAGE,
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
      usage: NO_USAGE,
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
      usage: NO_USAGE,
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
      "do the thing",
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

describe("explicit stage storage and child capabilities", () => {
  it("keeps transcripts outside child/session worktrees and restricts argv", async () => {
    const storageRoot = makeTempDir();
    const childCwd = makeTempDir();
    const f = await run({
      opts: {
        cwd: childCwd,
        storageRoot,
        tools: ["read", "grep"],
        noExtensions: true,
        approve: true,
      },
    });
    expect(path.dirname(f.handle.outputFile)).toBe(storageRoot);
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
    expect(narrowed.call.args).not.toContain("--no-extensions");
    narrowed.child.emitClose(0);
    await narrowed.handle.wait();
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

/** Whether process `pid` still exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

  function launchNow(adapter: HarnessAdapter) {
    const parentCwd = makeTempDir();
    return runSubagent(
      { definition: definition(), opts: { prompt: "go" }, parentCwd },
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
    expect(readSidecar(handle)).toMatchObject({ status: "aborted", pid: null });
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
      async run(_request, context) {
        const child = context.host.spawn({
          command: "/bin/sh",
          args: [
            "-c",
            `(trap '' TERM; exec sleep 30) & echo $! > "$1"; echo answered; sleep 30`,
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
      async run(_request, context) {
        const child = context.host.spawn({
          command: "/bin/sh",
          args: ["-c", "echo up; sleep 30"],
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

  it("writes the same .txt trace as the transcriber alone, and keeps the live one", async () => {
    const stream = recorded("tools");
    const { handle, child } = await run();
    // Uneven chunks, cut through lines and multibyte characters alike.
    const bytes = Buffer.from(stream, "utf8");
    for (let at = 0; at < bytes.length; at += 97) {
      child.emitStdoutBytes(bytes.subarray(at, at + 97));
    }
    child.emitClose(0);
    await handle.wait();

    const transcriber = createTranscriber();
    const expected = [...transcriber.feed(stream), ...transcriber.flush()];
    expect(readOutput(handle)).toBe(`${expected.join("\n")}\n`);
    const agent = live(handle.id);
    expect(agent.status).toBe("completed");
    expect(agent.transcript.entries.map((entry) => entry.kind)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);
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
    expect(agent.transcript.entries.slice(-2)).toMatchObject([
      { kind: "notice", level: "stderr", text: "fatal: provider went away" },
      {
        kind: "notice",
        level: "error",
        text: "pi exited with status 1: fatal: provider went away",
      },
    ]);
  });
});
