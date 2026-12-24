/**
 * Runs once per `vitest` run, before any worker starts: what every test file
 * would otherwise find out for itself, handed down through the environment.
 * Not a test file: vitest loads it through `globalSetup`.
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";

export default function setup(): void {
  // Every project of the run comes here, in one process: the first one asks.
  if (process.platform !== "darwin" || "ORCA_TEST_GIT_DIR" in process.env)
    return;
  // The real git behind macOS's shim, which `setup.ts` puts first on PATH.
  try {
    const git = execFileSync("xcrun", ["-f", "git"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    process.env.ORCA_TEST_GIT_DIR = git ? path.dirname(git) : "";
  } catch {
    process.env.ORCA_TEST_GIT_DIR = "";
  }
}
