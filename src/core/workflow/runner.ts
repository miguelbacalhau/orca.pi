import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Static, TSchema } from "typebox";
import {
  acquireOwnership,
  durableDirectory,
  ExecutionScope,
  type Ownership,
  scopedExec,
  withExecutionScope,
} from "../execution/api.ts";
import { type SpawnScope, withSpawnScope } from "../subagents/api.ts";
import { abortError } from "./batch.ts";
import { journalCheckpointStore, resumedLineage } from "./checkpoint-store.ts";
import { type Checkpoint, createStepRunner } from "./checkpoints.ts";
import { describeSchemaFailure, GateFailed } from "./contracts.ts";
import {
  appendJournal,
  createRunPaths,
  workflowsDir,
  writeMetadata,
} from "./store.ts";
import type {
  GateVerdict,
  JournalEvent,
  PhaseContext,
  PhaseImplementation,
  RunWorkflowOptions,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowEnvironment,
  WorkflowHandle,
  WorkflowMetadata,
  WorkflowResult,
} from "./types.ts";

/** The message of the error a phase call gets while another phase is open. */
export const PHASE_ALREADY_OPEN =
  "phases run one at a time; await the current phase first";

/** Any handle the spawn scope collects: enough to kill it. */
interface Killable {
  kill(): void;
}

/**
 * Starts `definition` on `args` and returns a handle to the run.
 *
 * Synchronous: it allocates the id and files under `<env.cwd>/.pi/workflows/`,
 * validates `args`, starts `run` on the microtask queue, and returns. The
 * handle's `wait()` never rejects: a thrown error inside `run` (a validation
 * failure and `GateFailed` included) settles `failed` with the message and the
 * phase that was open, and `kill()` settles `aborted`. The first terminal
 * transition wins.
 *
 * Phases run one at a time and must be declared in `definition.phases`. Each
 * phase body runs inside a spawn scope, and so does the body outside any
 * phase (as phase `workflow`), so every `spawnAgent` made inside the run is
 * journaled as an `agent` line naming its session id and killed by `kill()`.
 *
 * Never touches a UI: the journal and the sidecar are the only output, and
 * the caller owns whatever surface shows the run to the user. `env.host` is
 * handed to the body as `wf.host` untouched, so a workflow that needs a
 * session (to ask the user something) gets it from its starter, not from
 * the runner. `wf.exec` and `p.exec` run owned processes, which is why the
 * runner takes no exec of its own.
 */
export function runWorkflow<
  Args extends TSchema,
  Result extends TSchema,
  Host = undefined,
>(
  env: WorkflowEnvironment<Host>,
  definition: WorkflowDefinition<Args, Result, Host>,
  args: Static<Args>,
  opts: RunWorkflowOptions = {},
): WorkflowHandle<Static<Result>> {
  const cwd = opts.cwd ?? env.cwd;
  const { id, journalFile, metadataFile } = createRunPaths(
    opts.storageRoot ?? workflowsDir(env.cwd),
    definition.name,
  );
  opts.onAllocated?.({ id, journalFile, metadataFile });
  const lineage = opts.previousJournal
    ? resumedLineage(opts.previousJournal)
    : (() => {
        const lineageId = randomUUID();
        const directory = path.join(
          path.dirname(journalFile),
          "lineages",
          lineageId,
        );
        durableDirectory(directory);
        return { id: lineageId, directory: fs.realpathSync(directory) };
      })();
  opts.onLineage?.(lineage);
  let ownership: Ownership | undefined;
  let startupError: unknown;
  try {
    ownership = acquireOwnership(path.join(lineage.directory, "owner"));
  } catch (error) {
    startupError = error;
  }
  const execution = new ExecutionScope(opts.signal);
  const { signal } = execution;
  const phases = definition.phases.map((contract) => contract.title);

  const meta: WorkflowMetadata = {
    id,
    name: definition.name,
    description: definition.description,
    cwd,
    status: "running",
    startedAt: new Date().toISOString(),
    phases,
  };

  let settled = false;
  let openPhase: string | undefined;
  /** The error the most recent phase failed with, to attribute it when it reaches the top. */
  let lastPhaseFailure: { error: unknown; phase: string } | undefined;
  const handles: Killable[] = [];

  let resolveWait: ((result: WorkflowResult<unknown>) => void) | undefined;
  const waitPromise = new Promise<WorkflowResult<unknown>>((resolve) => {
    resolveWait = resolve;
  });

  const now = (): string => new Date().toISOString();

  /** Journals an event, unless the run has already ended. */
  function record(event: JournalEvent): void {
    if (settled) return;
    appendJournal(journalFile, event);
  }

  /** Ends the run: the first call wins, every later one is ignored. */
  function settle(result: WorkflowResult<unknown>): void {
    if (settled) return;
    if (result.status === "aborted" && openPhase !== undefined) {
      record({
        type: "phase_end",
        at: now(),
        title: openPhase,
        status: "aborted",
      });
    }
    record({ type: "run_end", at: now(), ...result });
    settled = true;
    execution.close();
    if (result.status !== "completed") execution.cancel();
    // The running-state `phase` is dropped: afterwards the sidecar names a
    // phase only when the run ended inside one, matching the result.
    const { phase: _running, ...rest } = meta;
    const endPhase = result.status === "completed" ? undefined : result.phase;
    writeMetadata(metadataFile, {
      ...rest,
      status: result.status,
      endedAt: now(),
      ...(endPhase !== undefined ? { phase: endPhase } : {}),
    });
    resolveWait?.(result);
  }

  function kill(): void {
    if (settled) return;
    execution.cancel();
    for (const handle of handles) handle.kill();
    settle({
      status: "aborted",
      ...(openPhase !== undefined ? { phase: openPhase } : {}),
    });
  }

  async function phase<In extends TSchema, Out extends TSchema>(
    impl: PhaseImplementation<In, Out>,
    input: Static<In>,
  ): Promise<Static<Out>> {
    execution.assertOpen();
    const { contract } = impl;
    const { title } = contract;
    if (openPhase !== undefined) {
      throw new Error(PHASE_ALREADY_OPEN);
    }
    if (!definition.phases.includes(contract)) {
      throw new Error(
        `phase "${title}" is not declared in workflow "${definition.name}"`,
      );
    }
    if (signal.aborted) {
      throw abortError(`workflow ${id} was killed`);
    }
    const inputFailure = describeSchemaFailure(
      `input of phase "${title}"`,
      contract.input,
      input,
    );
    if (inputFailure !== undefined) {
      throw new Error(inputFailure);
    }

    const phaseExecution = execution.fork();
    openPhase = title;
    meta.phase = title;
    writeMetadata(metadataFile, meta);
    record({ type: "phase_start", at: now(), title });

    const p: PhaseContext = {
      scope: phaseExecution,
      step: (definition, input, run) => {
        phaseExecution.assertOpen();
        return withExecutionScope(phaseExecution, () =>
          withSpawnScope(scope, () => step(definition, input, run)),
        );
      },
      runId: id,
      phase: title,
      exec: { exec: scopedExec(phaseExecution) },
      cwd,
      signal,
      log: (message) =>
        record({ type: "log", at: now(), phase: title, message }),
    };
    const scope: SpawnScope = {
      runId: id,
      phase: title,
      onSpawn: (handle, agent) => {
        if (signal.aborted || settled) handle.kill();
        handles.push(handle);
        record({
          type: "agent",
          at: now(),
          phase: title,
          name: agent.name,
          sessionId: handle.id,
        });
      },
    };

    try {
      const output = await withExecutionScope(phaseExecution, () =>
        withSpawnScope(scope, () => impl.run(p, input)),
      );
      const outputFailure = describeSchemaFailure(
        `output of phase "${title}"`,
        contract.output,
        output,
      );
      if (outputFailure !== undefined) {
        throw new Error(outputFailure);
      }
      record({
        type: "phase_end",
        at: now(),
        title,
        status: "completed",
        output,
      });
      return output;
    } catch (error) {
      lastPhaseFailure = { error, phase: title };
      record({
        type: "phase_end",
        at: now(),
        title,
        status: "failed",
        error: errorMessage(error),
      });
      throw error;
    } finally {
      phaseExecution.close();
      await phaseExecution.drain();
      openPhase = undefined;
    }
  }

  async function gate(
    name: string,
    check: () => Promise<GateVerdict>,
  ): Promise<void> {
    execution.assertOpen();
    const verdict = await execution.run(execution.operationId("gate"), check);
    execution.assertOpen();
    record({
      type: "gate",
      at: now(),
      name,
      ok: verdict.ok,
      ...(verdict.ok ? {} : { detail: verdict.detail }),
    });
    if (!verdict.ok) {
      throw new GateFailed(name, verdict.detail);
    }
  }

  const stepStore = journalCheckpointStore(
    path.join(lineage.directory, "checkpoints.jsonl"),
    (checkpoint) => record({ type: "checkpoint", at: now(), checkpoint }),
  );
  // Read persisted checkpoints only while owning the lineage.
  let step: ReturnType<typeof createStepRunner> = async () => {
    throw startupError;
  };
  let inherited: readonly unknown[] = [];
  if (ownership) {
    try {
      inherited = stepStore.read();
      step = createStepRunner(execution, {
        read: () => inherited,
        write: stepStore.write,
      });
    } catch (error) {
      startupError = error;
    }
  }
  const wf: WorkflowContext<Host> = {
    scope: execution,
    step,
    runId: id,
    exec: { exec: scopedExec(execution) },
    host: env.host as Host,
    cwd,
    signal,
    phase: (impl, input) =>
      execution.run(execution.operationId("phase"), () => phase(impl, input)),
    gate,
    log: (message) => record({ type: "log", at: now(), message }),
  };

  writeMetadata(metadataFile, meta);
  record({
    type: "run_start",
    at: now(),
    name: definition.name,
    args,
    phases,
    lineage,
  });
  if (!startupError) {
    for (const checkpoint of inherited)
      record({
        type: "checkpoint",
        at: now(),
        checkpoint: checkpoint as Checkpoint,
      });
  }

  const argsFailure = describeSchemaFailure(
    `args of workflow "${definition.name}"`,
    definition.args,
    args,
  );
  let body: Promise<unknown> = Promise.resolve();
  if (argsFailure !== undefined || startupError !== undefined) {
    settle({
      status: "failed",
      error: argsFailure ?? errorMessage(startupError),
    });
  } else {
    // Off the microtask queue, so the caller holds the handle before the
    // body's first synchronous step runs.
    body = Promise.resolve()
      .then(() => {
        execution.assertOpen();
        return withExecutionScope(execution, () =>
          withSpawnScope(
            {
              runId: id,
              phase: "workflow",
              onSpawn: (handle, agent) => {
                handles.push(handle);
                if (signal.aborted || settled) handle.kill();
                record({
                  type: "agent",
                  at: now(),
                  phase: "workflow",
                  name: agent.name,
                  sessionId: handle.id,
                });
              },
            },
            () => definition.run(wf, args),
          ),
        );
      })
      .then(async (value) => {
        const resultFailure = describeSchemaFailure(
          `result of workflow "${definition.name}"`,
          definition.result,
          value,
        );
        if (resultFailure !== undefined) throw new Error(resultFailure);
        execution.close();
        await execution.drain();
        signal.throwIfAborted();
        settle({ status: "completed", value });
      })
      .catch((error: unknown) => {
        const phaseOfError =
          lastPhaseFailure !== undefined && lastPhaseFailure.error === error
            ? lastPhaseFailure.phase
            : openPhase;
        settle({
          status: "failed",
          error: errorMessage(error),
          ...(phaseOfError !== undefined ? { phase: phaseOfError } : {}),
        });
      });
  }

  // The runtime result carries `unknown`; the static one carries the schema's
  // type, which the runner just validated. This is the module's one cast.
  const wait = (): Promise<WorkflowResult<Static<Result>>> =>
    waitPromise as Promise<WorkflowResult<Static<Result>>>;

  const drainPromise = body.finally(async () => {
    execution.close();
    await execution.drain();
    ownership?.release();
    opts.signal?.removeEventListener("abort", kill);
  });
  // drain errors remain observable without creating an unhandled rejection.
  void drainPromise.catch(() => {});
  const drain = async () => {
    await drainPromise;
  };
  opts.signal?.addEventListener("abort", kill, { once: true });
  if (opts.signal?.aborted) kill();
  return { id, journalFile, metadataFile, wait, kill, drain };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
