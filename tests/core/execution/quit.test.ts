import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  acquireOwnership,
  beginQuit,
  ExecutionScope,
  GIT_TERM_MS,
  onQuit,
  ownCommand,
  ownedExec,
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
import { ownStarted } from "../../../src/core/execution/quit.ts";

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

  it("kills what an agent's shell left in its group once the shell is gone, and no group whose leader began after it", async () => {
    const file = path.join(temp(), "pid");
    // The shell ends, and what it started in the background goes on.
    const shell = leader(
      `(trap '' TERM; sleep 600) & echo $! > ${JSON.stringify(file)}`,
    );
    const end = closed(shell);
    const left = await pidIn(file);
    await end;
    onTestFinished(() => {
      // What a quit that failed left there.
      try {
        process.kill(-shell.pid, "SIGKILL");
      } catch {}
    });
    const later = leader();
    const at = Date.now();
    disowned.push(
      ownStarted(() => [
        { pid: shell.pid, at },
        // The id of a shell that ended long ago is another's by now.
        { pid: later.pid, at: at - 60_000 },
      ]),
    );
    expect(alive(left)).toBe(true);
    beginQuit();
    await vi.waitFor(() => expect(groupAlive(shell.pid)).toBe(false), wait);
    expect(groupAlive(later.pid)).toBe(true);
    process.kill(-later.pid, "SIGKILL");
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

describe("a command Pi runs for the user in a shell", () => {
  /** A shell that leads its group and was handed `command`, as Pi starts one. */
  function shell(command: string): ChildProcess & { pid: number } {
    const child = spawn("/bin/sh", ["-c", command], {
      detached: true,
      stdio: "ignore",
    });
    started.push(child);
    if (child.pid === undefined) throw new Error("no child");
    return child as ChildProcess & { pid: number };
  }

  const running = () => false;
  const stays = (file: string) =>
    `echo $$ > ${JSON.stringify(file)}; sleep 600 & wait`;

  it("is ended as the quit begins, whether its shell stayed or became it", async () => {
    const ready = path.join(temp(), "pid");
    ownCommand(stays(ready), running);
    const shelled = shell(stays(ready));
    // A shell with one program to run becomes it, and with what it set first.
    const became = "TZ=UTC  sleep 600";
    ownCommand(became, running);
    const program = spawn("/bin/sh", ["-c", `exec env ${became}`], {
      detached: true,
      stdio: "ignore",
    });
    started.push(program);
    await pidIn(ready);
    const ends = [closed(shelled), closed(program)];
    // Until it is the program: only then is it what is looked for.
    await vi.waitFor(() => {
      const line = execFileSync("ps", ["-o", "args=", "-p", `${program.pid}`]);
      expect(String(line).trim()).toBe("sleep 600");
    }, wait);
    beginQuit();
    await Promise.all(ends);
    await vi.waitFor(() => expect(groupAlive(shelled.pid)).toBe(false), wait);
  });

  it("is not what another started, though it ends with the same words or ran before", async () => {
    const dir = temp();
    const ready = ["alike", "over", "early"].map((name) =>
      path.join(dir, name),
    );
    // One that only ends with the words of a command of the user's.
    ownCommand("sleep 600 & wait", running);
    const alike = shell(
      `: -c ; echo $$ > ${JSON.stringify(ready[0])}; sleep 600 & wait`,
    );
    // One whose words the user ran, and which ended since.
    ownCommand(stays(ready[1]), () => true);
    const over = shell(stays(ready[1]));
    await Promise.all(ready.slice(0, 2).map(pidIn));
    expect([alike.pid, over.pid].map(groupAlive)).toEqual([true, true]);
    beginQuit();
    expect([alike.pid, over.pid].map(groupAlive)).toEqual([true, true]);
  });

  it("is not a program another started, though the user's command ends with its line", async () => {
    ownCommand("ssh staging sleep 600", running);
    ownCommand("PATH=/opt/tools:$PATH;ssh sleep 600", running);
    const stranger = shell("exec sleep 600");
    await vi.waitFor(() => {
      const line = execFileSync("ps", ["-o", "args=", "-p", `${stranger.pid}`]);
      expect(String(line).trim()).toBe("sleep 600");
    }, wait);
    beginQuit();
    expect(groupAlive(stranger.pid)).toBe(true);
  });

  it("is ended at the exit when Pi started it after the quit began", async () => {
    const file = path.join(temp(), "pid");
    const quit = fileURLToPath(
      new URL("../../../src/core/execution/quit.ts", import.meta.url),
    );
    // A process of its own: the exit of this one is not the test's to make.
    const script = `
      import { spawn } from "node:child_process";
      const { beginQuit, ownCommand } = await import(${JSON.stringify(quit)});
      const command = ${JSON.stringify(stays(file))};
      ownCommand(command, () => false);
      beginQuit();
      spawn("/bin/sh", ["-c", command], { detached: true, stdio: "ignore" });
      process.stdin.once("data", () => process.exit(0));
    `;
    const owner = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    const over = closed(owner);
    let pid: number | undefined;
    try {
      pid = await pidIn(file);
      expect(groupAlive(pid)).toBe(true);
      owner.stdin.write("go\n");
      await over;
      const late = pid;
      await vi.waitFor(() => expect(groupAlive(late)).toBe(false), wait);
    } finally {
      try {
        if (pid !== undefined) process.kill(-pid, "SIGKILL");
      } catch {}
      owner.kill("SIGKILL");
      await over;
    }
  });

  it("is not looked for where the user ran none", () => {
    const kill = vi.spyOn(process, "kill");
    try {
      const stranger = shell("sleep 600");
      beginQuit();
      expect(kill).not.toHaveBeenCalled();
      expect(groupAlive(stranger.pid)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });
});

describe("a command that no scope owns", () => {
  it("is ended by a quit all the same", async () => {
    const file = path.join(temp(), "pid");
    const run = ownedExec.exec("/bin/sh", [
      "-c",
      `echo $$ > ${JSON.stringify(file)}; ${STUBBORN}`,
    ]);
    const pid = await pidIn(file);
    beginQuit();
    await run.catch(() => {});
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe("a git command that is cancelled", () => {
  /** A command named git that stands for one holding the index's lock. */
  function fakeGit(body: string): string {
    const file = path.join(temp(), "git");
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  }

  it("is told to end first, so that it takes its lock away", async () => {
    const dir = temp();
    const lock = path.join(dir, "index.lock");
    const git = fakeGit(
      `trap 'rm -f "$1"; exit 143' TERM; : > "$1"; sleep 600 & wait`,
    );
    const scope = new ExecutionScope();
    const run = scopedExec(scope)(git, [lock]);
    await vi.waitFor(() => expect(fs.existsSync(lock)).toBe(true), wait);
    scope.cancel();
    await run.catch(() => {});
    await scope.drain();
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("is killed a moment later when it does not end, and any other command at once", async () => {
    const dir = temp();
    const ready = [path.join(dir, "git"), path.join(dir, "other")];
    const stubborn = `trap '' TERM; echo $$ > "$1"; sleep 600 & wait`;
    const git = fakeGit(stubborn);
    const other = path.join(temp(), "other");
    fs.copyFileSync(git, other);
    fs.chmodSync(other, 0o755);
    const scope = new ExecutionScope();
    const exec = scopedExec(scope);
    const ended: string[] = [];
    const runs = [
      exec(git, [ready[0]]).finally(() => ended.push("git")),
      exec(other, [ready[1]]).finally(() => ended.push("other")),
    ];
    const pids = await Promise.all(ready.map(pidIn));
    const kill = vi.spyOn(process, "kill");
    const began = Date.now();
    let signals: unknown[][];
    try {
      scope.cancel();
      // What the cancel itself sent: KILL to the one, TERM to git.
      signals = kill.mock.calls.filter(([, signal]) => signal !== 0);
    } finally {
      kill.mockRestore();
    }
    const sent = (signal: string) =>
      signals.filter(([, which]) => which === signal).map(([group]) => group);
    // Each is told once by its scope and once by its signal.
    expect(new Set(sent("SIGTERM")).size).toBe(1);
    expect(sent("SIGKILL").length).toBeGreaterThan(0);
    expect(sent("SIGKILL")).not.toContain(sent("SIGTERM")[0]);
    await Promise.allSettled(runs);
    expect(ended).toContain("git");
    expect(Date.now() - began).toBeGreaterThanOrEqual(GIT_TERM_MS - 50);
    await scope.drain();
    await vi.waitFor(
      () => expect(pids.map(alive)).toEqual([false, false]),
      wait,
    );
  });
});
