import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireOwnership,
  beginQuit,
  ExecutionScope,
  onQuit,
  ownGroup,
  QUIT_EXIT_MS,
  QUIT_KILL_MS,
  QUIT_LIMIT_MS,
  QUIT_SESSION_MS,
  quitAtShutdown,
  quitOver,
  quitting,
  quitWait,
  scopedExec,
  servesClient,
  withLock,
} from "../../../src/core/execution/api.ts";

/**
 * A process that quits: real children, since ending them is what it is about.
 * Each ignores TERM and sleeps longer than a test may take, so that none ends
 * by itself or by a signal less than KILL.
 */
const STUBBORN = "trap '' TERM; sleep 600";

const directories: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-quit-"));
  directories.push(dir);
  return dir;
}
const started: ChildProcess[] = [];
const disowned: (() => void)[] = [];
/** Lists group `pid` as this process's own, until the test is over. */
function own(pid: number, lasting = false): () => void {
  const disown = ownGroup(pid, lasting);
  disowned.push(disown);
  return disown;
}
afterEach(() => {
  for (const disown of disowned.splice(0)) disown();
  for (const child of started.splice(0)) {
    // One that exited has an id that may be another's by now.
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

/** A child that leads a group of its own, as every owned one does. */
function leader(script = STUBBORN): ChildProcess & { pid: number } {
  const child = spawn("/bin/sh", ["-c", script], {
    detached: true,
    stdio: "ignore",
  });
  started.push(child);
  if (child.pid === undefined) throw new Error("no child");
  return child as ChildProcess & { pid: number };
}

/**
 * A command that starts a child in a group of its own, as Pi's shell tool does
 * for each command, writes that child's pid to `file`, and stays. Neither
 * heeds TERM.
 */
function spawner(file: string): string {
  const script = path.join(temp(), "spawner.cjs");
  fs.writeFileSync(
    script,
    `const child = require("node:child_process").spawn(
       "/bin/sh", ["-c", ${JSON.stringify(STUBBORN)}], { detached: true, stdio: "ignore" });
     require("node:fs").writeFileSync(process.argv[2], String(child.pid));
     process.on("SIGTERM", () => {});
     setInterval(() => {}, 1000);`,
  );
  // `exec`: the shell that is listed becomes the command, whatever shell it is.
  return `exec ${[process.execPath, script, file]
    .map((part) => JSON.stringify(part))
    .join(" ")}`;
}

/** A leader that ignores TERM, once it does: a signal before that would end it. */
async function stubborn(): Promise<ChildProcess & { pid: number }> {
  const file = path.join(temp(), "ready");
  const child = leader(
    `trap '' TERM; echo $$ > ${JSON.stringify(file)}; sleep 600`,
  );
  await pidIn(file);
  return child;
}

/** Whether group `pid` still exists; a group of zombies (EPERM) counts as gone. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH" && code !== "EPERM";
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const closed = (child: ChildProcess) =>
  new Promise<void>((resolve) => child.once("close", () => resolve()));
const wait = { interval: 10 };

/** A pid a child wrote to `file`, once it is there. */
const pidIn = (file: string) =>
  vi.waitFor(() => {
    const pid = Number(fs.readFileSync(file, "utf8"));
    if (!pid) throw new Error("no pid yet");
    return pid;
  }, wait);

describe("a process that quits", () => {
  it("kills a group it listed that ignores TERM, and leaves one it did not list", async () => {
    const mine = await stubborn();
    const stranger = leader();
    own(mine.pid);
    const end = closed(mine);
    const began = Date.now();
    beginQuit();
    expect(quitting()).toBe(true);
    await end;
    // The limit is what is asserted: far below the gate's five seconds.
    expect(Date.now() - began).toBeLessThan(QUIT_KILL_MS + 2000);
    expect(Date.now() - began).toBeGreaterThanOrEqual(QUIT_KILL_MS - 50);
    // Its last member may still be going.
    await vi.waitFor(() => expect(groupAlive(mine.pid)).toBe(false), wait);
    expect(groupAlive(stranger.pid)).toBe(true);
  });

  it("kills the groups that descendants of a listed one made for themselves", async () => {
    const file = path.join(temp(), "pid");
    const mine = leader(spawner(file));
    const grandchild = await pidIn(file);
    expect(groupAlive(grandchild)).toBe(true);
    own(mine.pid);
    beginQuit();
    await closed(mine);
    await vi.waitFor(() => expect(groupAlive(grandchild)).toBe(false), wait);
  });

  it("kills such a group too when its parent was ended as the quit began", async () => {
    const file = path.join(temp(), "pid");
    const mine = leader(spawner(file));
    const grandchild = await pidIn(file);
    const disown = own(mine.pid);
    // What a scope does that its owner cancels: the parent is killed at
    // once and listed no more, and nothing descends from it from then on.
    mine.once("exit", disown);
    onQuit(() => process.kill(-mine.pid, "SIGKILL"));
    beginQuit();
    await closed(mine);
    await vi.waitFor(() => expect(groupAlive(grandchild)).toBe(false), wait);
  });

  it("gives a session of ours longer than a child, and no longer", async () => {
    const child = await stubborn();
    const session = await stubborn();
    own(child.pid);
    own(session.pid, true);
    const ended: string[] = [];
    const ends = [
      closed(child).then(() => ended.push("child")),
      closed(session).then(() => ended.push("session")),
    ];
    const began = Date.now();
    beginQuit();
    await Promise.all(ends);
    // It ends its own children by the same rule, and records that.
    expect(ended).toEqual(["child", "session"]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(QUIT_SESSION_MS - 50);
    expect(Date.now() - began).toBeLessThan(QUIT_SESSION_MS + 2000);
  });

  it("signals nothing that closed before, whose id may be another's by then", async () => {
    const gone = leader("exit 0");
    const disown = own(gone.pid);
    await closed(gone);
    disown();
    const kill = vi.spyOn(process, "kill");
    vi.useFakeTimers();
    try {
      beginQuit();
      vi.advanceTimersByTime(QUIT_SESSION_MS);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      kill.mockRestore();
    }
  });

  it("tells whoever runs something first, once, and goes on when one of them throws", () => {
    const told: string[] = [];
    const mine = leader();
    own(mine.pid);
    onQuit(() => {
      told.push(
        `first, ${groupAlive(mine.pid) ? "before" : "after"} any signal`,
      );
      throw new Error("It broke");
    });
    const unlisten = onQuit(() => told.push("gone"));
    onQuit(() => told.push("second"));
    unlisten();
    expect(quitting()).toBe(false);
    beginQuit();
    beginQuit();
    expect(told).toEqual(["first, before any signal", "second"]);
  });

  it("cuts the turn off before it tells anybody, each time it is asked to", () => {
    const order: string[] = [];
    onQuit(() => order.push("told"));
    beginQuit({ abort: () => order.push("aborted") });
    beginQuit({ abort: () => order.push("aborted again") });
    expect(order).toEqual(["aborted", "told", "aborted again"]);
  });

  it("begins at a shutdown that is a quit, but not where a client ends the process", () => {
    quitAtShutdown("reload");
    expect(quitting()).toBe(false);
    quitAtShutdown("quit");
    expect(quitting()).toBe(true);
    quitOver();
    // An objective's session, which its hub ends when the user closes it.
    servesClient();
    quitAtShutdown("quit");
    expect(quitting()).toBe(false);
    // Whoever knows that the process quits still says so.
    beginQuit();
    expect(quitting()).toBe(true);
  });

  it("ends a gated command that nobody cancelled", async () => {
    const file = path.join(temp(), "pid");
    const scope = new ExecutionScope();
    const run = scopedExec(scope)("/bin/sh", [
      "-c",
      `echo $$ > ${JSON.stringify(file)}; ${STUBBORN}`,
    ]);
    const pid = await pidIn(file);
    beginQuit();
    // Nobody cancelled it: the quit's limit ends it, and what it put out
    // is no answer, as with one that was cancelled.
    const { killed } = await run;
    expect(killed).toBe(true);
    await vi.waitFor(() => expect(alive(pid)).toBe(false), wait);
    await scope.drain();
  });

  it("waits for an end in order only as long as a quit allows, and for all of it otherwise", async () => {
    let end: (value: string) => void = () => {};
    const work = new Promise<string>((resolve) => {
      end = resolve;
    });
    // Not quitting, it is the work itself.
    expect(quitWait(work)).toBe(work);
    vi.useFakeTimers();
    try {
      beginQuit();
      let waited: string | undefined = "waiting";
      void quitWait(work).then((value) => {
        waited = value;
      });
      await vi.advanceTimersByTimeAsync(QUIT_LIMIT_MS - 1);
      expect(waited).toBe("waiting");
      await vi.advanceTimersByTimeAsync(1);
      expect(waited).toBeUndefined();
      // Past the limit there is nothing to wait for.
      const late = quitWait(work);
      await vi.advanceTimersByTimeAsync(0);
      await expect(late).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    end("done");
    await expect(quitWait(work)).resolves.toBe("done");
    await expect(quitWait(Promise.reject(new Error("no")))).rejects.toThrow(
      "no",
    );
  });

  it("exits by itself after a quit by a key, whatever holds Pi back or starts in it", () => {
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => {}) as never);
    vi.useFakeTimers();
    try {
      beginQuit();
      vi.advanceTimersByTime(QUIT_EXIT_MS);
      // Pi's own shutdown, or a signal: an embedding program may go on,
      // and says so by the session it starts.
      expect(exit).not.toHaveBeenCalled();
      quitOver();
      expect(quitting()).toBe(false);
      beginQuit({ exit: true });
      // A session that Pi was still starting takes nothing back.
      quitOver();
      expect(quitting()).toBe(true);
      vi.advanceTimersByTime(QUIT_EXIT_MS - 1);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
      exit.mockRestore();
    }
  });

  it("does not wait long for a lock that another holds", () => {
    const lock = path.join(temp(), "lock");
    const held = acquireOwnership(lock);
    try {
      beginQuit();
      const began = Date.now();
      expect(() => withLock(lock, "busy", () => 1)).toThrow("busy");
      // Far below the five seconds it waits while the process goes on.
      expect(Date.now() - began).toBeLessThan(2000);
    } finally {
      held.release();
    }
  });

  it("kills what it listed as it exits, however that came, descendants' groups too", async () => {
    const dir = temp();
    const quit = fileURLToPath(
      new URL("../../../src/core/execution/quit.ts", import.meta.url),
    );
    // A process of its own: the exit of this one is not the test's to make.
    const script = `
      import { spawn } from "node:child_process";
      import * as fs from "node:fs";
      const { ownGroup } = await import(${JSON.stringify(quit)});
      const inner = ${JSON.stringify(spawner(path.join(dir, "grandchild")))};
      const child = spawn("/bin/sh", ["-c", inner], { detached: true, stdio: "ignore" });
      ownGroup(child.pid);
      const stranger = spawn("/bin/sh", ["-c", "sleep 600"], { detached: true, stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(path.join(dir, "stranger"))}, String(stranger.pid));
      fs.writeFileSync(${JSON.stringify(path.join(dir, "child"))}, String(child.pid));
      // Until the test has read what runs; then it ends as a crash handler does.
      process.stdin.once("data", () => process.exit(1));
    `;
    const owner = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    let stderr = "";
    owner.stderr.on("data", (data) => {
      stderr += data;
    });
    const over = closed(owner);
    try {
      const [child, grandchild, stranger] = await Promise.all(
        ["child", "grandchild", "stranger"].map((name) =>
          pidIn(path.join(dir, name)),
        ),
      ).catch((error) => {
        throw new Error(`${String(error)} ${stderr}`);
      });
      try {
        expect([child, grandchild].map(groupAlive)).toEqual([true, true]);
        owner.stdin.write("go\n");
        await over;
        // Killed before it was gone: only their deaths are still under way.
        await vi.waitFor(
          () =>
            expect([child, grandchild].map(groupAlive)).toEqual([false, false]),
          wait,
        );
        expect(groupAlive(stranger)).toBe(true);
      } finally {
        for (const pid of [child, grandchild, stranger]) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {}
        }
      }
    } finally {
      owner.kill("SIGKILL");
      await over;
    }
  });
});
