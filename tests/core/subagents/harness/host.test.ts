import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginQuit,
  QUIT_KILL_MS,
  QUIT_SESSION_MS,
} from "../../../../src/core/execution/api.ts";
import {
  createProcessHost,
  hostSystem,
  injectedSystem,
  LaunchCancelled,
  type SpawnedChild,
} from "../../../../src/core/subagents/harness/host.ts";

const directories: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-host-"));
  directories.push(dir);
  // The host compares resolved paths; macOS's tmpdir is itself a symlink.
  return fs.realpathSync(dir);
}
const leftovers: number[] = [];
afterEach(() => {
  for (const pid of leftovers.splice(0)) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {}
    }
  }
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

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

async function pidFrom(file: string): Promise<number> {
  await vi.waitFor(
    () => expect(fs.readFileSync(file, "utf8")).toMatch(/^\d+\n$/),
    { interval: 10 },
  );
  return Number(fs.readFileSync(file, "utf8"));
}

describe("createProcessHost", () => {
  it("is bound to an absolute cwd and refuses a spawn handed another", () => {
    const never = injectedSystem(() => {
      throw new Error("spawned");
    });
    expect(() => createProcessHost({ cwd: "relative", system: never })).toThrow(
      /absolute cwd/,
    );
    const host = createProcessHost({ cwd: "/target/worktree", system: never });
    expect(host.cwd).toBe("/target/worktree");
    expect(() =>
      host.spawn({ command: "pi", args: [], cwd: "/somewhere/else" }),
    ).toThrow(/differs from the target worktree/);
  });

  it("refuses every spawn once stopped, without spawning", () => {
    let spawned = 0;
    const host = createProcessHost({
      cwd: "/target",
      system: injectedSystem(() => {
        spawned += 1;
        throw new Error("spawned");
      }),
    });
    host.stop();
    expect(() => host.spawn({ command: "pi", args: [] })).toThrow(
      LaunchCancelled,
    );
    expect(spawned).toBe(0);
  });

  it("names the command when the spawn itself throws", () => {
    const host = createProcessHost({
      cwd: "/target",
      system: injectedSystem(() => {
        throw new Error("EACCES");
      }),
    });
    expect(() => host.spawn({ command: "pi", args: [] })).toThrow(
      'failed to spawn "pi": EACCES',
    );
  });
});

describe.skipIf(process.platform === "win32")("a hosted process", () => {
  it("runs in the host's cwd with stdin at EOF, and reports stderr lines", async () => {
    const cwd = temp();
    const stderr: string[] = [];
    const host = createProcessHost({
      cwd,
      system: hostSystem(),
      onStderr: (lines) => stderr.push(...lines),
    });
    const child = host.spawn({
      command: "/bin/sh",
      args: ["-c", "cat; pwd -P; echo warned >&2; exit 3"],
      cwd,
    });
    expect(child.stdin).toBeNull();
    let out = "";
    child.stdout?.on("data", (data) => {
      out += data;
    });
    expect(await child.closed).toEqual({ code: 3 });
    expect(out.trim()).toBe(cwd);
    expect(stderr).toEqual(["warned"]);
    expect(host.exitCode).toBe(3);
    await host.drain();
  });

  it("keeps only the end of a stderr line that does not end", async () => {
    const lines: string[] = [];
    const host = createProcessHost({
      cwd: temp(),
      system: hostSystem(),
      onStderr: (more) => lines.push(...more),
    });
    const child = host.spawn({
      command: "/bin/sh",
      args: [
        "-c",
        'i=0; while [ $i -lt 40 ]; do printf "%10000d" 0 >&2; i=$((i+1)); done; printf last >&2',
      ],
    });
    await child.closed;
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBeLessThanOrEqual(64 * 1024);
    expect(lines[0]).toMatch(/last$/);
    await host.drain();
  });

  it("terminates one process and its group on request, leaving the launch open", async () => {
    const cwd = temp();
    const ready = path.join(cwd, "ready");
    const host = createProcessHost({ cwd, system: hostSystem() });
    const child = host.spawn({
      command: "/bin/sh",
      args: ["-c", 'sleep 600 & echo $! > "$1"; wait', "sh", ready],
      duplex: true,
    });
    if (child.pid) leftovers.push(child.pid);
    const grandchild = await pidFrom(ready);
    leftovers.push(grandchild);
    child.terminate();
    // Twice is once: the escalation is armed a single time.
    child.terminate();
    expect((await child.closed).code).toBe(143);
    await host.drain();
    expect(alive(grandchild)).toBe(false);
    // Only that process was ended: the host still launches.
    const next = host.spawn({ command: "/bin/sh", args: ["-c", "exit 0"] });
    expect(await next.closed).toEqual({ code: 0 });
  });

  it("is ended as the process quits though nobody stopped it, a session of ours later, and nothing starts then", async () => {
    const cwd = temp();
    const stubborn = (lasting: boolean) => {
      const ready = path.join(cwd, lasting ? "session" : "agent");
      const host = createProcessHost({ cwd, system: hostSystem(), lasting });
      const child = host.spawn({
        command: "/bin/sh",
        args: ["-c", `trap '' TERM; echo $$ > "$1"; sleep 600`, "sh", ready],
      });
      if (child.pid) leftovers.push(child.pid);
      return { host, child, ready };
    };
    const agent = stubborn(false);
    const session = stubborn(true);
    const pids = await Promise.all(
      [agent, session].map(({ ready }) => pidFrom(ready)),
    );
    const ended: string[] = [];
    const ends = [
      agent.child.closed.then(() => ended.push("agent")),
      session.child.closed.then(() => ended.push("session")),
    ];
    const began = Date.now();
    beginQuit();
    // No TERM ends either: the first is killed at the limit of a child.
    expect((await agent.child.closed).code).toBe(null);
    expect(Date.now() - began).toBeGreaterThanOrEqual(QUIT_KILL_MS - 50);
    await Promise.all(ends);
    expect(ended).toEqual(["agent", "session"]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(QUIT_SESSION_MS - 50);
    await Promise.all([agent.host.drain(), session.host.drain()]);
    expect(pids.map(alive)).toEqual([false, false]);
    expect(() =>
      createProcessHost({ cwd, system: hostSystem() }).spawn({
        command: "/bin/sh",
        args: ["-c", "exit 0"],
      }),
    ).toThrow(LaunchCancelled);
  });

  it("is no group of this process to an injected system, whose pids are made up", async () => {
    // Signals nobody, should the pid be listed after all.
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const child = Object.assign(new EventEmitter(), {
        // A pid that is surely somebody's.
        pid: process.ppid,
        stdin: { write() {}, end() {}, destroy() {}, on() {} },
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: () => true,
      });
      const host = createProcessHost({
        cwd: temp(),
        system: injectedSystem(() => child as unknown as SpawnedChild),
      });
      host.spawn({ command: "fake", args: [] });
      vi.useFakeTimers();
      beginQuit();
      vi.advanceTimersByTime(QUIT_SESSION_MS);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      kill.mockRestore();
    }
  });

  it("never opens the gate when the owner refuses at the last check", async () => {
    const cwd = temp();
    const marker = path.join(cwd, "started");
    let checks = 0;
    const pids: (number | undefined)[] = [];
    const host = createProcessHost({
      cwd,
      system: hostSystem(),
      check: () => {
        checks += 1;
        // Accepted before the spawn, refused once the child is registered.
        if (checks > 1) throw new Error("owner is gone");
      },
      onSpawn: (pid) => pids.push(pid),
    });
    expect(() =>
      host.spawn({
        command: "/bin/sh",
        args: ["-c", ': > "$1"', "sh", marker],
      }),
    ).toThrow("owner is gone");
    await host.drain();
    expect(host.exitCode).toBe(125);
    expect(fs.existsSync(marker)).toBe(false);
    expect(groupAlive(pids[0] as number)).toBe(false);
  });

  it("refuses the permit when the launch is stopped between the spawn and the gate", async () => {
    const cwd = temp();
    const marker = path.join(cwd, "started");
    const host = createProcessHost({
      cwd,
      system: hostSystem(),
      // Cancellation that lands in a callback of the spawn itself.
      onSpawn: () => host.refuse(),
    });
    expect(() =>
      host.spawn({
        command: "/bin/sh",
        args: ["-c", ': > "$1"', "sh", marker],
      }),
    ).toThrow(LaunchCancelled);
    await host.drain();
    expect(host.exitCode).toBe(125);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("carries a protocol to a duplex command's stdin until it is ended", async () => {
    const host = createProcessHost({ cwd: temp(), system: hostSystem() });
    const child = host.spawn({
      command: "/bin/sh",
      args: ["-c", 'while IFS= read -r line; do echo "<$line>"; done; exit 4'],
      duplex: true,
    });
    if (child.pid) leftovers.push(child.pid);
    let out = "";
    child.stdout?.on("data", (data) => {
      out += data;
    });
    child.stdin?.write("one\n");
    await vi.waitFor(() => expect(out).toBe("<one>\n"), { interval: 10 });
    child.stdin?.write("two\n");
    await vi.waitFor(() => expect(out).toBe("<one>\n<two>\n"), {
      interval: 10,
    });
    child.stdin?.end();
    expect(await child.closed).toEqual({ code: 4 });
    await host.drain();
  });

  it("stops a running group, a TERM-ignoring grandchild included", async () => {
    const cwd = temp();
    const pidFile = path.join(cwd, "grandchild.pid");
    // The escalation would end the grandchild too, seconds later: what is
    // seen here is that the reaping of the group, as its command exits, does.
    // No timer of this process runs while that is watched, and the watch ends
    // long before the gate's own watchdog would kill.
    const system = hostSystem();
    const reaped: boolean[] = [];
    const host = createProcessHost({
      cwd,
      system: {
        ...system,
        reap: (exited) => {
          const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
          const lived = alive(grandchild);
          system.reap(exited);
          const pause = new Int32Array(new SharedArrayBuffer(4));
          for (let i = 0; i < 400 && alive(grandchild); i++)
            Atomics.wait(pause, 0, 0, 5);
          reaped.push(lived && !alive(grandchild));
        },
      },
    });
    const child = host.spawn({
      command: "/bin/sh",
      args: [
        "-c",
        // Ignored before it starts, so that it never dies of a TERM.
        `trap '' TERM; sleep 600 & echo $! > "$1"; trap - TERM; cat`,
        "sh",
        pidFile,
      ],
      duplex: true,
    });
    if (child.pid) leftovers.push(child.pid);
    const grandchild = await pidFrom(pidFile);
    leftovers.push(grandchild);
    host.stop();
    await host.drain();
    expect(reaped[0]).toBe(true);
    expect(groupAlive(child.pid as number)).toBe(false);
    expect(alive(grandchild)).toBe(false);
    expect(() => host.spawn({ command: "/bin/true", args: [] })).toThrow(
      LaunchCancelled,
    );
  });
});

it.skipIf(process.platform === "win32")(
  "an owner's SIGKILL stops every hosted group within 6 s, plain and duplex",
  async () => {
    const dir = temp();
    const module = path.resolve("src/core/subagents/harness/host.ts");
    const pids = path.join(dir, "pids");
    const script = `import * as fs from "node:fs";
    import { createProcessHost, hostSystem } from ${JSON.stringify(module)};
    const host = createProcessHost({ cwd: ${JSON.stringify(dir)}, system: hostSystem() });
    const lines = [];
    for (const duplex of [false, true]) {
      const ready = ${JSON.stringify(dir)} + "/ready-" + duplex;
      const child = host.spawn({
        command: "/bin/sh",
        args: ["-c", "(trap '' TERM; exec sleep 600) & echo $! > \\"$1\\"; " + (duplex ? "cat; " : "") + "wait", "sh", ready],
        duplex,
      });
      lines.push(child.pid + " " + ready);
    }
    fs.writeFileSync(${JSON.stringify(pids)}, lines.join("\\n") + "\\n");
    setInterval(() => {}, 1000);`;
    const owner = spawn("bun", ["-e", script], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const closed = new Promise<void>((resolve) =>
      owner.on("close", () => resolve()),
    );
    try {
      // Starting bun and importing the module can take seconds on a loaded machine.
      await vi.waitFor(
        () =>
          expect(
            fs.existsSync(pids) && fs.readFileSync(pids, "utf8").endsWith("\n"),
          ).toBe(true),
        { interval: 50 },
      );
      const gates: number[] = [];
      const grandchildren: number[] = [];
      for (const line of fs.readFileSync(pids, "utf8").trim().split("\n")) {
        const [pid, ready] = line.split(" ");
        gates.push(Number(pid));
        leftovers.push(Number(pid));
        const grandchild = await pidFrom(String(ready));
        leftovers.push(grandchild);
        grandchildren.push(grandchild);
      }
      expect(gates).toHaveLength(2);
      for (const pid of gates) expect(groupAlive(pid)).toBe(true);
      owner.kill("SIGKILL");
      await closed;
      await vi.waitFor(
        () => {
          for (const pid of gates) expect(groupAlive(pid)).toBe(false);
          for (const pid of grandchildren) expect(alive(pid)).toBe(false);
        },
        { timeout: 6000, interval: 50 },
      );
    } finally {
      owner.kill("SIGKILL");
      await closed;
    }
  },
);

it.skipIf(process.platform === "win32")(
  "an owner that dies without reaping an exited command leaves no grandchild of it",
  async () => {
    const dir = temp();
    const module = path.resolve("src/core/subagents/harness/host.ts");
    const pids = path.join(dir, "pids");
    const trigger = path.join(dir, "trigger");
    const script = `import * as fs from "node:fs";
    import { createProcessHost, hostSystem } from ${JSON.stringify(module)};
    const host = createProcessHost({ cwd: ${JSON.stringify(dir)}, system: hostSystem() });
    const lines = [];
    for (const duplex of [false, true]) {
      const ready = ${JSON.stringify(dir)} + "/ready-" + duplex;
      const child = host.spawn({
        command: "/bin/sh",
        args: ["-c", "(trap '' TERM; exec sleep 600) & echo $! > \\"$1\\"; while [ ! -e \\"$2\\" ]; do sleep 0.05; done", "sh", ready, ${JSON.stringify(trigger)}],
        duplex,
      });
      lines.push(child.pid + " " + ready);
    }
    fs.writeFileSync(${JSON.stringify(pids)}, lines.join("\\n") + "\\n");
    setInterval(() => {}, 1000);`;
    const owner = spawn("bun", ["-e", script], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const closed = new Promise<void>((resolve) =>
      owner.on("close", () => resolve()),
    );
    try {
      await vi.waitFor(
        () =>
          expect(
            fs.existsSync(pids) && fs.readFileSync(pids, "utf8").endsWith("\n"),
          ).toBe(true),
        { interval: 50 },
      );
      const gates: number[] = [];
      const grandchildren: number[] = [];
      for (const line of fs.readFileSync(pids, "utf8").trim().split("\n")) {
        const [pid, ready] = line.split(" ");
        gates.push(Number(pid));
        leftovers.push(Number(pid));
        const grandchild = await pidFrom(String(ready));
        leftovers.push(grandchild);
        grandchildren.push(grandchild);
      }
      // Suspended, the owner cannot see its commands exit, so it never kills
      // what they left behind.
      owner.kill("SIGSTOP");
      fs.writeFileSync(trigger, "");
      await new Promise((resolve) => setTimeout(resolve, 500));
      owner.kill("SIGKILL");
      await closed;
      await vi.waitFor(
        () => {
          for (const pid of grandchildren) expect(alive(pid)).toBe(false);
          for (const pid of gates) expect(groupAlive(pid)).toBe(false);
        },
        // The watchdog's TERM, then its KILL five seconds later.
        { timeout: 8000, interval: 50 },
      );
    } finally {
      owner.kill("SIGKILL");
      await closed;
    }
  },
);
