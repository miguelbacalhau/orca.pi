import type { Static, TSchema } from "typebox";
import type { Exec, ExecutionScope } from "../execution/api.ts";
import type { Lineage } from "./checkpoint-store.ts";
import type { Checkpoint, StepRunner } from "./checkpoints.ts";

/**
 * A phase declared once: a title and the TypeBox schemas of what goes in and
 * what comes out. The contract is the only thing a workflow file and an
 * implementing file both import; the static input and output types derive
 * from the schemas with `Static<T>`.
 */
export interface PhaseContract<In extends TSchema, Out extends TSchema> {
  readonly title: string;
  readonly input: In;
  readonly output: Out;
}

/** A contract paired with the code that fulfils it, from any file. */
export interface PhaseImplementation<In extends TSchema, Out extends TSchema> {
  readonly contract: PhaseContract<In, Out>;
  run(p: PhaseContext, input: Static<In>): Promise<Static<Out>>;
}

/** What a phase body gets: the run's identity, an owned exec, and the run's abort signal. */
export interface PhaseContext {
  readonly scope: ExecutionScope;
  step: StepRunner;
  readonly runId: string;
  /** The phase's title. */
  readonly phase: string;
  /** Runs a process owned by this phase: cancelled with it, drained before it ends. */
  readonly exec: Exec;
  /** The run's working directory; pass it to whatever the phase calls. */
  readonly cwd: string;
  /** Aborted by `WorkflowHandle.kill()`; pass it to `pi.exec` and `batch`. */
  readonly signal: AbortSignal;
  /** Appends a `log` line to the journal, attributed to this phase. Journal only: nothing reaches the UI. */
  log(message: string): void;
}

/**
 * What a workflow body gets: sequential phases, gates, the run's identity,
 * an owned exec, and the `host` its starter passed to `runWorkflow`.
 */
export interface WorkflowContext<Host = undefined> {
  readonly scope: ExecutionScope;
  step: StepRunner;
  readonly runId: string;
  /** Runs a process owned by the run: cancelled with it, drained before it ends. */
  readonly exec: Exec;
  /**
   * Whatever the code that started the run handed over — a session's `pi`
   * and `ctx`, for a workflow that asks the user things. The runner passes it
   * through without looking at it.
   */
  readonly host: Host;
  readonly cwd: string;
  readonly signal: AbortSignal;
  /**
   * Runs one declared phase and returns its validated output. Rejects when
   * another phase is still open, when the contract is not in the definition's
   * `phases`, when the input or output does not conform to the contract, and
   * with an `AbortError` once the run has been killed.
   */
  phase<In extends TSchema, Out extends TSchema>(
    impl: PhaseImplementation<In, Out>,
    input: Static<In>,
  ): Promise<Static<Out>>;
  /** Runs `check`, journals the verdict, and throws `GateFailed` on `{ ok: false }`. */
  gate(name: string, check: () => Promise<GateVerdict>): Promise<void>;
  /** Appends a `log` line to the journal, attributed to no phase. Journal only: nothing reaches the UI. */
  log(message: string): void;
}

export type GateVerdict = { ok: true } | { ok: false; detail: string };

/** A workflow: typed args and result, the declared phases, and the body that sequences them. */
export interface WorkflowDefinition<
  Args extends TSchema,
  Result extends TSchema,
  Host = undefined,
> {
  readonly name: string;
  readonly description: string;
  readonly args: Args;
  readonly result: Result;
  /** Every contract `run` may pass to `wf.phase`; the journal header lists them up front. */
  readonly phases: readonly PhaseContract<TSchema, TSchema>[];
  run(wf: WorkflowContext<Host>, args: Static<Args>): Promise<Static<Result>>;
}

/**
 * Where a run starts from: a directory, and the opaque value its body gets
 * as `wf.host`, which a workflow without one leaves out.
 */
export type WorkflowEnvironment<Host = undefined> = {
  /** The starter's directory: the default working directory and journal home. */
  cwd: string;
} & (undefined extends Host ? { host?: Host } : { host: Host });

export interface RunWorkflowOptions {
  /** Journal directory independent of the working directory. */
  storageRoot?: string;
  /** Synchronous durable linkage, called before ownership or any workflow effects. */
  onAllocated?(paths: {
    id: string;
    journalFile: string;
    metadataFile: string;
  }): void;
  /** The run's working directory; defaults to the environment's `cwd`. */
  cwd?: string;
  /** Synchronous durable linkage before acquiring lineage ownership. */
  onLineage?(lineage: { id: string; directory: string }): void;
  /** Explicit predecessor; all resumptions retain the same exclusive lineage. */
  previousJournal?: string;
  signal?: AbortSignal;
}

/** Outcome of a run, as resolved by `WorkflowHandle.wait()`. */
export type WorkflowResult<R> =
  | { status: "completed"; value: R }
  | { status: "failed"; error: string; phase?: string }
  | { status: "aborted"; phase?: string };

/** Caller handle returned by `runWorkflow`. */
export interface WorkflowHandle<R> {
  id: string;
  journalFile: string;
  metadataFile: string;
  wait(): Promise<WorkflowResult<R>>;
  kill(): void;
  /** Waits for callbacks and child processes to stop, then releases ownership. */
  drain(): Promise<void>;
}

export type WorkflowStatus = "running" | "completed" | "failed" | "aborted";

/** Shape of the `<id>.json` sidecar written next to each `<id>.jsonl` journal. */
export interface WorkflowMetadata {
  id: string;
  name: string;
  description: string;
  /** The run's working directory. */
  cwd: string;
  status: WorkflowStatus;
  startedAt: string;
  endedAt?: string;
  /** The open phase while running; afterwards, the phase the run ended in, when it ended inside one. */
  phase?: string;
  /** Titles of the declared phases, in declaration order. */
  phases: string[];
}

/** One line of the `<id>.jsonl` journal. */
export type JournalEvent =
  | { type: "checkpoint"; at: string; checkpoint: Checkpoint }
  | {
      type: "run_start";
      lineage?: Lineage;
      at: string;
      name: string;
      args: unknown;
      phases: string[];
    }
  | { type: "phase_start"; at: string; title: string }
  | {
      type: "agent";
      at: string;
      /** The phase it was spawned in; `workflow` outside any. */
      phase: string;
      name: string;
      /** The session's id, which names its recording under the log root. */
      sessionId: string;
    }
  | { type: "gate"; at: string; name: string; ok: boolean; detail?: string }
  | { type: "log"; at: string; phase?: string; message: string }
  | {
      type: "phase_end";
      at: string;
      title: string;
      status: "completed";
      output: unknown;
    }
  | {
      type: "phase_end";
      at: string;
      title: string;
      status: "failed";
      error: string;
    }
  | { type: "phase_end"; at: string; title: string; status: "aborted" }
  | { type: "run_end"; at: string; status: "completed"; value: unknown }
  | {
      type: "run_end";
      at: string;
      status: "failed";
      error: string;
      phase?: string;
    }
  | { type: "run_end"; at: string; status: "aborted"; phase?: string };
