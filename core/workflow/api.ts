/**
 * Typed workflows: strictly typed, programmatic orchestration in TypeScript.
 *
 * A workflow is a module that sequences phases. A phase is a contract (a
 * title, an input schema, an output schema) declared once with
 * `declarePhase` and implemented in any file with `implementPhase`; the
 * workflow file passes implementations to `wf.phase` in whatever order and
 * under whatever conditionals plain TypeScript allows. Phase code calls the
 * core APIs directly (`spawnAgent`, `pi.exec`, `commit`, `mergeWorktree`,
 * `addWorktree`). Context exec methods register owned subprocesses and carry
 * cancellation; arbitrary callback code remains cooperative. Spawns inherit
 * the workflow or step scope, so cancellation terminates them and drain waits
 * for their exit. Checkpointed steps add durable intent and explicit recovery.
 *
 * Nothing is registered or discovered: a workflow runs because the user's own
 * extension code registered a command (or a tool) that imports it and calls
 * `runWorkflow`. Each run leaves `<id>.jsonl` (the journal) and `<id>.json`
 * (the sidecar) under `<ctx.cwd>/.pi/workflows/`, or `opts.storageRoot`.
 * `onAllocated` and `onLineage` let an owner link both identities durably before
 * execution effects. Working directory and journal storage are independent.
 *
 * The runner is silent: it never touches `ctx.ui`, so by default a run prints
 * nothing to the chat, the status line, or anywhere else. `wf.log` and
 * `p.log` write to the journal only. Every workflow implements its own
 * logging surface, in the command or tool that starts it: tail the journal
 * (`readJournal`) into a widget, a status entry, a custom component, or
 * nothing at all. `demo/workflow-demo` shows one such surface.
 */

export { ExecutionScope, ManualRecovery } from "../execution/api.ts";
export type { BatchOptions } from "./batch.ts";
export { batch, DEFAULT_BATCH_CONCURRENCY } from "./batch.ts";
export { journalCheckpointStore } from "./checkpoint-store.ts";
export type {
  Checkpoint,
  CheckpointStore,
  RecoveryDecision,
  StepContext,
  StepDefinition,
  StepRunner,
} from "./checkpoints.ts";
export { createStepRunner } from "./checkpoints.ts";
export {
  declarePhase,
  defineWorkflow,
  GateFailed,
  implementPhase,
} from "./contracts.ts";
export { runWorkflow } from "./runner.ts";
export { listRuns, readJournal, workflowsDir } from "./store.ts";
export type {
  GateVerdict,
  JournalEvent,
  PhaseContext,
  PhaseContract,
  PhaseImplementation,
  RunWorkflowOptions,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowHandle,
  WorkflowMetadata,
  WorkflowResult,
  WorkflowStatus,
} from "./types.ts";
