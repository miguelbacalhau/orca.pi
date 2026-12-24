/**
 * A `scopedExec` for suites that are not about owned processes. Not a test
 * file, and it imports nothing of the api it stands in for, so the factory
 * of a `vi.mock` of that api can load it.
 */
import { spawn } from "node:child_process";
import type * as execution from "../../../src/core/execution/api.ts";

/**
 * The execution api with a `scopedExec` that runs `git` without the shell
 * gate, for a suite that is not about owned processes and asks git thousands
 * of times: the gate triples what a git call costs. Every other command goes
 * through the real one. Git still runs as an operation of its scope, in a
 * group of its own that an abort, a timeout or its exit kills and the
 * scope's drain waits for; what it loses is the permit and the lifeline, so
 * it would outlive an owner that died, which `process.test.ts` covers.
 * For the factory of a `vi.mock` of the api.
 */
export function gitUngated(original: typeof execution): typeof execution {
  const scopedExec: typeof execution.scopedExec = (scope) => {
    const gated = original.scopedExec(scope);
    return (command, args, options) => {
      if (command !== "git") return gated(command, args, options);
      return scope.run(scope.operationId("exec"), async () => {
        const signal = options?.signal
          ? AbortSignal.any([scope.signal, options.signal])
          : scope.signal;
        signal.throwIfAborted();
        const child = spawn(command, args, {
          cwd: options?.cwd,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let killed = false;
        let exited = false;
        let failure: Error | undefined;
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (data) => {
          stdout += data;
        });
        child.stderr.on("data", (data) => {
          stderr += data;
        });
        const done = new Promise<number>((resolve) => {
          child.on("error", (error) => {
            failure = error;
            exited = true;
            resolve(1);
          });
          // As the gated one: nothing git started may outlive it, and a
          // leftover holding the pipes open would hold `close` back.
          child.on("exit", () => {
            if (child.pid) original.signalGroup(child.pid, "SIGKILL");
          });
          child.on("close", (code) => {
            exited = true;
            if (child.pid) original.signalGroup(child.pid, "SIGKILL");
            resolve(code ?? 1);
          });
        });
        const kill = () => {
          if (exited) return;
          killed = true;
          if (child.pid) original.signalGroup(child.pid, "SIGKILL");
        };
        signal.addEventListener("abort", kill, { once: true });
        const timer =
          options?.timeout === undefined
            ? undefined
            : setTimeout(kill, options.timeout);
        try {
          scope.registerChild({
            kill,
            drain: original.groupDrain(child.pid, done),
          });
          const code = await done;
          if (failure) throw failure;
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
    };
  };
  return { ...original, scopedExec };
}
