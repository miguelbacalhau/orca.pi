import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireOwnership,
  ExecutionScope,
  gatedCommand,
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
  it("refuses an existing owner irrespective of recorded PID or terminal status", () => {
    const dir = path.join(temp(), "lock");
    const owner = acquireOwnership(dir);
    owner.record({ pid: 999999999, status: "completed" });
    expect(() => acquireOwnership(dir)).toThrow("manual recovery");
    owner.release();
    acquireOwnership(dir).release();
  });
  it("excludes a second process", async () => {
    const directory = path.join(temp(), "lock");
    const owner = acquireOwnership(directory);
    // Test the actual atomic primitive from an independent process, not two promises.
    const child = spawn(process.execPath, [
      "-e",
      `try { require('fs').mkdirSync(${JSON.stringify(directory)}); process.exit(1) } catch(e) { process.exit(e.code === 'EEXIST' ? 0 : 2) }`,
    ]);
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(0);
    owner.release();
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
  it("records and drains owned subprocesses and propagates cancellation", async () => {
    const dir = temp();
    const owner = acquireOwnership(path.join(dir, "lock"));
    const scope = new ExecutionScope(owner);
    const exec = scopedExec(scope);
    expect((await exec("/bin/echo", ["hello"])).stdout).toBe("hello\n");
    const pending = exec("/bin/sleep", ["30"]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    scope.cancel();
    expect((await pending).killed).toBe(true);
    scope.close();
    await scope.drain();
    expect(
      fs.readFileSync(path.join(owner.directory, "owner.jsonl"), "utf8"),
    ).toContain('"type":"child"');
    owner.release();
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
      scope.registerChild(
        { id: "late", pid: 123 },
        { kill, drain: async () => {} },
      ),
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
  it("failed registration prevents child effects", async () => {
    const dir = temp();
    const file = path.join(dir, "effect");
    const scope = new ExecutionScope({
      directory: dir,
      token: "test",
      record() {
        throw new Error("disk full");
      },
      release() {},
    });
    await expect(
      scopedExec(scope)("/bin/sh", ["-c", 'echo effect > "$1"', "sh", file]),
    ).rejects.toThrow("disk full");
    scope.close();
    await scope.drain();
    expect(fs.existsSync(file)).toBe(false);
  });
});

it("a surviving child blocks takeover after its owner process crashes", async () => {
  const dir = temp();
  const lock = path.join(dir, "owner");
  const marker = path.join(dir, "started");
  const module = path.resolve("src/core/execution/api.ts");
  const script = `import { acquireOwnership, ExecutionScope, scopedExec } from ${JSON.stringify(module)};
    const owner = acquireOwnership(${JSON.stringify(lock)});
    const scope = new ExecutionScope(owner);
    await scopedExec(scope)('/bin/sh', ['-c', 'echo started > "$1"; exec sleep 30', 'sh', ${JSON.stringify(marker)}]);`;
  const ownerProcess = spawn("bun", ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve) =>
    ownerProcess.on("close", () => resolve()),
  );
  let childPid: number | undefined;
  try {
    await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true));
    const records = fs
      .readFileSync(path.join(lock, "owner.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    childPid = records.find((record) => record.type === "child").pid;
    ownerProcess.kill("SIGKILL");
    await closed;
    expect(childPid).toBeTypeOf("number");
    expect(() => process.kill(childPid as number, 0)).not.toThrow();
    expect(() => acquireOwnership(lock)).toThrow("manual recovery");
  } finally {
    ownerProcess.kill("SIGKILL");
    await closed;
    if (childPid) process.kill(-childPid, "SIGKILL");
  }
});
