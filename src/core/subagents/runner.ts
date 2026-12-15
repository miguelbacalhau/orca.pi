/**
 * The runner: the lifecycle every subagent launch goes through, whatever its
 * harness. It captures the caller's scopes, allocates the recording,
 * registers cancellation and drain with the owning execution scope, journals
 * the spawn and returns the handle; only then does the adapter launch, on a
 * `ProcessHost` bound to the target worktree. It settles exactly once, after
 * the adapter returned and every process the host started is gone.
 */
import * as path from "node:path";
import type { Static, TSchema } from "typebox";
import { currentExecutionScope } from "../execution/api.ts";
import type { HarnessEvent, SessionInput, TokenUsage } from "./events.ts";
import { isPersisted, tokensOf } from "./events.ts";
import {
  createProcessHost,
  type HostSystem,
  hostSystem,
  injectedSystem,
  LaunchCancelled,
  type SpawnFn,
} from "./harness/host.ts";
import { DEFAULT_HARNESS, harnessAdapter } from "./harness/registry.ts";
import type {
  HarnessAdapter,
  HarnessOutcome,
  HarnessRequest,
} from "./harness/types.ts";
import {
  addLiveAgent,
  type LiveAgent,
  settleLiveAgent,
  touchLiveAgent,
} from "./live.ts";
import { createRecording, type RecordedEvent } from "./recording.ts";
import { currentSpawnScope } from "./scope.ts";
import { checkStructuredOutput } from "./structured.ts";
import { createTranscript } from "./transcript.ts";
import type {
  AgentDefinition,
  SpawnAttribution,
  SpawnOptions,
  SpawnScope,
  StructuredSubagentHandle,
  StructuredSubagentResult,
  SubagentHandle,
  SubagentResult,
  ThinkingLevel,
} from "./types.ts";

export type {
  SpawnChildOptions,
  SpawnedChild,
  SpawnFn,
} from "./harness/host.ts";

export interface RunSubagentConfig {
  definition: AgentDefinition;
  opts: SpawnOptions;
  /** The spawning session's ctx.cwd, which a relative `opts.cwd` is resolved against. */
  parentCwd: string;
  /** The log root the recording is created in, whatever the child's cwd. */
  logRoot: string;
  /** The spawning session's own recording. */
  parentRecording?: string;
  /** Parent session model as "provider/id", when it has one. */
  parentModel?: string;
  parentThinking?: ThinkingLevel;
  /** The spawning pi session's id, which owns the live agent. */
  sessionId?: string;
  /**
   * When set, the child is told to answer with a value conforming to it, and
   * its answer is validated against it before the run settles.
   */
  outputSchema?: TSchema;
}

export interface RunnerDeps {
  /** Stands in for the process spawn; no real process or group is touched. */
  spawn?: SpawnFn;
  /** Stands in for the whole operating-system side of the host. */
  system?: HostSystem;
  /** Stands in for the registered adapter of the launch's harness. */
  adapter?: HarnessAdapter;
}

/** Internal settle shape: `value` is set exactly when a schema'd run validated. */
type SettledResult = SubagentResult & { value?: unknown };

/**
 * Launches a child for `definition` on its harness, recording the session's
 * normalized events in `<logRoot>/<id>.jsonl`. The recording exists, with its
 * `session.start`, before this returns; a log root that cannot be written
 * throws here, and nothing is ever recorded anywhere else.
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
  const harness = opts.harness ?? DEFAULT_HARNESS;
  const adapter = deps.adapter ?? harnessAdapter(harness);
  // Only pi can inherit the interactive session's model: it names a model of
  // pi's own registry.
  const model =
    opts.model ??
    definition.model ??
    (harness === "pi" ? config.parentModel : undefined);
  // The session's thinking level is inherited only where the harness
  // accepts it; elsewhere the child runs on the harness's own default.
  const thinking =
    opts.thinking ??
    definition.thinking ??
    (config.parentThinking !== undefined &&
    adapter.thinking.includes(config.parentThinking)
      ? config.parentThinking
      : undefined);
  const tools = opts.tools ?? definition.tools;
  // A relative target is relative to the spawning session, never to wherever
  // this process happens to stand.
  if (!path.isAbsolute(parentCwd))
    throw new Error(`subagent parent cwd must be absolute, got ${parentCwd}`);
  const childCwd = path.resolve(parentCwd, opts.cwd ?? ".");
  const system =
    deps.system ?? (deps.spawn ? injectedSystem(deps.spawn) : hostSystem());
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
  if (execution && !system.gated)
    throw new Error("owned subagents require POSIX");

  const workflow: SpawnAttribution | undefined =
    scope === undefined
      ? undefined
      : { runId: scope.runId, phase: scope.phase };

  // The recording owns ids and file naming end to end. The file exists and
  // holds its `session.start` once this returns, before anything can
  // reference it.
  if (!path.isAbsolute(config.logRoot))
    throw new Error(
      `subagent log root must be absolute, got ${config.logRoot}`,
    );
  const { objective, attempt, phase } = opts.subject ?? {};
  const recording = createRecording(config.logRoot, {
    ...(config.parentRecording === undefined
      ? {}
      : { parent: config.parentRecording }),
    harness,
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    agent: definition.name,
    description: definition.description,
    cwd: childCwd,
    ...(workflow === undefined ? {} : { workflow }),
    ...(objective === undefined ? {} : { objective }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(phase === undefined ? {} : { phase }),
  });
  const { id, file: sessionFile } = recording;

  // A recording that cannot be written must not take the run down with it:
  // the first failure is noted on the live transcript and the run goes on to
  // its own outcome.
  let recordingFailed = false;
  function record(write: () => void): void {
    try {
      write();
    } catch (error) {
      if (recordingFailed) return;
      recordingFailed = true;
      try {
        live.notice("error", [`recording failed: ${errorText(error)}`]);
        touchLiveAgent(id);
      } catch {}
    }
  }

  const persist = (event: RecordedEvent): void =>
    record(() => recording.write(event));

  let resolveWait: ((result: SettledResult) => void) | undefined;
  const waitPromise = new Promise<SettledResult>((resolve) => {
    resolveWait = resolve;
  });

  // The runtime union (optional `value`) meets the static promise (`value`
  // required on "completed") here and only here; the overload signatures above
  // encode which callers may rely on it. api.ts contains no casts.
  const wait = (): Promise<StructuredSubagentResult<unknown>> =>
    waitPromise as Promise<StructuredSubagentResult<unknown>>;

  // The live view of this run, registered before anything launches.
  const live = createTranscript({ id });
  const liveAgent: LiveAgent = {
    id,
    name: definition.name,
    description: definition.description,
    sessionId: config.sessionId ?? "",
    model: model ?? null,
    cwd: childCwd,
    ...(workflow === undefined ? {} : { workflow }),
    ...(opts.reportsFailure ? { reportsFailure: true } : {}),
    status: "running",
    startedAt: Date.now(),
    transcript: live.transcript,
  };

  let settled = false;
  let killRequested = false;

  // Each event feeds the live transcript, and the recording when it is
  // one a recording keeps: deltas and partial results are live only.
  function emit(event: HarnessEvent): void {
    if (settled) return;
    if (
      event.type === "notice" &&
      event.lines.length === 0 &&
      event.tokens === undefined
    )
      return;
    if (isPersisted(event)) persist(event);
    if (live.apply(event)) touchLiveAgent(id);
  }

  // The last stderr lines: all a harness that died without a reply said.
  const stderrTail: string[] = [];
  const abort = new AbortController();
  const host = createProcessHost({
    cwd: childCwd,
    system,
    check: () => execution?.assertOpen(),
    onStderr: (lines) => {
      stderrTail.push(...lines);
      stderrTail.splice(0, stderrTail.length - STDERR_TAIL_LINES);
      emit({ type: "notice", level: "stderr", lines });
    },
    onError: (message) =>
      emit({ type: "notice", level: "error", lines: [message] }),
  });

  /** The one terminal transition: the recording, the live agent and the result agree. */
  function settle(
    status: SubagentResult["status"],
    output: string,
    exitCode: number | null,
    errorMessage?: string,
    validated?: { value: unknown },
    totals?: TokenUsage,
  ): void {
    if (settled) return;
    settled = true;
    // Only the owner's kill() ever produces `aborted`; saying so lets a
    // reader tell a cancellation from a failure without guessing.
    const reason =
      status === "aborted" ? { abortReason: "owner" as const } : {};
    // The harness's own final totals win; without them the live transcript
    // counted what the stream reported, on every outcome. A run that
    // reported nothing stays unreported rather than reading as zero.
    // Only the four counts of them: a harness's usage object may carry more.
    const usage =
      tokensOf(totals) ??
      (live.transcript.usageReported ? live.transcript.usage : undefined);
    const tokens = usage === undefined ? {} : { tokens: usage };
    // The whole error goes in a notice: `session.end` is clipped to fit the
    // line a listing reads.
    // A reply or a tool cut short is recorded as far as it got, so a replay
    // shows what the live transcript shows.
    try {
      for (const event of live.unfinished()) persist(event);
    } catch {}
    if (errorMessage !== undefined)
      persist({ type: "notice", level: "error", lines: [errorMessage] });
    record(() =>
      recording.end({
        status,
        exitCode,
        ...reason,
        ...tokens,
        ...(errorMessage === undefined ? {} : { error: errorMessage }),
      }),
    );
    // Whatever else fails, the live agent ends and the waiter gets its result.
    try {
      live.finalize({
        status,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...tokens,
      });
    } catch {}
    try {
      settleLiveAgent(id, status, reason.abortReason);
    } catch {}
    resolveWait?.({
      status,
      output,
      exitCode,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...reason,
      ...(usage === undefined ? {} : { usage }),
      ...(validated ?? {}),
    });
  }

  /** Reads the adapter's answer into the run's outcome. */
  function conclude(
    outcome: HarnessOutcome | undefined,
    thrown: unknown,
    stopFailure: unknown,
  ): void {
    const output = outcome?.output ?? "";
    const exitCode = outcome ? outcome.exitCode : host.exitCode;
    const verdict = judge(outcome, thrown, stopFailure);
    settle(
      verdict.status,
      output,
      exitCode,
      verdict.error,
      verdict.validated,
      outcome?.tokens,
    );
  }

  interface Verdict {
    status: SubagentResult["status"];
    error?: string;
    validated?: { value: unknown };
  }

  function judge(
    outcome: HarnessOutcome | undefined,
    thrown: unknown,
    stopFailure: unknown,
  ): Verdict {
    // A process beyond reach, or a group that would not go, is the truth
    // about the run whatever else happened to it.
    if (host.lost !== undefined) return { status: "failed", error: host.lost };
    if (stopFailure !== undefined)
      return { status: "failed", error: errorText(stopFailure) };
    if (killRequested) return { status: "aborted" };
    if (outcome === undefined)
      return { status: "failed", error: errorText(thrown) };
    // A clean exit whose final reply errored is a failure first.
    if (outcome.error !== undefined)
      return { status: "failed", error: outcome.error };
    if (!outcome.ok)
      return { status: "failed", error: exitFailure(outcome.exitCode) };
    if (outputSchema === undefined) return { status: "completed" };
    if (outcome.structured === undefined)
      return { status: "failed", error: "structured output is missing" };
    if ("error" in outcome.structured)
      return { status: "failed", error: outcome.structured.error };
    // The adapter parsed; the original schema decides.
    const checked = checkStructuredOutput(
      outputSchema,
      outcome.structured.value,
    );
    return checked.ok
      ? { status: "completed", validated: { value: checked.value } }
      : { status: "failed", error: checked.error };
  }

  /** Why a harness that ended badly without saying so failed, as far as it shows. */
  function exitFailure(code: number | null): string {
    const how =
      code === null ? "exited abnormally" : `exited with status ${code}`;
    const said = capTail(stderrTail.join("\n").trim());
    return said === "" ? `${harness} ${how}` : `${harness} ${how}: ${said}`;
  }

  const request: HarnessRequest = {
    prompt: opts.prompt,
    systemPrompt: definition.systemPrompt,
    cwd: childCwd,
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(tools === undefined ? {} : { tools }),
    isolated: opts.noExtensions || definition.noExtensions === true,
    approve: opts.approve === true,
    ...(outputSchema === undefined ? {} : { schema: outputSchema }),
  };

  /**
   * Runs the adapter to its end, then ends whatever it left running: a
   * result that arrives before its process exits still waits for the
   * streams to drain, the process to close and its group to be gone.
   */
  async function launch(): Promise<void> {
    let outcome: HarnessOutcome | undefined;
    let thrown: unknown;
    try {
      if (killRequested) throw new LaunchCancelled();
      outcome = await adapter.run(request, {
        host,
        signal: abort.signal,
        emit,
      });
    } catch (error) {
      thrown = error;
    }
    host.stop();
    let stopFailure: unknown;
    try {
      await host.drain();
    } catch (error) {
      stopFailure = error;
    }
    try {
      conclude(outcome, thrown, stopFailure);
    } catch (error) {
      // Nothing may leave the waiter pending or the live agent running.
      settle("failed", outcome?.output ?? "", host.exitCode, errorText(error));
    }
    if (stopFailure !== undefined) throw stopFailure;
  }

  // Resolves once the run settled; rejects when a group would not go.
  let finished: Promise<void> = Promise.resolve();

  function kill(): void {
    if (settled || killRequested) return;
    killRequested = true;
    // No spawn starts from here on, not even one an abort listener tries.
    // Then graceful first: the adapter asks its harness to stop, and what is
    // running is terminated.
    host.refuse();
    abort.abort();
    host.stop();
  }

  const input: SessionInput = {
    type: "session.input",
    prompt: request.prompt,
    ...(request.systemPrompt.trim() === ""
      ? {}
      : { instructions: request.systemPrompt }),
    ...(outputSchema === undefined ? {} : { schema: outputSchema }),
    cwd: childCwd,
    ...(tools === undefined ? {} : { tools }),
  };

  const handle = { id, sessionFile, wait, kill };
  try {
    execution?.registerChild({ kill, drain: () => finished });
    // The prompt opens the transcript, live and on replay alike.
    persist(input);
    live.apply(input);
    addLiveAgent(liveAgent);
    scope?.onSpawn(handle, definition);
    execution?.assertOpen();
  } catch (error) {
    // Nothing launched, and now nothing will.
    kill();
    settle("aborted", "", null);
    throw error;
  }
  // The launch starts only after the caller holds the handle, so a kill()
  // made right away still comes before any process: the adapter's
  // synchronous prefix, which may open a gate, is not run from here.
  finished = Promise.resolve().then(launch);
  // A scope's drain reports a group that would not go; outside one the
  // failed result already says it.
  finished.catch(() => {});
  return handle;
}

/** How many trailing stderr lines an exit failure may quote. */
const STDERR_TAIL_LINES = 8;
/** And how many characters of them. */
const STDERR_TAIL_CHARS = 1024;

function capTail(text: string): string {
  return text.length <= STDERR_TAIL_CHARS
    ? text
    : `…${text.slice(text.length - STDERR_TAIL_CHARS)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
