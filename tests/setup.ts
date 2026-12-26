/**
 * Skip disk flushes under test. The code's durability comes from fsync, which
 * on macOS flushes the drive cache (~20ms a call); tests never survive a power
 * cut, so they only pay for it. Not a test file: vitest loads it through
 * `setupFiles` before each test file.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { vi } from "vitest";

// The ESM namespace is read-only; patch the CommonJS object and re-sync it.
const fs = createRequire(import.meta.url)(
  "node:fs",
) as typeof import("node:fs");

fs.fsyncSync = () => {};
fs.fdatasyncSync = () => {};
syncBuiltinESMExports();

// Never the user's own Pi: no test reads their settings, nor could a session
// one starts by mistake log in with their accounts. Each test file has its
// own, since the recordings of its sessions go there. `setup-hooks.ts`
// removes the one that was made up here, which it finds on `globalThis`; a
// process that a test started keeps the one it was given, and removes none.
// A test that needs something in an agent directory stubs its own.
const agents = path.join(fs.realpathSync(tmpdir()), "orca-pi-no-agent");
if (!process.env.PI_CODING_AGENT_DIR?.startsWith(agents + path.sep)) {
  const own = path.join(agents, randomUUID());
  process.env.PI_CODING_AGENT_DIR = own;
  (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/test-agent-dir")
  ] = own;
}

// No build under test keeps the machine awake: `awake.test.ts` has a fake.
process.env.ORCA_AWAKE = "0";

// A wait that names no deadline has this one. Vitest's own second is too short
// on a busy machine, where a step takes several times as long, and a wait that
// passes never waits it out. One that names a deadline asserts it, and keeps
// it. Below the limit of a test in `vitest.config.ts`, so that a wait that
// fails says what it waited for.
const WAIT_MS = 60_000;
for (const name of ["waitFor", "waitUntil"] as const) {
  const original = vi[name] as (
    callback: unknown,
    options?: unknown,
  ) => Promise<unknown>;
  const patient = (callback: unknown, options?: unknown) =>
    original(
      callback,
      typeof options === "number"
        ? options
        : { timeout: WAIT_MS, ...(options as object) },
    );
  (vi as unknown as Record<string, unknown>)[name] = patient;
}

// Git's own switch for its test suite; it outranks `-c core.fsync=all`.
process.env.GIT_TEST_FSYNC = "0";

// After a commit git detaches its maintenance, which holds a lock in the
// repository for a moment more: on a busy machine a test's cleanup then finds
// the directory changing under it. No repository of a test needs it.
const configured = Number(process.env.GIT_CONFIG_COUNT ?? 0);
for (const [at, [key, value]] of [
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
].entries()) {
  process.env[`GIT_CONFIG_KEY_${configured + at}`] = key;
  process.env[`GIT_CONFIG_VALUE_${configured + at}`] = value;
}
process.env.GIT_CONFIG_COUNT = String(configured + 2);

// macOS's /usr/bin/git is an xcrun shim that doubles every git spawn's cost;
// put the real binary first. Elsewhere, and without Xcode tools, keep PATH.
// `global-setup.ts` asked once for the whole run; a worker asks only without it.
if (process.platform === "darwin") {
  const dir = process.env.ORCA_TEST_GIT_DIR ?? realGitDir();
  if (dir) process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
}

/** The directory of the git that `xcrun` resolves to, or "" without one. */
function realGitDir(): string {
  try {
    const git = execFileSync("xcrun", ["-f", "git"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return git ? path.dirname(git) : "";
  } catch {
    return "";
  }
}
