/** Orca records and controller are consumed through this boundary only. */
import { readonly } from "../../core/state/api.ts";
import { progress as runProgress } from "./controller.ts";

export type {
  Brief,
  BriefContent,
  Item,
  RunOptions,
  Spec,
} from "./contracts.ts";
export { validateSpec } from "./contracts.ts";
export type { Report } from "./controller.ts";
export {
  formatUsage,
  OrcaController,
  renderReport,
  renderRunReport,
} from "./controller.ts";

/** Every run's projection as the workflow last published it; only the workflow writes it. */
export const progress = readonly(runProgress);
export { ORCA } from "./notice.ts";
export type { ObjectiveState } from "./objective.ts";
export {
  type ExecutorView,
  type ObjectiveListing,
  type ObjectiveRun,
  type ObjectiveView,
  objectiveListing,
  objectiveSignal,
  objectiveView,
  type PhaseRow,
} from "./objective-view.ts";
export { activeRun, loadedObjective, runChoices } from "./selection.ts";
export {
  phaseName,
  type RunStatus,
  type RunStatusKind,
  runStatus,
  statusRow,
  statusText,
} from "./status.ts";
export type {
  BrokenRecord,
  Manifest,
  Repository,
  RunEntry,
  RunRecord,
  RunView,
} from "./store.ts";
export {
  archived,
  archiveRun,
  briefs,
  dismissBroken,
  loadManifest,
  repository,
  requestCancellation,
  runEntries,
  view,
} from "./store.ts";
export { runWorktree } from "./worktree.ts";
