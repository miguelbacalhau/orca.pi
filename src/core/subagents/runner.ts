/**
 * The runner: the lifecycle every subagent launch goes through, whatever its
 * harness, one-shot (`runSubagent`) or a session of several turns
 * (`openSubagentSession`). It captures the caller's scopes, allocates the recording,
 * registers cancellation and drain with the owning execution scope, journals
 * the spawn and returns the handle; only then does the adapter launch, on a
 * `ProcessHost` bound to the target worktree. It settles exactly once, after
 * the adapter returned and every process the host started is gone, and what
 * the child's shells left running.
 */
import * as path from "node:path";
import type { Static, TSchema } from "typebox";
import {
  agentShells,
  currentExecutionScope,
  quitting,
  type Shells,
} from "../execution/api.ts";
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
  HarnessExit,
  HarnessLaunch,
  HarnessOutcome,
  HarnessSession,
  OutageKind,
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
  SessionTurnResult,
  SpawnAttribution,
  SpawnOptions,
  SpawnScope,
  StructuredSubagentHandle,
  StructuredSubagentResult,
  SubagentHandle,
  SubagentResult,
  SubagentSession,
  ThinkingLevel,
} from "./types.ts";
import { addUsage, emptyUsage, usageBeyond } from "./usage.ts";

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

/** A session's launch: a run's, without a prompt, and always with a schema. */
export type OpenSessionConfig<T extends TSchema = TSchema> = Omit<
  RunSubagentConfig,
  "opts" | "outputSchema"
> & {
  opts: Omit<SpawnOptions, "prompt">;
  /** The one schema every turn's answer is validated against. */
  outputSchema: T;
};

export interface RunnerDeps {
  /** Stands in for the process spawn; no real process or group is touched. */
  spawn?: SpawnFn;
  /** Stands in for the whole operating-system side of the host. */
  system?: HostSystem;
  /** Stands in for the registered adapter of the launch's harness. */
  adapter?: HarnessAdapter;
  /** How long a closed session's harness gets to leave on its own. */
  closeGraceMs?: number;
}

/** Internal settle shape: `value` is set exactly when a schema'd run validated. */
type SettledResult = SubagentResult & { value?: unknown };

interface Verdict {
  status: SubagentResult["status"];
  error?: string;
  outage?: OutageKind;
  validated?: { value: unknown };
}

/** How a launch ends, as `Launch.settle` records it. */
interface Ending {
  status: SubagentResult["status"];
  output: string;
  exitCode: number | null;
  error?: string;
  outage?: OutageKind;
  cut?: true;
  validated?: { value: unknown };
  /** The harness's own totals, which win over the stream's counts. */
  totals?: TokenUsage;
  /** A multi-turn session's turn count. */
  turns?: number;
}

/**
 * What every launch shares, one-shot or session: the resolved choices, the
 * recording with its `session.start`, the live agent, the process host, and
 * the one terminal transition. Nothing has started when this returns.
 */
function createLaunch(
  config: Omit<RunSubagentConfig, "opts"> & {
    opts: Omit<SpawnOptions, "prompt">;
  },
  deps: RunnerDeps,
  multiTurn: boolean,
) {
  const { definition, opts, parentCwd, outputSchema } = config;
  const harness = opts.harness ?? DEFAULT_HARNESS;
  const adapter = deps.adapter ?? harnessAdapter(harness);
  if (multiTurn && adapter.launch === undefined)
    throw new Error(`the ${harness} harness runs no multi-turn session`);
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
  const execution = opts.unowned ? undefined : currentExecutionScope();
  const scope: SpawnScope | undefined = opts.unowned
    ? undefined
    : (currentSpawnScope() ??
      (execution
        ? { runId: execution.id, phase: "step", onSpawn: () => {} }
        : undefined));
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

  let resolveEnded: ((result: SettledResult) => void) | undefined;
  const ended = new Promise<SettledResult>((resolve) => {
    resolveEnded = resolve;
  });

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
  /** Sees every event the harness reports, before it is applied. */
  let observe: ((event: HarnessEvent) => void) | undefined;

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
    observe?.(event);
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

  /**
   * The tokens used so far. The harness's own totals win; without them the
   * live transcript counted what the stream reported, on every outcome. A
   * run that reported nothing stays unreported rather than reading as zero.
   * Only the four counts of them: a harness's usage object may carry more.
   */
  function usageOf(totals: TokenUsage | undefined): TokenUsage | undefined {
    return (
      tokensOf(totals) ??
      (live.transcript.usageReported ? live.transcript.usage : undefined)
    );
  }

  /** The one terminal transition: the recording, the live agent and the result agree. */
  function settle(ending: Ending): void {
    if (settled) return;
    settled = true;
    const { status, output, exitCode, error: errorMessage } = ending;
    // Only the owner's kill() ever produces `aborted`; saying so lets a
    // reader tell a cancellation from a failure without guessing.
    const reason =
      status === "aborted" ? { abortReason: "owner" as const } : {};
    const usage = usageOf(ending.totals);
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
        ...(ending.turns === undefined ? {} : { turns: ending.turns }),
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
    resolveEnded?.({
      status,
      output,
      exitCode,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(ending.outage ? { outage: ending.outage } : {}),
      ...(ending.cut ? { cut: true as const } : {}),
      ...reason,
      ...(usage === undefined ? {} : { usage }),
      ...(ending.validated ?? {}),
    });
  }

  /** Reads what the adapter answered, or failed with, into an outcome. */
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
    // Ended by the process that quits, with everything else: no failure of its.
    if (quitting() && !outcome?.ok) return { status: "aborted" };
    if (outcome === undefined)
      return { status: "failed", error: errorText(thrown) };
    // A clean exit whose final reply errored is a failure first.
    if (outcome.error !== undefined)
      return {
        status: "failed",
        error: outcome.error,
        ...(outcome.outage ? { outage: outcome.outage } : {}),
      };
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

  // Read once, here: the recording's first `session.input` names the very
  // files the adapter is handed. A file that cannot be read fails the
  // launch when it starts, as a result, never this call.
  let projectInstructions: HarnessLaunch["projectInstructions"];
  let prepareFailure: { error: unknown } | undefined;
  try {
    projectInstructions = adapter.projectInstructions?.(childCwd);
  } catch (error) {
    prepareFailure = { error };
  }

  const request: HarnessLaunch = {
    systemPrompt: definition.systemPrompt,
    cwd: childCwd,
    ...(model === undefined ? {} : { model }),
    // Only beside the spawn's own model: a provider says nothing of another's.
    ...(opts.provider === undefined || opts.model === undefined
      ? {}
      : { provider: opts.provider }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(opts.exact === true ? { exact: true } : {}),
    ...(opts.extension === undefined ? {} : { extension: opts.extension }),
    ...(opts.shells === undefined ? {} : { shells: opts.shells }),
    ...(tools === undefined ? {} : { tools }),
    ...(opts.web === true ? { web: true } : {}),
    isolated: opts.noExtensions || definition.noExtensions === true,
    approve: opts.approve === true,
    ...(outputSchema === undefined ? {} : { schema: outputSchema }),
    ...(projectInstructions === undefined ? {} : { projectInstructions }),
  };

  /** Throws what keeps the launch from starting: a kill, or a failed read. */
  function assertStartable(): void {
    if (killRequested) throw new LaunchCancelled();
    if (prepareFailure !== undefined) throw prepareFailure.error;
  }

  /** What its shells start, where nobody else is to end that. */
  let shells: Shells | undefined;
  /** What the harness is handed as it starts; throws what keeps it from that. */
  function starts(): HarnessLaunch {
    assertStartable();
    if (opts.shells === undefined && (!tools || tools.includes("bash")))
      shells = agentShells();
    return shells ? { ...request, shells: shells.file } : request;
  }
  /**
   * Waits for every process of the launch to be gone, and ends what its shells
   * left in groups of their own: nothing of a child outlives it.
   */
  async function drain(): Promise<void> {
    try {
      await host.drain();
    } finally {
      await shells?.end();
    }
  }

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

  /** A turn's `session.input`: the first of a launch says what holds for all. */
  function inputOf(prompt: string, first: boolean): SessionInput {
    return {
      type: "session.input",
      prompt,
      ...(first && request.systemPrompt.trim() !== ""
        ? { instructions: request.systemPrompt }
        : {}),
      ...(first && outputSchema !== undefined ? { schema: outputSchema } : {}),
      ...(first && projectInstructions && projectInstructions.files.length > 0
        ? { instructionFiles: projectInstructions.files }
        : {}),
      cwd: childCwd,
      ...(first && tools !== undefined ? { tools } : {}),
    };
  }

  /** Records a turn's prompt: it opens the turn, live and on replay alike. */
  function input(prompt: string, first: boolean): void {
    const event = inputOf(prompt, first);
    persist(event);
    if (live.apply(event)) touchLiveAgent(id);
  }

  /**
   * Hands the launch to its owners, before anything starts: the execution
   * scope gets its cancellation and drain, the live registry the agent, and
   * the spawn scope the handle, which is how a run journals the session.
   * `prompt` is a one-shot run's, recorded first.
   */
  function register(
    handle: SubagentHandle | StructuredSubagentHandle<unknown>,
    drain: () => Promise<void>,
    prompt?: string,
  ): void {
    try {
      execution?.registerChild({ kill: handle.kill, drain });
      if (prompt !== undefined) input(prompt, true);
      addLiveAgent(liveAgent);
      scope?.onSpawn(handle, definition);
      execution?.assertOpen();
    } catch (error) {
      // Nothing launched, and now nothing will.
      kill();
      settle({ status: "aborted", output: "", exitCode: null });
      throw error;
    }
  }

  return {
    id,
    sessionFile,
    adapter,
    starts,
    drain,
    host,
    signal: abort.signal,
    ended,
    emit,
    input,
    usageOf,
    settle,
    judge,
    kill,
    register,
    /** What the replies reported so far. */
    get reported(): TokenUsage {
      return live.transcript.usage;
    },
    get settled() {
      return settled;
    },
    get killRequested() {
      return killRequested;
    },
    set observe(listener: ((event: HarnessEvent) => void) | undefined) {
      observe = listener;
    },
  };
}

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
  const launch = createLaunch(config, deps, false);
  const { host } = launch;
  const prompt = config.opts.prompt;

  // The runtime union (optional `value`) meets the static promise (`value`
  // required on "completed") here and only here; the overload signatures above
  // encode which callers may rely on it. api.ts contains no casts.
  const wait = (): Promise<StructuredSubagentResult<unknown>> =>
    launch.ended as Promise<StructuredSubagentResult<unknown>>;

  /**
   * Runs the adapter to its end, then ends whatever it left running: a
   * result that arrives before its process exits still waits for the
   * streams to drain, the process to close and its group to be gone.
   */
  async function run(): Promise<void> {
    let outcome: HarnessOutcome | undefined;
    let thrown: unknown;
    try {
      outcome = await launch.adapter.run(
        { ...launch.starts(), prompt },
        { host, signal: launch.signal, emit: launch.emit },
      );
    } catch (error) {
      thrown = error;
    }
    host.stop();
    let stopFailure: unknown;
    try {
      await launch.drain();
    } catch (error) {
      stopFailure = error;
    }
    const output = outcome?.output ?? "";
    const exitCode = outcome ? outcome.exitCode : host.exitCode;
    try {
      const verdict = launch.judge(outcome, thrown, stopFailure);
      launch.settle({
        ...verdict,
        output,
        exitCode,
        ...(outcome?.cut ? { cut: true as const } : {}),
        ...(outcome?.tokens === undefined ? {} : { totals: outcome.tokens }),
      });
    } catch (error) {
      // Nothing may leave the waiter pending or the live agent running.
      launch.settle({
        status: "failed",
        output,
        exitCode: host.exitCode,
        error: errorText(error),
      });
    }
    if (stopFailure !== undefined) throw stopFailure;
  }

  // Resolves once the run settled; rejects when a group would not go.
  let finished: Promise<void> = Promise.resolve();

  const handle = {
    id: launch.id,
    sessionFile: launch.sessionFile,
    wait,
    kill: launch.kill,
  };
  launch.register(handle, () => finished, prompt);
  // The launch starts only after the caller holds the handle, so a kill()
  // made right away still comes before any process: the adapter's
  // synchronous prefix, which may open a gate, is not run from here.
  finished = Promise.resolve().then(run);
  // A scope's drain reports a group that would not go; outside one the
  // failed result already says it.
  finished.catch(() => {});
  return handle;
}

/** How long a closed session's harness gets to leave before it is terminated. */
export const CLOSE_GRACE_MS = 5000;

/**
 * Opens a multi-turn session for `definition` on its harness: one child,
 * one recording, and as many turns as the caller sends, each answered like
 * a one-shot run and validated against `config.outputSchema`, the only
 * schema the session ever has. The recording holds every turn: a
 * `session.input` per prompt, and `session.end` only once the session is
 * closed, killed, or a turn failed by anything but an outage.
 *
 * The lifecycle is `runSubagent`'s. The recording exists and the session is
 * registered with the calling scopes before this returns; the harness
 * launches only afterwards; and it is the caller's execution scope at the
 * time of this call that owns the child, so a session meant to outlive a
 * step is opened in the scope of the run around it. That scope's drain
 * closes a session nobody closed.
 */
export function openSubagentSession<T extends TSchema>(
  config: OpenSessionConfig<T>,
  deps: RunnerDeps = {},
): SubagentSession<Static<T>> {
  const launch = createLaunch(config, deps, true);
  const { host, adapter } = launch;
  const startSession = adapter.launch;
  if (startSession === undefined)
    throw new Error("the harness runs no multi-turn session");

  let turns = 0;
  let busy = false;
  /** The last completed turn's text: what the session's result carries. */
  let lastOutput = "";
  /** The harness's own totals as of its last answer. */
  let totals: TokenUsage | undefined;
  /** What its replies had reported by then. */
  let reportedThen = emptyUsage();
  /** Those totals, and what the replies of a turn since cut off reported. */
  const totalsNow = (): TokenUsage | undefined =>
    totals === undefined
      ? undefined
      : addUsage(totals, usageBeyond(launch.reported, reportedThen));
  let compacted = false;
  /** The last turn met an outage, and none completed since. */
  let outage: Verdict | undefined;
  launch.observe = (event) => {
    if (event.type === "notice" && event.compaction !== undefined)
      compacted = true;
  };

  let launchFailure: { error: unknown } | undefined;
  // Set once the session is registered: the harness, or undefined for one
  // that never came up.
  let launched: Promise<HarnessSession | undefined> =
    Promise.resolve(undefined);

  let ending: Promise<Verdict> | undefined;
  /**
   * Ends the session: terminates what still runs, waits for it to be gone,
   * and settles with `verdict` unless something truer happened. The first
   * call decides; every caller gets what the session settled as.
   */
  function end(verdict: Verdict, output = lastOutput): Promise<Verdict> {
    ending ??= (async () => {
      host.stop();
      let stopFailure: unknown;
      try {
        await launch.drain();
      } catch (error) {
        stopFailure = error;
      }
      const final: Verdict =
        host.lost !== undefined
          ? { status: "failed", error: host.lost }
          : stopFailure !== undefined
            ? { status: "failed", error: errorText(stopFailure) }
            : launch.killRequested
              ? { status: "aborted" }
              : verdict;
      launch.settle({
        status: final.status,
        output,
        exitCode: host.exitCode,
        ...(final.error === undefined ? {} : { error: final.error }),
        totals: totalsNow(),
        turns,
      });
      if (stopFailure !== undefined) throw stopFailure;
      return final;
    })();
    return ending;
  }

  /** `end`, for a caller that reports the failure as a result instead. */
  async function ended(verdict: Verdict, output?: string): Promise<Verdict> {
    try {
      return await end(verdict, output);
    } catch (error) {
      return { status: "failed", error: errorText(error) };
    }
  }

  type Turn = SessionTurnResult<Static<T>>;
  const refused = (error: string): Turn => ({
    status: "failed",
    output: "",
    exitCode: null,
    errorMessage: error,
    compacted: false,
  });

  async function send(prompt: string): Promise<Turn> {
    if (busy) return refused("a turn of the session is already running");
    if (launch.settled || ending !== undefined) {
      // Rejects for a session whose process group would not go.
      await ending;
      return refused("the session has ended");
    }
    busy = true;
    compacted = false;
    turns += 1;
    launch.input(prompt, turns === 1);
    let outcome: HarnessOutcome | undefined;
    let thrown: unknown;
    try {
      // The step this turn runs in must still be open, whoever owns the session.
      const sending = config.opts.unowned ? undefined : currentExecutionScope();
      sending?.assertOpen();
      if (launch.killRequested) throw new LaunchCancelled();
      const session = await launched;
      if (session === undefined)
        throw launchFailure?.error ?? new LaunchCancelled();
      // All of it again, now that the harness is up: a kill, the harness's
      // own death or the step's end while this waited must leave the prompt
      // unsent. An abort already written is never followed by a prompt.
      if (launch.killRequested || ending !== undefined)
        throw new LaunchCancelled();
      sending?.assertOpen();
      outcome = await session.send(prompt);
    } catch (error) {
      thrown = error;
    }
    busy = false;
    if (outcome?.tokens !== undefined) {
      totals = outcome.tokens;
      reportedThen = launch.reported;
    }
    const output = outcome?.output ?? "";
    let verdict: Verdict;
    try {
      verdict = launch.judge(outcome, thrown, undefined);
    } catch (error) {
      verdict = { status: "failed", error: errorText(error) };
    }
    const usage = launch.usageOf(totalsNow());
    const reported = usage === undefined ? {} : { usage };
    // The provider failed, and not the session: a harness that is still up
    // holds the conversation, and takes the turn again when it is asked to.
    outage = verdict.outage ? verdict : undefined;
    if (outage && harnessExit === undefined && ending === undefined)
      return {
        status: "failed",
        output,
        exitCode: null,
        ...(verdict.error === undefined ? {} : { errorMessage: verdict.error }),
        outage: verdict.outage,
        ...reported,
        compacted,
      };
    if (verdict.status === "completed" && ending === undefined) {
      lastOutput = output;
      return {
        status: "completed",
        output,
        exitCode: outcome?.exitCode ?? null,
        ...reported,
        value: verdict.validated?.value as Static<T>,
        compacted,
      };
    }
    // A turn that did not complete ends the session: what follows it is a
    // new session's to do. Not when its process group would not go: that
    // rejects, as no result may, so that nobody answers a failed turn by
    // launching another writer beside the one still running.
    const final = await end(
      verdict.status === "completed"
        ? { status: "failed", error: "the session ended during the turn" }
        : verdict,
      output,
    );
    return {
      status: final.status === "aborted" ? "aborted" : "failed",
      output,
      exitCode: outcome?.exitCode ?? host.exitCode,
      ...(final.error === undefined ? {} : { errorMessage: final.error }),
      ...(final.outage ? { outage: final.outage } : {}),
      ...(final.status === "aborted" ? { abortReason: "owner" as const } : {}),
      ...reported,
      compacted,
    };
  }

  const closeGrace = deps.closeGraceMs ?? CLOSE_GRACE_MS;
  let closing: Promise<void> | undefined;
  /** `close()` asked the harness to leave: its exit is the expected one. */
  let closeRequested = false;
  /** Set once the harness's process is gone. */
  let harnessExit: HarnessExit | undefined;
  /**
   * The harness is gone. Under a turn, the turn reports it; after a close,
   * it is what was asked for. Otherwise it died idle, between two turns,
   * and the session ends here as failed, so that its recording never calls
   * it completed and its owner opens another instead of sending to it.
   */
  function exited(exit: HarnessExit): void {
    harnessExit = exit;
    if (busy || closeRequested || ending !== undefined || launch.settled)
      return;
    void ended(
      launch.judge(
        {
          ok: false,
          output: "",
          exitCode: exit.exitCode,
          ...(exit.error === undefined ? {} : { error: exit.error }),
        },
        undefined,
        undefined,
      ),
    );
  }
  function close(): Promise<void> {
    closing ??= (async () => {
      // A session that already ended is only waited for: what its ending
      // could not clean up is this caller's to hear too.
      if (ending !== undefined) {
        await ending;
        return;
      }
      if (launch.settled) return;
      // A turn still running is not waited for: closing aborts it.
      if (busy) kill();
      const session = await launched;
      if (
        session !== undefined &&
        !launch.killRequested &&
        ending === undefined
      ) {
        closeRequested = true;
        // The harness leaves on its own, given the chance; `end` terminates
        // one that does not.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          session.close().catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, closeGrace);
            timer.unref?.();
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
      // What the adapter could not clean up is the session's failure.
      const failure =
        launchFailure !== undefined
          ? errorText(launchFailure.error)
          : harnessExit?.error;
      await end(
        failure === undefined
          ? (outage ?? { status: "completed" })
          : { status: "failed", error: failure },
      );
    })();
    return closing;
  }

  function kill(): void {
    if (launch.settled) return;
    launch.kill();
    // With no turn to report it, the kill itself ends the session.
    void ended({ status: "aborted" });
  }

  const handle = {
    id: launch.id,
    sessionFile: launch.sessionFile,
    wait: () => launch.ended as Promise<StructuredSubagentResult<unknown>>,
    kill,
  };
  // A scope that drains has closed: no turn can follow, so a session still
  // open is closed here rather than waited on forever.
  launch.register(handle, async () => {
    await close();
    await ending;
  });
  // As for a one-shot run: the harness launches only after the caller holds
  // the session, so a kill() made right away still comes before any process.
  launched = Promise.resolve().then(async () => {
    try {
      const session = await startSession(launch.starts(), {
        host,
        signal: launch.signal,
        emit: launch.emit,
      });
      void session.exited.then(exited);
      return session;
    } catch (error) {
      launchFailure = { error };
      return undefined;
    }
  });
  return {
    id: launch.id,
    sessionFile: launch.sessionFile,
    get ended() {
      return launch.settled || ending !== undefined;
    },
    send,
    close,
    kill,
  };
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
