/** Feature records and controller are consumed through this boundary only. */

export type {
  Brief,
  BriefContent,
  Item,
  RunOptions,
  Spec,
} from "./contracts.ts";
export { validateSpec } from "./contracts.ts";
export type { Report } from "./controller.ts";
export { FeatureController, progress, renderReport } from "./controller.ts";
export type { Manifest, Repository } from "./store.ts";
export {
  briefs,
  loadManifest,
  manifests,
  repository,
  requestCancellation,
  view,
} from "./store.ts";
