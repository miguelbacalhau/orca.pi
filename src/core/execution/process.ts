import { execFile, spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ManualRecovery } from "./recovery.ts";
import type { ExecutionScope } from "./scope.ts";

/** How long after its lifeline closed a gate's group may still have members. */
export const GATE_GRACE_MS = 5000;

/**
 * The POSIX gate every owned child runs behind. EOF before `go` means the
 * parent died before registration: execute nothing (status 125). After `go`,
 * stdin stays open as the parent's lifeline: a watchdog reads it, and on EOF
 * (the parent died) sends TERM to the whole group, then KILL `GATE_GRACE_MS`
 * later, from a subshell the gate cannot cancel. The TERM trap keeps a group
 * TERM from killing the gate before its command; the wait re-runs only after
 * a trap, so it never waits on a reused pid.
 *
 * The watchdog outlives the gate. The command may have left processes in
 * the group, and the owner that kills them when it sees the gate exit may
 * die first, or never see it; the watchdog still holds the lifeline then,
 * and ends the group as it would have ended the command. Node closes its end
 * of the lifeline as the gate exits, so the watchdog usually starts that
 * escalation on an ordinary exit too, racing the owner's own KILL of the
 * group. A fork caught mid-flight can survive one KILL, which is why
 * `assertProcessGroupStopped` kills until the group is gone; unverified, a
 * gate's group is empty at the latest that long after its lifeline closed.
 *
 * `stdin` is the redirection the command starts with. The plain gate gives it
 * /dev/null, so it reads EOF at once. The duplex gate gives it fd 4, a pipe
 * the parent writes a protocol on; the gate and its watchdog close their own
 * copies, so the command alone holds the read end, and the parent closing
 * its end is the command's EOF. Fd 0 stays the permit and lifeline in both.
 */
function gate(stdin: string, close: string): string {
  return `trap 'term=1' TERM
IFS= read -r permit && [ "$permit" = go ] || exit 125
exec 3<&0
"$@" ${stdin} 3<&-${close} &
child=$!
( trap '' TERM
  while IFS= read -r _ <&3; do :; done
  ( kill -TERM 0; sleep ${GATE_GRACE_MS / 1000}; kill -KILL 0 ) & ) </dev/null >/dev/null 2>&1${close} &
exec 3<&-${close}
while :; do term=; wait "$child"; rc=$?; [ -z "$term" ] && break; done
exit "$rc"`;
}

const GATE = gate("</dev/null", "");
const DUPLEX_GATE = gate("<&4", " 4<&-");

/** The stdio a gated child is spawned with: fd 0 is the permit and lifeline. */
export const GATED_STDIO = ["pipe", "pipe", "pipe"] as const;

/**
 * The stdio of a duplex gated child: fd 0 is still the permit and lifeline,
 * fd 3 is unused (the gate takes that number for itself), and fd 4 is the
 * pipe that becomes the command's stdin.
 */
export const DUPLEX_STDIO = ["pipe", "pipe", "pipe", "ignore", "pipe"] as const;

/**
 * `/bin/sh` arguments that run `command args` behind the gate. With
 * `duplex`, the command reads fd 4 as its stdin (spawn with `DUPLEX_STDIO`);
 * without, it reads /dev/null.
 */
export function gatedCommand(
  command: string,
  args: string[],
  options: { duplex?: boolean } = {},
): string[] {
  return [
    "-c",
    options.duplex ? DUPLEX_GATE : GATE,
    "orca-child",
    command,
    ...args,
  ];
}

/**
 * Signals group `pid`, ignoring a group that is gone (`ESRCH`) or holds only
 * zombies (`EPERM` on macOS). Returns whether the signal was sent.
 */
export function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw error;
  }
}

/** How long the system gets to list its processes. */
const LIST_MS = 1000;

/**
 * The process groups that descendants of `pid` are in now, for whoever kills
 * it: a command that got a group of its own, as Pi's shell tool gives each, is
 * out of reach of a signal to the group of `pid`. Never the group of this
 * process. Rejects when the system does not say in time. What a descendant
 * starts after the listing is not in it, and may outlive the kill. POSIX only.
 */
export async function descendantGroups(pid: number): Promise<number[]> {
  const listing = await new Promise<string>((resolve, reject) => {
    const args = ["-A", "-o", "pid=,ppid=,pgid="];
    const ps = execFile("ps", args, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
    const timer = setTimeout(() => {
      ps.kill("SIGKILL");
      reject(new Error("ps did not answer in time"));
    }, LIST_MS);
    ps.on("close", () => clearTimeout(timer));
  });
  const rows = listing
    .split("\n")
    .map((row) => row.trim().split(/\s+/).map(Number));
  const own = rows.find(([row]) => row === process.pid)?.[2];
  if (own === undefined) throw new Error("ps did not list this process");
  const found = new Set([pid]);
  const groups = new Set<number>();
  // A set visits what is added to it on the way.
  for (const parent of found)
    for (const [child, ppid, group] of rows)
      if (ppid === parent && child && group) {
        found.add(child);
        if (group !== own) groups.add(group);
      }
  return [...groups];
}

const STOPPED_RETRY_MS = 50;
const STOPPED_WAIT_MS = 1000;

/**
 * Resolves once group `pid` is gone. A killed group lingers briefly: on macOS
 * a group of zombies reports `EPERM` until they are reparented, and on Linux
 * the signal still reaches members that are exiting or not yet reaped. So for
 * a second the group is killed again and polled, and only a group still there
 * after it becomes `ManualRecovery`. With `signal` 0 it only looks.
 */
export async function assertProcessGroupStopped(
  pid: number | undefined,
  signal: "SIGKILL" | 0 = "SIGKILL",
): Promise<void> {
  if (pid === undefined) return;
  const deadline = Date.now() + STOPPED_WAIT_MS;
  for (;;) {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return;
      if (code !== "EPERM") throw error;
    }
    if (Date.now() >= deadline)
      throw new ManualRecovery(`child process group ${pid} still exists`);
    await new Promise((resolve) => setTimeout(resolve, STOPPED_RETRY_MS));
  }
}

/**
 * The drain of a child that leads group `pid`: once it `exited`, what it left
 * there is killed. Only then: a drain may come, or come again, much later, when
 * the id may be another group's, so where that kill failed it only looks.
 */
export function groupDrain(
  pid: number | undefined,
  exited: Promise<unknown>,
): () => Promise<void> {
  const stopped = exited.then(() => assertProcessGroupStopped(pid));
  stopped.catch(() => {});
  return () => stopped.catch(() => assertProcessGroupStopped(pid, 0));
}

/** Owned children must not daemonize or escape their process group. */
export function scopedExec(scope: ExecutionScope): ExtensionAPI["exec"] {
  return (command, args, options) =>
    scope.run(scope.operationId("exec"), async () => {
      const signal = options?.signal
        ? AbortSignal.any([scope.signal, options.signal])
        : scope.signal;
      signal.throwIfAborted();
      if (process.platform === "win32")
        throw new Error("owned subprocesses require POSIX");
      const child = spawn("/bin/sh", gatedCommand(command, args), {
        cwd: options?.cwd,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let killed = false;
      let permitted = false;
      let exited = false;
      let failure: Error | undefined;
      // A character may be split between two chunks.
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (data) => {
        stdout += data;
      });
      child.stderr.on("data", (data) => {
        stderr += data;
      });
      child.stdin.on("error", () => {});
      const done = new Promise<number>((resolve) => {
        child.on("error", (error) => {
          failure = error;
        });
        // Nothing the command started may outlive it, and a leftover holding
        // the pipes open would hold `close` back.
        child.on("exit", () => {
          if (child.pid) signalGroup(child.pid, "SIGKILL");
        });
        child.on("close", (code) => {
          exited = true;
          if (child.pid) signalGroup(child.pid, "SIGKILL");
          // The group is gone, so the lifeline closes without waking a watchdog.
          child.stdin.destroy();
          resolve(code ?? 1);
        });
      });
      const kill = () => {
        if (exited) return;
        killed = true;
        if (!permitted) {
          child.stdin.end();
          return;
        }
        // SIGKILL is intentional: cancellation must stop the entire owned group.
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch (error) {
          // The detached group may not exist yet during process startup. The
          // live ChildProcess handle can still terminate its gated leader.
          if (
            !child.kill("SIGKILL") &&
            (error as NodeJS.ErrnoException).code !== "ESRCH"
          ) {
            failure = new ManualRecovery(
              `cannot terminate owned child ${child.pid}: ${String(error)}`,
            );
          }
        }
      };
      signal.addEventListener("abort", kill, { once: true });
      const timer =
        options?.timeout === undefined
          ? undefined
          : setTimeout(kill, options.timeout);
      try {
        scope.registerChild({
          kill,
          drain: groupDrain(child.pid, done),
        });
        signal.throwIfAborted();
        permitted = true;
        // Never end stdin while the child lives: EOF would start the gate's
        // escalation.
        child.stdin.write("go\n");
        const code = await done;
        if (failure) throw failure;
        // Owned children stream without a cap, so output is never cut.
        return { stdout, stderr, code, killed, truncated: false };
      } catch (error) {
        kill();
        await done;
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", kill);
      }
    });
}
