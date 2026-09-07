import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { type SpawnScope, withSpawnScope } from "../subagents/api.ts";
import { abortError } from "./batch.ts";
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
 * Synchronous: it allocates the id and files under `<ctx.cwd>/.pi/workflows/`,
 * validates `args`, starts `run` on the microtask queue, and returns. The
 * handle's `wait()` never rejects: a thrown error inside `run` (a validation
 * failure and `GateFailed` included) settles `failed` with the message and the
 * phase that was open, and `kill()` settles `aborted`. The first terminal
 * transition wins.
 *
 * Phases run one at a time and must be declared in `definition.phases`. Each
 * phase body runs inside a spawn scope, so every `spawnAgent` made inside it
 * is journaled as an `agent` line and killed by `kill()`.
 *
 * Never touches `ctx.ui`: the journal and the sidecar are the only output.
 * The caller owns whatever surface shows the run to the user.
 */
export function runWorkflow<Args extends TSchema, Result extends TSchema>(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  definition: WorkflowDefinition<Args, Result>,
  args: Static<Args>,
  opts: RunWorkflowOptions = {},
): WorkflowHandle<Static<Result>> {
  const cwd = opts.cwd ?? ctx.cwd;
  const { id, journalFile, metadataFile } = createRunPaths(
    workflowsDir(ctx.cwd),
    definition.name,
  );
  const controller = new AbortController();
  const { signal } = controller;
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
    controller.abort();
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

    openPhase = title;
    meta.phase = title;
    writeMetadata(metadataFile, meta);
    record({ type: "phase_start", at: now(), title });

    const p: PhaseContext = {
      runId: id,
      phase: title,
      pi,
      ctx,
      cwd,
      signal,
      log: (message) =>
        record({ type: "log", at: now(), phase: title, message }),
    };
    const scope: SpawnScope = {
      runId: id,
      phase: title,
      onSpawn: (handle, agent) => {
        handles.push(handle);
        record({
          type: "agent",
          at: now(),
          id: handle.id,
          phase: title,
          name: agent.name,
          outputFile: handle.outputFile,
        });
      },
    };

    try {
      const output = await withSpawnScope(scope, () => impl.run(p, input));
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
      openPhase = undefined;
    }
  }

  async function gate(
    name: string,
    check: () => Promise<GateVerdict>,
  ): Promise<void> {
    const verdict = await check();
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

  const wf: WorkflowContext = {
    runId: id,
    pi,
    ctx,
    cwd,
    signal,
    phase,
    gate,
    log: (message) => record({ type: "log", at: now(), message }),
  };

  writeMetadata(metadataFile, meta);
  record({ type: "run_start", at: now(), name: definition.name, args, phases });

  const argsFailure = describeSchemaFailure(
    `args of workflow "${definition.name}"`,
    definition.args,
    args,
  );
  if (argsFailure !== undefined) {
    settle({ status: "failed", error: argsFailure });
  } else {
    // Off the microtask queue, so the caller holds the handle before the
    // body's first synchronous step runs.
    void Promise.resolve()
      .then(() => definition.run(wf, args))
      .then(
        (value) => {
          const resultFailure = describeSchemaFailure(
            `result of workflow "${definition.name}"`,
            definition.result,
            value,
          );
          if (resultFailure !== undefined) {
            settle({ status: "failed", error: resultFailure });
            return;
          }
          settle({ status: "completed", value });
        },
        (error: unknown) => {
          const phaseOfError =
            lastPhaseFailure !== undefined && lastPhaseFailure.error === error
              ? lastPhaseFailure.phase
              : openPhase;
          settle({
            status: "failed",
            error: errorMessage(error),
            ...(phaseOfError !== undefined ? { phase: phaseOfError } : {}),
          });
        },
      );
  }

  // The runtime result carries `unknown`; the static one carries the schema's
  // type, which the runner just validated. This is the module's one cast.
  const wait = (): Promise<WorkflowResult<Static<Result>>> =>
    waitPromise as Promise<WorkflowResult<Static<Result>>>;

  return { id, journalFile, metadataFile, wait, kill };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
