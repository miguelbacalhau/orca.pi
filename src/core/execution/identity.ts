import { execFileSync } from "node:child_process";
import * as fs from "node:fs";

/**
 * Process identity: the machine's boot and a pid's start time, as raw
 * strings compared after trimming and never parsed. An unreadable value is
 * `null`, and a comparison that involves `null` proves nothing.
 */

function read(fn: () => string): string | null {
  try {
    const value = fn().trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

let boot: string | null | undefined;
/** This machine's boot id, read once. */
export function bootId(): string | null {
  boot ??= read(() =>
    process.platform === "linux"
      ? fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
      : execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }),
  );
  return boot;
}

function readStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return read(() => {
    if (process.platform === "linux") {
      // Field 22 counts from the pid; the command name before the last `)`
      // may hold spaces, so fields are counted after it, from field 3.
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
    }
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      // A fixed locale and zone, so every reader writes the same string.
      env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
    });
  });
}

const START_CACHE_MS = 5000;
const starts = new Map<number, { value: string; at: number }>();
/** When `pid` started, or `null`; a live pid's reading is cached for 5 s. */
export function startOf(pid: number): string | null {
  if (pid === process.pid) return ownStart();
  const cached = starts.get(pid);
  if (cached && Date.now() - cached.at < START_CACHE_MS) return cached.value;
  const value = readStart(pid);
  if (value === null) starts.delete(pid);
  else starts.set(pid, { value, at: Date.now() });
  return value;
}

let own: string | null | undefined;
/** When this process started, read once. */
export function ownStart(): string | null {
  if (own === undefined) own = readStart(process.pid);
  return own;
}

/** `true` or `false` only when both values are known. */
export function sameValue(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean | undefined {
  if (a == null || b == null) return undefined;
  return a.trim() === b.trim();
}

/** Whether `pid` exists: `ESRCH` is gone, anything else (`EPERM`) is alive. */
export function pidExists(pid: number): boolean {
  // 0 and negative pids name process groups, never one process.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
