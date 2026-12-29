import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { onTestFinished } from "vitest";

/** Whether process `pid` is there. */
export const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/**
 * Leaves a command in the background as an agent's shell does, which is
 * written down in `file` as those are (`agentShells`). Returns its pid.
 */
export async function leftBehind(file = ""): Promise<number> {
  const shell = spawn(
    "/bin/sh",
    ["-c", "sleep 600 >/dev/null 2>&1 & echo $!"],
    { detached: true },
  );
  const [said] = await once(shell.stdout, "data");
  await once(shell, "close");
  fs.appendFileSync(file, `${shell.pid} ${Math.floor(Date.now() / 1000)}\n`);
  const pid = Number(String(said));
  onTestFinished(() => {
    // Only what the test found no end of.
    if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  return pid;
}
