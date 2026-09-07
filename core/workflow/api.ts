/**
 * Typed workflows: strictly typed, programmatic orchestration in TypeScript.
 *
 * A workflow is a module that sequences phases. A phase is a contract (a
 * title, an input schema, an output schema) declared once with
 * `declarePhase` and implemented in any file with `implementPhase`; the
 * workflow file passes implementations to `wf.phase` in whatever order and
 * under whatever conditionals plain TypeScript allows. Phase code calls the
 * core APIs directly (`spawnAgent`, `pi.exec`, `commit`, `mergeWorktree`,
 * `addWorktree`): there is no wrapper layer and no sandbox. A spawn made
 * inside a phase is attributed to the run through the subagents module's
 * spawn scope, so the journal records it and `kill()` takes it down.
 *
 * Nothing is registered or discovered: a workflow runs because the user's own
 * extension code registered a command (or a tool) that imports it and calls
 * `runWorkflow`. Each run leaves `<id>.jsonl` (the journal) and `<id>.json`
 * (the sidecar) under `<ctx.cwd>/.pi/workflows/`.
 *
 * The runner is silent: it never touches `ctx.ui`, so by default a run prints
 * nothing to the chat, the status line, or anywhere else. `wf.log` and
 * `p.log` write to the journal only. Every workflow implements its own
 * logging surface, in the command or tool that starts it: tail the journal
 * (`readJournal`) into a widget, a status entry, a custom component, or
 * nothing at all. `demo/workflow-demo` shows one such surface.
 */

export type { BatchOptions } from "./batch.ts";
export { batch, DEFAULT_BATCH_CONCURRENCY } from "./batch.ts";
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
