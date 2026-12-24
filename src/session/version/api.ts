/**
 * Which Orca runs in this process: `runningVersion` reads it once per load
 * of the extension, `versionLabel` is its short form and `describeVersion`
 * the line of a report.
 */
export {
  describeVersion,
  type RunningVersion,
  versionLabel,
} from "./read.ts";
export { runningVersion } from "./store.ts";
