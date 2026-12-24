/**
 * Which Orca runs in this process: `runningVersion` reads it once per load
 * of the extension (`knownVersion` is that read, once it began),
 * `versionLabel` is its short form and `describeVersion` the line of a report.
 */
export {
  describeVersion,
  type RunningVersion,
  versionLabel,
} from "./read.ts";
export { knownVersion, runningVersion } from "./store.ts";
