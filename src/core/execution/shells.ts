import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type Listed,
  listProcessesNow,
  type Started,
  signalGroup,
  startedBy,
} from "./groups.ts";
import { ownStarted, quitting } from "./quit.ts";

/**
 * The shells that one agent starts, by a file that each writes its pid and
 * the time into as it begins. A harness gives every command a shell in a
 * group of its own, and what that leaves in the background has no parent any
 * more once the shell is gone: nothing but its group says whose it is. What
 * moved itself into a group of its own, as a daemon does, is not found.
 */
export interface Shells {
  /** Where a shell writes `<pid> <seconds since the epoch>`, a line each. */
  file: string;
  /** What they started and still runs. */
  running(): Listed[];
  /** Ends what they started and still runs. */
  end(): Promise<void>;
  /**
   * The agent is done. What still runs goes on, until this process quits,
   * and is returned.
   */
  leave(): Listed[];
}

/** How long what gets TERM has to end in order; less while the process quits. */
const END_MS = 1000;

export function agentShells(): Shells {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-shells-"));
  const file = path.join(dir, "started");
  /** Set once the agent is done: its file is gone by then. */
  let final: Started[] | undefined;
  const started = (): Started[] => {
    if (final) return final;
    try {
      return fs
        .readFileSync(file, "utf8")
        .split("\n")
        .map((row) => row.trim().split(/\s+/).map(Number))
        .flatMap(([pid, at]) => (pid && at ? [{ pid, at: at * 1000 }] : []));
    } catch {
      // No shell has begun yet.
      return [];
    }
  };
  const disown = ownStarted(started);
  const running = () => {
    const shells = started();
    return shells.length ? startedBy(listProcessesNow() ?? [], shells) : [];
  };
  const close = () => {
    final = started();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return {
    file,
    running,
    async end() {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const groups = new Set(running().map(({ group }) => group));
        if (groups.size === 0) break;
        for (const group of groups) signalGroup(group, signal);
        const until = Date.now() + (quitting() ? 250 : END_MS);
        while (Date.now() < until && running().length > 0)
          await new Promise((resolve) => setTimeout(resolve, 50));
      }
      close();
      disown();
    },
    leave() {
      const left = running();
      close();
      if (left.length === 0) disown();
      return left;
    },
  };
}
