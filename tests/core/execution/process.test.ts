import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertProcessGroupStopped,
  DUPLEX_STDIO,
  descendantGroups,
  ExecutionScope,
  GATED_STDIO,
  gatedCommand,
  scopedExec,
} from "../../../src/core/execution/api.ts";

const directories: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-process-"));
  directories.push(dir);
  return dir;
}
const leftovers: number[] = [];
afterEach(() => {
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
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

/** The process group of a live `pid`, and undefined of one that is gone. */
function groupOf(pid: number): number | undefined {
  try {
    const group = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return Number(group) || undefined;
  } catch {
    return undefined;
  }
}

async function pidFrom(file: string): Promise<number> {
  await vi.waitFor(
    () => expect(fs.readFileSync(file, "utf8")).toMatch(/^\d+\n$/),
    { interval: 10 },
  );
  return Number(fs.readFileSync(file, "utf8"));
}

interface Gated {
  child: ChildProcess;
  closed: Promise<{ code: number | null; at: number }>;
}

/** Spawns `command args` behind the gate the way owners do, without a permit yet. */
function gate(
  shell: string,
  command: string,
  args: string[],
  duplex = false,
): Gated {
  const child = spawn(shell, gatedCommand(command, args, { duplex }), {
    detached: true,
    stdio: [...(duplex ? DUPLEX_STDIO : GATED_STDIO)],
  });
  child.stdio[4]?.on("error", () => {});
  child.stdin?.on("error", () => {});
  if (child.pid) leftovers.push(child.pid);
  const closed = new Promise<{ code: number | null; at: number }>((resolve) =>
    child.on("close", (code) => resolve({ code, at: Date.now() })),
  );
  return { child, closed };
}

const shells = [
  "/bin/sh",
  ...(fs.existsSync("/bin/dash") ? ["/bin/dash"] : []),
];

for (const shell of shells) {
  describe(`the gate on ${shell}`, () => {
    it("propagates the command's status, and a refused gate gives 125", async () => {
      const ran = gate(shell, "/bin/sh", ["-c", "exit 7"]);
      ran.child.stdin?.write("go\n");
      expect((await ran.closed).code).toBe(7);
      ran.child.stdin?.destroy();

      const file = path.join(temp(), "effect");
      const refused = gate(shell, "/bin/sh", [
        "-c",
        'echo effect > "$1"',
        "sh",
        file,
      ]);
      refused.child.stdin?.end();
      expect((await refused.closed).code).toBe(125);
      expect(fs.existsSync(file)).toBe(false);
    });

    it("closes promptly after the command exits, and its group goes once the owner clears it", async () => {
      const marker = path.join(temp(), "exited");
      const ran = gate(shell, "/bin/sh", [
        "-c",
        'sleep 0.3; : > "$1"',
        "sh",
        marker,
      ]);
      ran.child.stdin?.write("go\n");
      const { code, at } = await ran.closed;
      expect(code).toBe(0);
      expect(at - fs.statSync(marker).mtimeMs).toBeLessThan(200);
      // The watchdog outlives the gate until the owner clears the group,
      // as every owner does on exit.
      const pid = ran.child.pid as number;
      await assertProcessGroupStopped(pid);
      expect(groupAlive(pid)).toBe(false);
      ran.child.stdin?.destroy();
    });

    it("gives stdin EOF to the command at once", async () => {
      const ran = gate(shell, "/bin/sh", ["-c", "cat; exit 3"]);
      ran.child.stdin?.write("go\n");
      expect((await ran.closed).code).toBe(3);
      ran.child.stdin?.destroy();
    });

    it("connects fd 4 to a duplex command's stdin, and fd 0 stays the lifeline", async () => {
      const ran = gate(
        shell,
        "/bin/sh",
        ["-c", 'IFS= read -r line; echo "got $line"; cat >/dev/null; exit 5'],
        true,
      );
      const protocol = ran.child.stdio[4] as NodeJS.WritableStream;
      let out = "";
      ran.child.stdout?.on("data", (data) => {
        out += data;
      });
      ran.child.stdin?.write("go\n");
      protocol.write("hello\n");
      await vi.waitFor(() => expect(out).toBe("got hello\n"), { interval: 10 });
      // The command still reads: only the protocol's EOF ends it.
      expect(ran.child.exitCode).toBeNull();
      protocol.end();
      expect((await ran.closed).code).toBe(5);
      ran.child.stdin?.destroy();
    });

    it("runs nothing behind a refused duplex gate", async () => {
      const file = path.join(temp(), "effect");
      const refused = gate(
        shell,
        "/bin/sh",
        ["-c", 'echo effect > "$1"', "sh", file],
        true,
      );
      refused.child.stdin?.end();
      expect((await refused.closed).code).toBe(125);
      expect(fs.existsSync(file)).toBe(false);
    });

    it("reports a TERM-trapping command's own status", async () => {
      const ready = path.join(temp(), "ready");
      const ran = gate(shell, "/bin/sh", [
        "-c",
        'trap "exit 9" TERM; echo $$ > "$1"; while :; do sleep 0.05; done',
        "sh",
        ready,
      ]);
      ran.child.stdin?.write("go\n");
      await pidFrom(ready);
      process.kill(-(ran.child.pid as number), "SIGTERM");
      expect((await ran.closed).code).toBe(9);
      ran.child.stdin?.destroy();
    });
  });
}

describe("assertProcessGroupStopped", () => {
  it("kills a group that is still there and waits for it to go", async () => {
    const child = spawn("/bin/sh", ["-c", "sleep 600 & sleep 600; wait"], {
      detached: true,
      stdio: "ignore",
    });
    const pid = child.pid as number;
    leftovers.push(pid);
    expect(groupAlive(pid)).toBe(true);
    await assertProcessGroupStopped(pid);
    expect(groupAlive(pid)).toBe(false);
  });
});

describe("scopedExec", () => {
  it("leaves no TERM-ignoring grandchild once a cancelled drain resolves", async () => {
    const pidFile = path.join(temp(), "grandchild.pid");
    const scope = new ExecutionScope();
    const pending = scopedExec(scope)("/bin/sh", [
      "-c",
      `(trap '' TERM; exec sleep 600) & echo $! > "${pidFile}"; wait`,
    ]);
    const grandchild = await pidFrom(pidFile);
    leftovers.push(grandchild);
    scope.cancel();
    expect((await pending).killed).toBe(true);
    scope.close();
    await scope.drain();
    expect(alive(grandchild)).toBe(false);
  });

  it("only looks for a group it could not kill, and never signals it again", async () => {
    const scope = new ExecutionScope();
    const sent: unknown[] = [];
    let gone = false;
    const kill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid >= 0) return kill(pid, signal);
      sent.push(signal);
      if (gone) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    });
    try {
      await scopedExec(scope)("true", []);
      await expect(scope.drain()).rejects.toThrow("still exists");
      expect(sent).toContain("SIGKILL");
      sent.length = 0;
      const again = scope.drain();
      await new Promise((resolve) => setTimeout(resolve, 100));
      gone = true;
      await again;
      expect(new Set(sent)).toEqual(new Set([0]));
    } finally {
      spy.mockRestore();
    }
  });

  it("reads a character that comes in two parts as one", async () => {
    const scope = new ExecutionScope();
    const { stdout, stderr } = await scopedExec(scope)("/bin/sh", [
      "-c",
      "printf '\\342\\206'; printf '\\303' >&2; sleep 0.2; printf '\\252'; printf '\\251' >&2",
    ]);
    expect([stdout, stderr]).toEqual(["↪", "é"]);
    scope.close();
    await scope.drain();
  });

  it("kills what a command left running once it exits", async () => {
    const pidFile = path.join(temp(), "leftover.pid");
    const scope = new ExecutionScope();
    // The gate's own watchdog would end it too, seconds later: what is seen
    // here is the kill at the command's end, which reaches the leftover's
    // group while it lives.
    const kill = process.kill.bind(process);
    const killedAlive: boolean[] = [];
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid >= 0 || signal !== "SIGKILL" || !fs.existsSync(pidFile))
        return kill(pid, signal);
      const group = groupOf(Number(fs.readFileSync(pidFile, "utf8")));
      // A signal that is not delivered throws, and is not counted.
      const sent = kill(pid, signal);
      killedAlive.push(group === -pid);
      return sent;
    });
    try {
      const result = await scopedExec(scope)("/bin/sh", [
        "-c",
        // Ignored before it starts, so that it never dies of a TERM.
        `trap '' TERM; sleep 600 & echo $! > "${pidFile}"`,
      ]);
      expect(result.code).toBe(0);
      const leftover = await pidFrom(pidFile);
      leftovers.push(leftover);
      expect(killedAlive[0]).toBe(true);
      scope.close();
      await scope.drain();
      await vi.waitFor(() => expect(alive(leftover)).toBe(false), {
        interval: 10,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

it("an owner's SIGKILL stops every gated group within 6 s, and nothing else", async () => {
  const dir = temp();
  const module = path.resolve("src/core/execution/api.ts");
  const pids = path.join(dir, "pids");
  const script = `import { spawn } from "node:child_process";
    import * as fs from "node:fs";
    import { gatedCommand } from ${JSON.stringify(module)};
    const lines = [];
    for (let i = 0; i < 3; i++) {
      const ready = ${JSON.stringify(dir)} + "/ready-" + i;
      const child = spawn("/bin/sh", gatedCommand("/bin/sh", ["-c", "(trap '' TERM; exec sleep 600) & echo $! > \\"$1\\"; wait", "sh", ready]), { detached: true, stdio: ["pipe", "ignore", "ignore"] });
      child.stdin.write("go\\n");
      lines.push("gate " + child.pid + " " + ready);
    }
    const free = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
    free.unref();
    lines.push("free " + free.pid);
    fs.writeFileSync(${JSON.stringify(pids)}, lines.join("\\n") + "\\n");
    setInterval(() => {}, 1000);`;
  const owner = spawn("bun", ["-e", script], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const closed = new Promise<void>((resolve) =>
    owner.on("close", () => resolve()),
  );
  let free: number | undefined;
  const gates: number[] = [];
  try {
    // Starting bun and importing the module can take seconds on a loaded machine.
    await vi.waitFor(
      () =>
        expect(
          fs.existsSync(pids) && fs.readFileSync(pids, "utf8").endsWith("\n"),
        ).toBe(true),
      { interval: 50 },
    );
    const lines = fs.readFileSync(pids, "utf8").trim().split("\n");
    const grandchildren: number[] = [];
    for (const line of lines) {
      const [kind, pid, ready] = line.split(" ");
      if (kind === "free") free = Number(pid);
      else {
        gates.push(Number(pid));
        leftovers.push(Number(pid));
        const grandchild = await pidFrom(ready);
        leftovers.push(grandchild);
        grandchildren.push(grandchild);
      }
    }
    owner.kill("SIGKILL");
    await closed;
    const killed = Date.now();
    await vi.waitFor(
      () => {
        for (const pid of gates) expect(groupAlive(pid)).toBe(false);
        for (const pid of grandchildren) expect(alive(pid)).toBe(false);
      },
      { timeout: 6000, interval: 50 },
    );
    expect(Date.now() - killed).toBeLessThan(6000);
    expect(free && alive(free)).toBe(true);
  } finally {
    owner.kill("SIGKILL");
    await closed;
    if (free) process.kill(free, "SIGKILL");
  }
});

it("lists the groups descendants made, at any depth, and never this process's own", async () => {
  const file = path.join(temp(), "pids");
  // One in this process's group, which starts one in a group of its own.
  const script = `const { spawn } = require("node:child_process");
    const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
    require("node:fs").writeFileSync(process.argv[1], child.pid + "\\n");
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["-e", script, file], {
    stdio: "ignore",
  });
  leftovers.push(child.pid as number);
  await vi.waitFor(() =>
    expect(fs.readFileSync(file, "utf8")).toMatch(/^\d+\n$/),
  );
  const grandchild = Number(fs.readFileSync(file, "utf8"));
  leftovers.push(grandchild);
  expect(await descendantGroups(child.pid as number)).toEqual([grandchild]);
});
