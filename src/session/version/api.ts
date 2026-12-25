/**
 * Which Orca runs in this process: `runningVersion` reads it once per load
 * of the extension (`knownVersion` is that read, once it began),
 * `versionLabel` is its short form, `versionSays` what a sentence calls it and
 * `describeVersion` the line of a report; `hasCommit` compares it with another.
 */
export {
  describeVersion,
  hasCommit,
  type RunningVersion,
  versionLabel,
  versionSays,
} from "./read.ts";
export { knownVersion, runningVersion } from "./store.ts";
