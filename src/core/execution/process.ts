import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ManualRecovery } from "./ownership.ts";
import type { ExecutionScope } from "./scope.ts";

/** POSIX registration gate. EOF before 'go' means the parent died: execute nothing. */
export function gatedCommand(command: string, args: string[]): string[] {
  return [
    "-c",
    'IFS= read -r permit && [ "$permit" = go ] || exit 125; exec "$@"',
    "orca-child",
    command,
    ...args,
  ];
}

export function assertProcessGroupStopped(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  throw new ManualRecovery(`child process group ${pid} still exists`);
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
        child.on("close", (code) => {
          exited = true;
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
        scope.registerChild(
          { id: scope.operationId(command), pid: child.pid ?? null },
          {
            kill,
            drain: async () => {
              await done;
              assertProcessGroupStopped(child.pid);
            },
          },
        );
        signal.throwIfAborted();
        permitted = true;
        child.stdin.end("go\n");
        const code = await done;
        if (failure) throw failure;
        return { stdout, stderr, code, killed };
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
