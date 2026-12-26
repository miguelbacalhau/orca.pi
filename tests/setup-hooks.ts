/**
 * What every test file does around each of its tests. Apart from `setup.ts`,
 * which a process outside Vitest loads too and where no hook can be set. Not a
 * test file: vitest loads it through `setupFiles`.
 */
import * as fs from "node:fs";
import { afterAll, afterEach } from "vitest";
import { forgetQuit } from "./core/execution/forget-quit.ts";

// A test that ended a Pi as a quit leaves the next one a process that runs.
afterEach(forgetQuit);

// The agent directory `setup.ts` made up in this process, with what its
// sessions recorded: never one that the process was given.
const agentDir = (globalThis as Record<symbol, unknown>)[
  Symbol.for("orca.pi/test-agent-dir")
];
afterAll(() => {
  if (typeof agentDir === "string")
    fs.rmSync(agentDir, { recursive: true, force: true });
});
