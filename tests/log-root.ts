/**
 * Where the sessions of a test record: the log root of a repository as
 * `resolveLogRoot` names it for the agent directory of the test. Not a test
 * file.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** `dir` with its links resolved, as far as it exists. */
function canonical(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.join(canonical(path.dirname(dir)), path.basename(dir));
  }
}

/**
 * The log root of the repository with the common directory `commonDir`,
 * once a session resolved it: under `agentDir`, by the name the repository
 * remembers.
 */
export function logRootOf(
  commonDir: string,
  agentDir: string = process.env.PI_CODING_AGENT_DIR ?? "",
): string {
  const name = fs
    .readFileSync(path.join(commonDir, "orca", "log-root"), "utf8")
    .trim();
  return canonical(path.join(agentDir, "sessions", "orca", name));
}
