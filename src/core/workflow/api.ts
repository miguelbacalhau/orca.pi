/**
 * Typed workflows: strictly typed, programmatic orchestration in TypeScript.
 *
 * A workflow is a module that sequences phases. A phase is a contract (a
 * title, an input schema, an output schema) declared once with
 * `declarePhase` and implemented in any file with `implementPhase`; the
 * workflow file passes implementations to `wf.phase` in whatever order and
 * under whatever conditionals plain TypeScript allows. Phase code calls the
 * core APIs directly (`spawnAgent`, `commit`, `merge`, `addWorktree`), handing
 * them `wf.exec` or `p.exec`: those register owned subprocesses and carry
 * cancellation; arbitrary callback code remains cooperative. Spawns inherit
 * the workflow or step scope, so cancellation terminates them and drain waits
 * for their exit. Checkpointed steps add durable intent and explicit recovery.
 *
 * Nothing is registered or discovered: a workflow runs because the user's own
 * extension code registered a command (or a tool) that imports it and calls
 * `runWorkflow({ cwd, host }, …)`. `host` is opaque to the runner and reaches
 * the body as `wf.host`: a workflow that asks the user things gets its
 * session from there. Each run leaves `<id>.jsonl` (the journal) and
 * `<id>.json` (the sidecar) under `<cwd>/.pi/workflows/`, or
 * `opts.storageRoot`.
 * `onAllocated` and `onLineage` let an owner link both identities durably before
 * execution effects. Working directory and journal storage are independent.
 *
 * The runner is silent: it never touches a UI, so by default a run prints
 * nothing to the chat, the status line, or anywhere else. `wf.log` and
 * `p.log` write to the journal only. Every workflow implements its own
 * logging surface, in the command or tool that starts it: tail the journal
 * (`readJournal`) into a widget, a status entry, a custom component, or
 * nothing at all. `demo/workflow-demo` shows one such surface.
 *
 * `wf.step` and `p.step` are checkpointed operations with stable IDs that are
 * independent of titles and call order. Inputs, results, and metadata must be
 * lossless JSON conforming to their schemas, and a changed input or version
 * for an existing ID is an error. `step.intent(...)` records durable intent
 * before an effect. `recovery: { kind: "reuse" }` reuses a completed result
 * but never retries an interrupted attempt; `recovery: { kind: "reconcile" }`
 * receives the validated input and persisted attempt and returns `completed`,
 * `restart` (bounded by `maxAttempts`, default one), or `manual`. Without a
 * recovery contract an existing attempt requires manual recovery.
 *
 * Pass `previousJournal` to `runWorkflow` to resume. The first journal names a
 * lineage directory that every successor shares; ownership of that lineage is
 * acquired before the checkpoint journal is loaded, so an older journal still
 * sees the latest evidence. `journalCheckpointStore` fsyncs records and their
 * directory, ignores a torn final line (the next write keeps it in a
 * `.torn-<utc>` copy and cuts it off), and validates every record. Custom
 * `CheckpointStore`s must be crash-durable and accessed under the same
 * ownership. `kill()` and `wait()` report cancellation at once;
 * await `drain()` before treating owned work as stopped. Exec methods use the
 * owned POSIX process runner from `core/execution`; never detach effects from
 * callbacks or spawn unmanaged children.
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
  WorkflowEnvironment,
  WorkflowHandle,
  WorkflowMetadata,
  WorkflowResult,
  WorkflowStatus,
} from "./types.ts";
