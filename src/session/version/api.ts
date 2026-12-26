/**
 * Which Orca runs in this process: `runningVersion` reads it once per load
 * of the extension (`knownVersion` is that read, once it began, and
 * `loadedVersion` its answer, once it came), `versionLabel` is its short
 * form, `versionSays` what a sentence calls it, `describeVersion` the line of
 * a report and `versionLine` the last row of a mode's `?` screen; `hasCommit`
 * compares it with another.
 */
export {
  describeVersion,
  hasCommit,
  type RunningVersion,
  versionLabel,
  versionLine,
  versionSays,
} from "./read.ts";
export { knownVersion, loadedVersion, runningVersion } from "./store.ts";
