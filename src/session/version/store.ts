import { fileURLToPath } from "node:url";
import type { Exec } from "../../core/execution/api.ts";
import { type RunningVersion, readVersion } from "./read.ts";

/** The package this very module was loaded from. */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

let running: Promise<RunningVersion> | undefined;
/** What that read gave, once it has. */
let loaded: RunningVersion | undefined;

/**
 * Which Orca this process runs, read once per load of the extension. A
 * `/reload` imports this module anew with the rest of the code, and reads
 * again; until then an update of the checkout changes nothing here, as it
 * changes nothing of the code that runs.
 */
export function runningVersion(exec: Exec): Promise<RunningVersion> {
  running ??= readVersion(exec, ROOT).then((version) => {
    loaded = version;
    return version;
  });
  return running;
}

/**
 * The same, for who has no `Exec` at hand: undefined until somebody asked
 * `runningVersion`, as the session's start does first of all.
 */
export function knownVersion(): Promise<RunningVersion> | undefined {
  return running;
}

/**
 * The same for a frame, which waits for nothing: undefined until that read
 * has answered.
 */
export function loadedVersion(): RunningVersion | undefined {
  return loaded;
}
