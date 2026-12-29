/** Orca records and executors are consumed through this boundary only. */
export { type Fix, fixOf } from "./doctor-fix.ts";
export { aheadSays } from "./documents.ts";
export {
  followHealth,
  healthBoard,
  refreshHealth,
} from "./health.ts";
export type { Board } from "./health-board.ts";
export {
  type HealthItem,
  type HealthListing,
  type HealthState,
  settled,
  UNCONFIRMED,
  WHOSE,
} from "./health-view.ts";
export { OBJECTIVE, ORCA } from "./notice.ts";
export type { ObjectiveState } from "./objective.ts";
export { visitedAgents } from "./objective-agents.ts";
export { replyExcerpt } from "./objective-host.ts";
export {
  type ExecutorView,
  followObjectives,
  type ObjectiveListing,
  type ObjectiveRow,
  type ObjectiveView,
  objectiveListing,
  objectiveView,
  overlapLines,
  type PhaseRow,
  phaseDetails,
  recordingRuns,
  type Shown,
} from "./objective-view.ts";
export { objectiveRenderers } from "./renderers.ts";
export { loadedObjective } from "./selection.ts";
export { recordedAgents } from "./sessions.ts";
export {
  phaseName,
  type Standing,
  standingOf,
  standingText,
} from "./status.ts";
export type { Repository } from "./store.ts";
export { NotBareLayout, repository } from "./store.ts";
