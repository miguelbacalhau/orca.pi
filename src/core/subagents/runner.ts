import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Static, TSchema } from "typebox";
import {
  assertProcessGroupStopped,
  currentExecutionScope,
  gatedCommand,
  signalGroup,
} from "../execution/api.ts";
import { createJsonlReader, createTranscriber } from "./events.ts";
import {
  addLiveAgent,
  type LiveAgent,
  settleLiveAgent,
  touchLiveAgent,
} from "./live.ts";
import { currentSpawnScope } from "./scope.ts";
import { createAgentPaths, subagentsDir, writeMetadata } from "./store.ts";
import {
  parseStructuredOutput,
  renderSchemaInstruction,
} from "./structured.ts";
import { createTranscript } from "./transcript.ts";
import type {
  AgentDefinition,
  AgentMetadata,
  SpawnOptions,
  SpawnScope,
  StructuredSubagentHandle,
  StructuredSubagentResult,
  SubagentHandle,
  SubagentResult,
  ThinkingLevel,
} from "./types.ts";

/** The child command, resolved through PATH (which `bun run` extends). */
const PI_BINARY = "pi";

/** How long a SIGTERM'd child gets to exit before it is SIGKILL'd. */
const SIGKILL_GRACE_MS = 5000;

/** Minimal structural view of a spawned child, satisfiable by a test fake. */
export interface SpawnedChild {
  pid?: number | undefined;
  killed: boolean;
  stdin?: {
    write(data: string): unknown;
    end(data: string): void;
    destroy(): unknown;
    on(event: string, listener: () => void): unknown;
  } | null;
  stdout: NodeJS.EventEmitter | null;
  stderr: NodeJS.EventEmitter | null;
  on(event: string, listener: (...args: never[]) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface SpawnChildOptions {
  cwd: string;
  shell: false;
  stdio: ["ignore" | "pipe", "pipe", "pipe"];
  detached?: boolean;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: SpawnChildOptions,
) => SpawnedChild;

export interface RunSubagentConfig {
  definition: AgentDefinition;
  opts: SpawnOptions;
  /** The spawning session's ctx.cwd — anchors .pi/subagents regardless of opts.cwd. */
  parentCwd: string;
  /** Parent session model as "provider/id", when it has one. */
  parentModel?: string;
  parentThinking?: ThinkingLevel;
  /** The spawning pi session's id, which owns the live agent. */
  sessionId?: string;
  /**
   * When set, the child is instructed to emit only JSON conforming to it, and
   * its final output is validated against it before the run settles.
   */
  outputSchema?: TSchema;
}

export interface RunnerDeps {
  spawn?: SpawnFn;
}

// node's ChildProcess has overloaded `on` signatures that do not line up with
// the structural `SpawnedChild` a test fake can implement; the mismatch is
// confined to this one adapter.
const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, options) as unknown as SpawnedChild;

/** Writes the system prompt where `--append-system-prompt` can read it. */
function writePromptFile(
  systemPrompt: string,
): { dir: string; file: string } | undefined {
  if (systemPrompt.trim() === "") return undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  const file = path.join(dir, "prompt.md");
  fs.writeFileSync(file, systemPrompt, { encoding: "utf8", mode: 0o600 });
  return { dir, file };
}

/**
 * The full text the child's `--append-system-prompt` file carries: the
 * definition's system prompt, followed by the schema instruction when the spawn
 * is schema'd. A blank system prompt leaves the instruction standing alone, so a
 * schema always reaches the child even without a prompt of its own.
 */
function composePromptText(
  systemPrompt: string,
  outputSchema: TSchema | undefined,
): string {
  if (outputSchema === undefined) return systemPrompt;
  const instruction = renderSchemaInstruction(outputSchema);
  if (systemPrompt.trim() === "") return instruction;
  return `${systemPrompt}\n\n${instruction}`;
}

/**
 * Providers that pi's own built-in extensions register, by provider id.
 * `--no-extensions` turns those off too, so a child pinned to one of their
 * models loads just that extension back.
 */
const builtinProviders: Readonly<Record<string, string>> = {
  "llama.cpp": "builtin:llama.cpp",
};

/** Child argv, in a fixed order so it is deterministic to assert against. */
function buildChildArgs(params: {
  prompt: string;
  model: string | undefined;
  thinking: ThinkingLevel | undefined;
  promptFile: string | undefined;
}): string[] {
  const args = ["--mode", "json", "-p", "--no-session"];
  if (params.model !== undefined) args.push("--model", params.model);
  if (params.thinking !== undefined) args.push("--thinking", params.thinking);
  if (params.promptFile !== undefined) {
    args.push("--append-system-prompt", params.promptFile);
  }
  args.push(params.prompt);
  return args;
}

/** Internal settle shape: `value` is set exactly when a schema'd run validated. */
type SettledResult = SubagentResult & { value?: unknown };

/**
 * Launches a child pi process for `definition`, teeing its transcribed output
 * into `<parentCwd>/.pi/subagents/<id>.txt` and maintaining the `<id>.json`
 * sidecar alongside it.
 *
 * The returned handle's `wait()` never rejects: a child that fails to spawn, a
 * non-zero exit, and an abort all resolve as results. `spawn` is injectable so
 * tests can drive a fake child instead of a real pi process.
 *
 * With `config.outputSchema`, the child is told to answer in JSON conforming to
 * that schema and its final output is validated on the completed path: a
 * conforming run resolves `completed` carrying the parsed `value`, and a
 * non-conforming one resolves (and records) `failed` with the validation detail.
 */
export function runSubagent<T extends TSchema>(
  config: RunSubagentConfig & { outputSchema: T },
  deps?: RunnerDeps,
): StructuredSubagentHandle<Static<T>>;
export function runSubagent(
  config: RunSubagentConfig & { outputSchema?: undefined },
  deps?: RunnerDeps,
): SubagentHandle;
export function runSubagent(
  config: RunSubagentConfig,
  deps: RunnerDeps = {},
): StructuredSubagentHandle<unknown> {
  const { definition, opts, parentCwd, outputSchema } = config;
  const model = opts.model ?? definition.model ?? config.parentModel;
  const thinking =
    opts.thinking ?? definition.thinking ?? config.parentThinking;
  const tools = opts.tools ?? definition.tools;
  const noExtensions = opts.noExtensions || definition.noExtensions === true;
  const childCwd = opts.cwd ?? parentCwd;
  // Read once, synchronously: the scopes are whatever async context the
  // caller spawned from, and they must not drift while the handle is built.
  // An owned step outside any spawn scope still attributes its spawns, to
  // the step's own scope id.
  const execution = currentExecutionScope();
  const scope: SpawnScope | undefined =
    currentSpawnScope() ??
    (execution
      ? { runId: execution.id, phase: "step", onSpawn: () => {} }
      : undefined);
  execution?.assertOpen();
  if (execution && process.platform === "win32")
    throw new Error("owned subagents require POSIX");

  // The store owns ids and file naming end to end; outputFile is already
  // reserved (empty) by this call, so it is only ever appended to from here on.
  const { id, outputFile, metadataFile } = createAgentPaths(
    opts.storageRoot ?? subagentsDir(parentCwd),
    definition.name,
  );

  function appendLines(lines: string[]): void {
    if (lines.length === 0) return;
    fs.appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
  }

  let resolveWait: ((result: SettledResult) => void) | undefined;
  const waitPromise = new Promise<SettledResult>((resolve) => {
    resolveWait = resolve;
  });

  // The runtime union (optional `value`) meets the static promise (`value`
  // required on "completed") here and only here; the overload signatures above
  // encode which callers may rely on it. api.ts contains no casts.
  const wait = (): Promise<StructuredSubagentResult<unknown>> =>
    waitPromise as Promise<StructuredSubagentResult<unknown>>;

  const meta: AgentMetadata = {
    id,
    name: definition.name,
    description: definition.description,
    pid: null,
    model: model ?? null,
    cwd: childCwd,
    status: "running",
    startedAt: new Date().toISOString(),
    ...(scope === undefined
      ? {}
      : { workflow: { runId: scope.runId, phase: scope.phase } }),
  };

  // The live view of this run, registered once the child is up (or, for a
  // spawn that never started, directly as failed).
  const live = createTranscript({ id });
  const liveAgent: LiveAgent = {
    id,
    name: meta.name,
    description: meta.description,
    sessionId: config.sessionId ?? "",
    model: meta.model,
    cwd: childCwd,
    ...(meta.workflow === undefined ? {} : { workflow: meta.workflow }),
    ...(opts.reportsFailure ? { reportsFailure: true } : {}),
    status: "running",
    startedAt: Date.now(),
    transcript: live.transcript,
  };

  const promptFile = writePromptFile(
    composePromptText(definition.systemPrompt, outputSchema),
  );
  const args = buildChildArgs({
    prompt: opts.prompt,
    model,
    thinking,
    promptFile: promptFile?.file,
  });
  const flags: string[] = [];
  if (noExtensions) {
    flags.push("--no-extensions");
    const builtin = builtinProviders[model?.split("/")[0] ?? ""];
    if (builtin !== undefined) flags.push("-e", builtin);
  }
  if (opts.approve) flags.push("--approve");
  if (tools !== undefined)
    flags.push(
      ...(tools.length ? ["--tools", tools.join(",")] : ["--no-tools"]),
    );
  args.splice(args.length - 1, 0, ...flags);

  function cleanUpPromptFile(): void {
    if (promptFile) fs.rmSync(promptFile.dir, { recursive: true, force: true });
  }

  let child: SpawnedChild;
  try {
    child = (deps.spawn ?? defaultSpawn)(
      execution ? "/bin/sh" : PI_BINARY,
      execution ? gatedCommand(PI_BINARY, args) : args,
      {
        cwd: childCwd,
        shell: false,
        stdio: [execution ? "pipe" : "ignore", "pipe", "pipe"],
        ...(execution ? { detached: true } : {}),
      },
    );
  } catch (error) {
    // A synchronous throw (bad arguments, unusable cwd) leaves no child to
    // signal, so the handle is terminal from birth.
    const errorMessage = spawnFailureMessage(error);
    appendLines([`[error] ${errorMessage}`]);
    cleanUpPromptFile();
    writeMetadata(metadataFile, {
      ...meta,
      status: "failed",
      endedAt: new Date().toISOString(),
      usage: live.transcript.usage,
    });
    live.finalize({ status: "failed", errorMessage });
    liveAgent.status = "failed";
    liveAgent.endedAt = Date.now();
    addLiveAgent(liveAgent);
    resolveWait?.({
      status: "failed",
      output: "",
      exitCode: null,
      errorMessage,
      usage: live.transcript.usage,
    });
    const stillborn = { id, outputFile, metadataFile, wait, kill: () => {} };
    // Even a spawn that never started is the scope's to journal.
    scope?.onSpawn(stillborn, definition);
    return stillborn;
  }

  meta.pid = child.pid ?? null;
  const closed = new Promise<void>((resolve) => {
    child.on("close", () => resolve());
  });
  child.stdin?.on("error", () => {});

  // One decoder per stream: a multibyte character split across two chunks
  // is held back until its last byte arrives instead of becoming U+FFFD.
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  const decode = (decoder: StringDecoder, chunk: unknown): string =>
    Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);

  // Each stdout line is parsed once and feeds both the `.txt` trace and the
  // live transcript.
  const reader = createJsonlReader();
  const transcriber = createTranscriber();
  function consume(events: unknown[]): void {
    const lines: string[] = [];
    let changed = false;
    for (const event of events) {
      lines.push(...transcriber.event(event));
      if (live.apply(event)) changed = true;
    }
    appendLines(lines);
    if (changed) touchLiveAgent(id);
  }
  child.stdout?.on("data", (chunk: unknown) => {
    consume(reader.feed(decode(stdoutDecoder, chunk)));
  });

  /** An error the run survives: the trace and the live transcript both say so. */
  function recordError(message: string): void {
    appendLines([`[error] ${message}`]);
    live.notice("error", [message]);
    touchLiveAgent(id);
  }

  // stderr is not JSONL, so it gets its own line buffer and a marker prefix.
  let stderrBuffer = "";
  function feedStderr(chunk: string): string[] {
    stderrBuffer += chunk;
    const parts = stderrBuffer.split("\n");
    stderrBuffer = parts.pop() ?? "";
    return parts.filter((part) => part.trim() !== "");
  }
  function recordStderr(lines: string[]): void {
    if (lines.length === 0) return;
    appendLines(lines.map((line) => `[stderr] ${line}`));
    live.notice("stderr", lines);
    touchLiveAgent(id);
  }
  child.stderr?.on("data", (chunk: unknown) => {
    recordStderr(feedStderr(decode(stderrDecoder, chunk)));
  });

  let settled = false;
  let spawned = false;
  let killRequested = false;
  let permitted = !execution;
  let killEscalated = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  // Node emits `spawn` once the child is actually running. It is the only way
  // to tell the two kinds of `error` apart: before it, an error means the
  // process never started (the missing-binary path); after it, the child is
  // alive and the error is about something else, most often a signal that
  // could not be delivered.
  child.on("spawn", () => {
    spawned = true;
  });

  // `error` and `close` can both fire for one child: the first terminal
  // transition wins and every later one is ignored, so the sidecar and the
  // result agree.
  function settle(
    status: SubagentResult["status"],
    exitCode: number | null,
    errorMessage?: string,
  ): void {
    if (settled) return;
    settled = true;
    if (killTimer !== undefined) clearTimeout(killTimer);
    consume([...reader.feed(stdoutDecoder.end()), ...reader.flush()]);
    stderrBuffer += stderrDecoder.end();
    if (stderrBuffer.trim() !== "") recordStderr([stderrBuffer]);
    stderrBuffer = "";
    cleanUpPromptFile();

    // Only a run that would otherwise be `completed` has an answer worth
    // validating; failed, aborted, and never-spawned runs pass straight through.
    // A clean exit whose final reply errored is a failure first: pi's JSON
    // mode does not turn that reply into an exit code.
    const output = transcriber.finalOutput();
    let finalStatus = status;
    let finalError = errorMessage;
    let validated: { value: unknown } | undefined;
    const replyError =
      status === "completed" ? transcriber.finalError() : undefined;
    if (replyError !== undefined) {
      finalStatus = "failed";
      finalError = replyError;
    } else if (status === "completed" && outputSchema !== undefined) {
      const parsed = parseStructuredOutput(outputSchema, output);
      if (parsed.ok) {
        validated = { value: parsed.value };
      } else {
        finalStatus = "failed";
        finalError = parsed.error;
      }
    }

    // Only the owner's kill() ever produces `aborted`; saying so lets a
    // reader tell a cancellation from a failure without guessing.
    const reason =
      finalStatus === "aborted" ? { abortReason: "owner" as const } : {};
    // The live transcript is the one that counts usage, on every outcome.
    const usage = live.transcript.usage;
    writeMetadata(metadataFile, {
      ...meta,
      status: finalStatus,
      ...reason,
      endedAt: new Date().toISOString(),
      usage,
    });
    live.finalize({
      status: finalStatus,
      ...(finalError !== undefined ? { errorMessage: finalError } : {}),
    });
    settleLiveAgent(id, finalStatus, reason.abortReason);
    resolveWait?.({
      status: finalStatus,
      output,
      exitCode,
      ...(finalError !== undefined ? { errorMessage: finalError } : {}),
      ...reason,
      usage,
      ...(validated ?? {}),
    });
  }

  // Nothing the gated command started may outlive it, a TERM-ignoring
  // grandchild included, and a leftover holding the pipes open would hold
  // `close` back. Once the group is gone the lifeline closes without waking
  // the gate's watchdog.
  child.on("exit", () => {
    if (execution && child.pid) signalGroup(child.pid, "SIGKILL");
  });
  child.on("close", (code: number | null) => {
    if (execution && child.pid) {
      signalGroup(child.pid, "SIGKILL");
      child.stdin?.destroy();
    }
    if (killRequested) {
      settle("aborted", code);
      return;
    }
    settle(code === 0 ? "completed" : "failed", code);
  });

  /** Signals the child, recording an undeliverable signal in the trace. */
  function sendSignal(signal: NodeJS.Signals): boolean {
    let delivered: boolean;
    if (execution && child.pid && child.stdin) {
      try {
        process.kill(-child.pid, signal);
        delivered = true;
      } catch {
        // During startup the detached group may not exist yet. If signalling
        // also fails through the handle, retain ownership until a real close.
        delivered = child.kill(signal);
      }
    } else delivered = child.kill(signal);
    if (!delivered && !settled) {
      recordError(signalFailureMessage(signal, meta.pid));
    }
    return delivered;
  }

  /** SIGKILLs a child that survived SIGTERM; once per run. */
  function escalateKill(): boolean {
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    if (killEscalated) return false;
    killEscalated = true;
    return sendSignal("SIGKILL");
  }

  child.on("error", (error: Error) => {
    const detail = error instanceof Error ? error.message : String(error);
    if (!spawned) {
      // The child never started; ENOENT arrives here, never as a throw.
      // The final error reaches the live transcript through settle().
      const errorMessage = spawnFailureMessage(error);
      appendLines([`[error] ${errorMessage}`]);
      settle("failed", null, errorMessage);
      return;
    }
    // Past `spawn`, the child is alive and will still emit `close` when it
    // exits, so the error is recorded but never settles the run on its own.
    recordError(detail);
    if (!killRequested) return;
    // The termination signal did not reach the child. Escalate immediately
    // rather than waiting out the grace period, and only when even SIGKILL
    // cannot be delivered report the truth: the child is beyond reach and may
    // still be running.
    if (escalateKill()) return;
    settle(
      "failed",
      null,
      `${signalFailureMessage("SIGKILL", meta.pid)}: ${detail}`,
    );
  });

  function kill(): void {
    if (settled || killRequested) return;
    killRequested = true;
    if (!permitted && child.stdin) {
      child.stdin.end("");
      return;
    }
    sendSignal("SIGTERM");
    killTimer = setTimeout(() => {
      // `child.killed` only reports that a signal was delivered, not that the
      // process exited, so escalation keys off the settle gate: still unsettled
      // means the child outlived SIGTERM.
      if (!settled) escalateKill();
    }, SIGKILL_GRACE_MS);
    // The escalation timer must never hold the parent process (or a test run)
    // open; `settle` clears it as soon as the child is gone.
    killTimer.unref?.();
  }

  const handle = { id, outputFile, metadataFile, wait, kill };
  try {
    execution?.registerChild({
      kill,
      drain: async () => {
        await closed;
        await assertProcessGroupStopped(execution ? child.pid : undefined);
      },
    });
    writeMetadata(metadataFile, meta);
    addLiveAgent(liveAgent);
    scope?.onSpawn(handle, definition);
    if (execution) {
      execution.assertOpen();
      if (!child.stdin) throw new Error("registration gate has no stdin");
      permitted = true;
      // Never end stdin while the child lives: EOF would start the gate's
      // escalation.
      child.stdin.write("go\n");
    }
  } catch (error) {
    kill();
    throw error;
  }
  return handle;
}

/** The failure message shown to callers, always naming the binary. */
function spawnFailureMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `failed to spawn "${PI_BINARY}": ${detail}`;
}

/** The message for a signal the running child could not be sent. */
function signalFailureMessage(
  signal: NodeJS.Signals,
  pid: number | null,
): string {
  const target =
    pid === null ? `"${PI_BINARY}" child` : `"${PI_BINARY}" child (pid ${pid})`;
  return `failed to send ${signal} to ${target}, it may still be running`;
}
