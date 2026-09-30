import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireOwnership,
  ExecutionScope,
  gatedCommand,
  OwnershipUnavailable,
  scopedExec,
} from "../../../src/core/execution/api.ts";

const directories: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-execution-"));
  directories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("execution ownership", () => {
  it("refuses a held lock until its owner releases it", () => {
    const dir = path.join(temp(), "lock");
    const owner = acquireOwnership(dir);
    expect(() => acquireOwnership(dir)).toThrow(OwnershipUnavailable);
    owner.release();
    acquireOwnership(dir).release();
  });
  it("does not open the child gate before registration or after parent pipe loss", async () => {
    const file = path.join(temp(), "effect");
    const child = spawn(
      "/bin/sh",
      gatedCommand("/bin/sh", ["-c", 'echo effect > "$1"', "sh", file]),
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    child.stdin.end();
    await new Promise((resolve) => child.on("close", resolve));
    expect(fs.existsSync(file)).toBe(false);
  });
  it("drains owned subprocesses and propagates cancellation", async () => {
    const marker = path.join(temp(), "started");
    const scope = new ExecutionScope();
    const exec = scopedExec(scope);
    expect((await exec("/bin/echo", ["hello"])).stdout).toBe("hello\n");
    const pending = exec("/bin/sh", [
      "-c",
      ': > "$1"; exec sleep 30',
      "sh",
      marker,
    ]);
    // Cancel only once the sleeper runs, never on a timer.
    await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true));
    scope.cancel();
    expect((await pending).killed).toBe(true);
    scope.close();
    await scope.drain();
  });
  it("kills late children and drains independently of cancellation request", async () => {
    const scope = new ExecutionScope();
    let finish = () => {};
    const pending = scope.run(
      "a",
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await Promise.resolve();
    scope.cancel();
    scope.close();
    const kill = vi.fn();
    expect(() =>
      scope.registerChild({ kill, drain: async () => {} }),
    ).toThrow();
    expect(kill).toHaveBeenCalledOnce();
    await expect(scope.run("b", async () => {})).rejects.toThrow();
    let drained = false;
    const drain = scope.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    finish();
    await pending;
    await drain;
  });
});

it("an owned child dies within 6 s of its owner process's SIGKILL", async () => {
  const dir = temp();
  const lock = path.join(dir, "owner");
  const marker = path.join(dir, "started");
  const module = path.resolve("src/core/execution/api.ts");
  const script = `import { acquireOwnership, ExecutionScope, scopedExec } from ${JSON.stringify(module)};
    const owner = acquireOwnership(${JSON.stringify(lock)});
    const scope = new ExecutionScope();
    await scopedExec(scope)('/bin/sh', ['-c', 'trap "" TERM; echo $$ > "$1"; exec sleep 30', 'sh', ${JSON.stringify(marker)}]);`;
  const ownerProcess = spawn("bun", ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve) =>
    ownerProcess.on("close", () => resolve()),
  );
  let childPid: number | undefined;
  try {
    // Starting bun and importing the module can take seconds on a loaded machine.
    await vi.waitFor(
      () => expect(fs.readFileSync(marker, "utf8")).toMatch(/^\d+\n$/),
      { timeout: 15_000, interval: 50 },
    );
    childPid = Number(fs.readFileSync(marker, "utf8"));
    ownerProcess.kill("SIGKILL");
    await closed;
    const pid = childPid;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), {
      timeout: 6000,
      interval: 50,
    });
    // Its lock still beats from the crash; once that beat is old, the next
    // acquirer takes the lock over without asking.
    expect(() => acquireOwnership(lock)).toThrow(OwnershipUnavailable);
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(path.join(lock, "owner.json"), old, old);
    const next = acquireOwnership(lock);
    expect(next.reclaimed?.pid).toBe(ownerProcess.pid);
    next.release();
  } finally {
    ownerProcess.kill("SIGKILL");
    await closed;
    try {
      if (childPid) process.kill(childPid, "SIGKILL");
    } catch {}
  }
}, 30_000);
