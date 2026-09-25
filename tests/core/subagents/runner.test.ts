import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type TSchema, Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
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

/** A child process stand-in the tests drive by hand; no real pi is ever spawned. */
class FakeChild implements SpawnedChild {
  pid: number | undefined = 4321;
  killed = false;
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
  command: string;
  args: string[];
  options: SpawnChildOptions;
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-runner-"));
  tempDirs.push(dir);
  return dir;
}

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
function run(
  config: Partial<Omit<RunSubagentConfig, "opts">> & {
    opts?: Partial<SpawnOptions>;
  } = {},
  child = new FakeChild(),
): RunFixture {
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
    },
    {
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return child;
      },
    },
  );
  const call = calls[0];
  if (!call) throw new Error("spawn was never called");
  return { handle, child, call, parentCwd };
}

/**
 * The schema'd twin of `run()`. The config literal stays un-annotated on
 * purpose: only its inferred type resolves the schema overload, so `handle`
 * comes back as the structured handle the callers actually get.
 */
function runStructured<T extends TSchema>(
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
        calls.push({ command, args, options });
        return child;
      },
    },
  );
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
  it("prefers per-spawn options over the definition and the parent session", () => {
    const { call } = run({
      definition: definition({ model: "def/model", thinking: "low" }),
      opts: { model: "opt/model", thinking: "high" },
      parentModel: "parent/model",
      parentThinking: "medium",
    });

    expect(argAfter(call.args, "--model")).toBe("opt/model");
    expect(argAfter(call.args, "--thinking")).toBe("high");
  });

  it("prefers the definition over the parent session", () => {
    const { call } = run({
      definition: definition({ model: "def/model", thinking: "low" }),
      parentModel: "parent/model",
      parentThinking: "medium",
    });

    expect(argAfter(call.args, "--model")).toBe("def/model");
    expect(argAfter(call.args, "--thinking")).toBe("low");
  });

  it("falls back to the parent session when neither opts nor definition sets them", () => {
    const { call } = run({
      parentModel: "parent/model",
      parentThinking: "medium",
    });

    expect(argAfter(call.args, "--model")).toBe("parent/model");
    expect(argAfter(call.args, "--thinking")).toBe("medium");
  });

  it("omits both flags when no source supplies them and records model null", () => {
    const { call, handle } = run();

    expect(call.command).toBe("pi");
    expect(call.args.slice(0, 4)).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
    ]);
    expect(call.args).not.toContain("--model");
    expect(call.args).not.toContain("--thinking");
    expect(call.args.at(-1)).toBe("do the thing");
    expect(readSidecar(handle).model).toBeNull();
  });

  it("passes the system prompt through a temp file that exists while the child runs", () => {
    const { call, child } = run({
      definition: definition({ systemPrompt: "you are terse" }),
    });

    const promptFile = argAfter(call.args, "--append-system-prompt");
    expect(promptFile).toBeDefined();
    expect(fs.readFileSync(String(promptFile), "utf8")).toBe("you are terse");

    child.emitClose(0);
    expect(fs.existsSync(String(promptFile))).toBe(false);
  });

  it("omits --append-system-prompt for a blank system prompt", () => {
    const { call } = run({ definition: definition({ systemPrompt: "   " }) });

    expect(call.args).not.toContain("--append-system-prompt");
  });

  it("runs the child in opts.cwd while its trace files stay under the parent cwd", () => {
    const childCwd = makeTempDir();
    const { call, handle, parentCwd } = run({ opts: { cwd: childCwd } });

    const traceDir = path.join(parentCwd, ".pi", "subagents");
    expect(call.options.cwd).toBe(childCwd);
    expect(path.dirname(handle.outputFile)).toBe(traceDir);
    expect(path.dirname(handle.metadataFile)).toBe(traceDir);
    expect(readSidecar(handle).cwd).toBe(childCwd);
  });

  it("runs the child in the parent cwd when no override is given", () => {
    const { call, parentCwd } = run();

    expect(call.options.cwd).toBe(parentCwd);
    expect(call.options.shell).toBe(false);
    expect(call.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
  });
});

describe("runSubagent output tee", () => {
  it("transcribes stdout chunks split mid-JSON and flushes a trailing partial line", () => {
    const { handle, child } = run();
    const first = assistantEvent("hello");

    child.emitStdout(first.slice(0, 20));
    child.emitStdout(`${first.slice(20)}\n`);
    // No trailing newline: only the close-time flush can render this one.
    child.emitStdout(assistantEvent("done"));
    expect(readOutput(handle)).toBe("hello\n");

    child.emitClose(0);
    expect(readOutput(handle)).toBe("hello\ndone\n");
  });

  it("decodes a multibyte character split across stdout chunks", async () => {
    const { handle, child } = run();
    const bytes = Buffer.from(`${assistantEvent("olá — ✓ 🎉")}\n`, "utf8");
    // Cut inside the four-byte emoji and inside the three-byte check mark.
    const emoji = bytes.indexOf(Buffer.from("🎉", "utf8"));
    const check = bytes.indexOf(Buffer.from("✓", "utf8"));
    child.emitStdoutBytes(bytes.subarray(0, check + 1));
    child.emitStdoutBytes(bytes.subarray(check + 1, emoji + 2));
    child.emitStdoutBytes(bytes.subarray(emoji + 2));
    child.emitClose(0);

    expect(readOutput(handle)).toBe("olá — ✓ 🎉\n");
    await expect(handle.wait()).resolves.toMatchObject({
      output: "olá — ✓ 🎉",
    });
  });

  it("decodes a multibyte character split across stderr chunks", () => {
    const { handle, child } = run();
    const bytes = Buffer.from("naïve\n", "utf8");
    const cut = bytes.indexOf(Buffer.from("ï", "utf8")) + 1;
    child.emitStderrBytes(bytes.subarray(0, cut));
    child.emitStderrBytes(bytes.subarray(cut));
    child.emitClose(1);

    expect(readOutput(handle)).toBe("[stderr] naïve\n");
  });

  it("marks stderr lines and flushes an unterminated trailing fragment", () => {
    const { handle, child } = run();

    child.emitStderr("boom\n");
    child.emitStderr("\n");
    expect(readOutput(handle)).toBe("[stderr] boom\n");

    child.emitStderr("half a line");
    child.emitClose(1);
    expect(readOutput(handle)).toBe("[stderr] boom\n[stderr] half a line\n");
  });
});

describe("runSubagent lifecycle", () => {
  it("writes a running sidecar before the child finishes", () => {
    const { handle } = run({ parentModel: "parent/model" });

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

  it("resolves completed with the final assistant text on a zero exit", async () => {
    const { handle, child } = run({ parentModel: "parent/model" });

    child.emitStdout(`${assistantEvent("first")}\n${assistantEvent("last")}\n`);
    child.emitClose(0);

    await expect(handle.wait()).resolves.toEqual({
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

  it("resolves failed on a non-zero exit, without an error message", async () => {
    const { handle, child } = run();

    child.emitClose(1);

    await expect(handle.wait()).resolves.toEqual({
      status: "failed",
      output: "",
      exitCode: 1,
    });
    expect(readSidecar(handle).status).toBe("failed");
  });

  it("kills with SIGTERM, resolves aborted, and is idempotent", async () => {
    const { handle, child } = run();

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

  it("fails a zero exit whose final reply ended in an error", async () => {
    const { handle, child } = run();

    child.emitStdout(`${assistantEvent("partial answer")}\n`);
    child.emitStdout(`${failedAssistantEvent("error", "overloaded")}\n`);
    child.emitClose(0);

    await expect(handle.wait()).resolves.toEqual({
      status: "failed",
      output: "partial answer",
      exitCode: 0,
      errorMessage: "overloaded",
    });
    expect(readSidecar(handle).status).toBe("failed");
    expect(readSidecar(handle).abortReason).toBeUndefined();
  });

  it("fails a zero exit whose final reply was aborted, naming the stop reason", async () => {
    const { handle, child } = run();

    child.emitStdout(`${failedAssistantEvent("aborted")}\n`);
    child.emitClose(0);

    await expect(handle.wait()).resolves.toMatchObject({
      status: "failed",
      errorMessage: "Request aborted",
    });
  });

  it("completes when a retry supersedes an errored reply", async () => {
    const { handle, child } = run();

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

  it("escalates to SIGKILL when the child outlives the grace period", async () => {
    vi.useFakeTimers();
    try {
      const { handle, child } = run();

      handle.kill();
      // A SIGTERM-ignoring child keeps running: `killed` is already true from
      // the delivered signal, so only the unsettled state can trigger escalation.
      expect(child.signals).toEqual(["SIGTERM"]);

      vi.advanceTimersByTime(5000);
      expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);

      child.emitClose(null);
      await expect(handle.wait()).resolves.toMatchObject({ status: "aborted" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not escalate when the child exits within the grace period", async () => {
    vi.useFakeTimers();
    try {
      const { handle, child } = run();

      handle.kill();
      child.emitClose(null);
      vi.advanceTimersByTime(5000);

      expect(child.signals).toEqual(["SIGTERM"]);
      await expect(handle.wait()).resolves.toMatchObject({ status: "aborted" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves failed naming the pi binary when the child cannot be spawned", async () => {
    const child = new FakeChild();
    child.pid = undefined;
    const { handle } = run({}, child);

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

  it("records an error from a live child without settling the run", async () => {
    const { handle, child } = run();
    child.emitSpawn();

    child.emitError(new Error("kill EPERM"));

    // The child is still alive, so nothing is terminal yet.
    await expect(raceSettled(handle.wait())).resolves.toBe("pending");
    expect(readOutput(handle)).toContain("kill EPERM");
    expect(readSidecar(handle).status).toBe("running");

    child.emitClose(0);
    await expect(handle.wait()).resolves.toMatchObject({ status: "completed" });
  });

  it("escalates to SIGKILL at once when SIGTERM cannot be delivered", async () => {
    const child = new FakeChild();
    child.undeliverableSignals.add("SIGTERM");
    const { handle } = run({}, child);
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
    const { handle } = run({}, child);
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

  it("returns the same promise from every wait() call", async () => {
    const { handle, child } = run();

    const first = handle.wait();
    child.emitClose(0);

    expect(handle.wait()).toBe(first);
    await expect(first).resolves.toMatchObject({ status: "completed" });
  });

  it("resolves failed when spawning throws synchronously", async () => {
    const parentCwd = makeTempDir();

    const handle = runSubagent(
      { definition: definition(), opts: { prompt: "go" }, parentCwd },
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
  });
});

describe("runSubagent structured output", () => {
  const schema = Type.Object({ answer: Type.Number() });

  it("resolves completed with the parsed value when the final message conforms", async () => {
    const { handle, child } = runStructured(schema);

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

  it("fails validation for JSON that does not conform, keeping the raw text", async () => {
    const { handle, child } = runStructured(schema);

    child.emitStdout(`${assistantEvent('{"answer":"nope"}')}\n`);
    child.emitClose(0);

    const result = await handle.wait();
    expect(result).toMatchObject({
      status: "failed",
      exitCode: 0,
      output: '{"answer":"nope"}',
    });
    expect(result.errorMessage).toMatch(/structured output does not conform/);
    expect("value" in result).toBe(false);
    expect(readSidecar(handle).status).toBe("failed");
  });

  it("fails validation for prose-wrapped JSON rather than digging the value out", async () => {
    const { handle, child } = runStructured(schema);

    child.emitStdout(`${assistantEvent('Here you go: {"answer":42}')}\n`);
    child.emitClose(0);

    const result = await handle.wait();
    expect(result).toMatchObject({
      status: "failed",
      exitCode: 0,
      output: 'Here you go: {"answer":42}',
    });
    expect(result.errorMessage).toMatch(/not valid JSON/);
    expect("value" in result).toBe(false);
    expect(readSidecar(handle).status).toBe("failed");
  });

  it("skips validation on a non-zero exit, leaving the failure as it found it", async () => {
    const { handle, child } = runStructured(schema);

    child.emitStdout(`${assistantEvent('{"answer":42}')}\n`);
    child.emitClose(1);

    await expect(handle.wait()).resolves.toEqual({
      status: "failed",
      output: '{"answer":42}',
      exitCode: 1,
    });
    expect(readSidecar(handle).status).toBe("failed");
  });

  it("fails an errored final reply before validating it", async () => {
    const { handle, child } = runStructured(schema);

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

  it("skips validation for a killed child", async () => {
    const { handle, child } = runStructured(schema);

    child.emitStdout(`${assistantEvent('{"answer":42}')}\n`);
    handle.kill();
    child.emitClose(null);

    await expect(handle.wait()).resolves.toEqual({
      status: "aborted",
      output: '{"answer":42}',
      exitCode: null,
      abortReason: "owner",
    });
    expect(readSidecar(handle).status).toBe("aborted");
  });

  it("still passes a prompt file, in the fixed argv order, with a blank system prompt", () => {
    const { call } = runStructured(schema, {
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
  });

  it("appends the schema instruction after the definition's system prompt", () => {
    const { call } = runStructured(schema);

    const promptFile = argAfter(call.args, "--append-system-prompt");
    const text = fs.readFileSync(String(promptFile), "utf8");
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
    const f = run({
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
    f.child.emitClose(0);
    await f.handle.wait();
  });
});
