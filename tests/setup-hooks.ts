/**
 * What every test file does around each of its tests. Apart from `setup.ts`,
 * which a process outside Vitest loads too and where no hook can be set. Not a
 * test file: vitest loads it through `setupFiles`.
 */
import { afterEach } from "vitest";
import { forgetQuit } from "./core/execution/forget-quit.ts";

// A test that ended a Pi as a quit leaves the next one a process that runs.
afterEach(forgetQuit);
