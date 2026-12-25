import { execFile, execFileSync } from "node:child_process";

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
/** And while this process ends, when nothing else of it can run meanwhile. */
const LIST_NOW_MS = 500;

const LIST = ["-A", "-o", "pid=,ppid=,pgid="];

/** One process of a listing: its pid, its parent's and its group's. */
export interface Listed {
  pid: number;
  parent: number;
  group: number;
  /** When it began, as the system words it: what tells it from a later one of its pid. */
  born: string;
}

function rows(listing: string): Listed[] {
  return listing.split("\n").flatMap((row) => {
    const [pid, parent, group, ...born] = row.trim().split(/\s+/);
    return Number(pid) && Number(group)
      ? [
          {
            pid: Number(pid),
            parent: Number(parent) || 0,
            group: Number(group),
            born: born.join(" "),
          },
        ]
      : [];
  });
}

/**
 * Says for a listing of every process which descend from given roots, but for
 * those in the group of this process. It reads the listing once, however
 * often it is asked. Throws when the listing does not hold this process: it
 * tells nothing about its children then.
 */
export function family(
  listed: readonly Listed[],
): (roots: readonly number[]) => Listed[] {
  const own = listed.find(({ pid }) => pid === process.pid)?.group;
  if (own === undefined) throw new Error("ps did not list this process");
  const children = new Map<number, Listed[]>();
  for (const row of listed) {
    const siblings = children.get(row.parent);
    if (siblings) siblings.push(row);
    else children.set(row.parent, [row]);
  }
  return (roots) => {
    const found = new Set(roots);
    const below: Listed[] = [];
    // A set visits what is added to it on the way.
    for (const parent of found)
      for (const row of children.get(parent) ?? [])
        if (!found.has(row.pid)) {
          found.add(row.pid);
          if (row.group !== own) below.push(row);
        }
    return below;
  };
}

/**
 * The process groups that descendants of `pid` are in now, for whoever kills
 * it: a command that got a group of its own, as Pi's shell tool gives each, is
 * out of reach of a signal to the group of `pid`. Never the group of this
 * process. Rejects when the system does not say in time. What a descendant
 * starts after the listing is not in it, and may outlive the kill. POSIX only.
 */
export async function descendantGroups(pid: number): Promise<number[]> {
  const listing = await new Promise<string>((resolve, reject) => {
    const ps = execFile("ps", LIST, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
    const timer = setTimeout(() => {
      ps.kill("SIGKILL");
      reject(new Error("ps did not answer in time"));
    }, LIST_MS);
    ps.on("close", () => clearTimeout(timer));
  });
  return [...new Set(family(rows(listing))([pid]).map(({ group }) => group))];
}

/**
 * Every process there is now, each with when it began, without letting
 * anything else of this process run meanwhile: for one that quits. Undefined
 * when the system does not say in time.
 */
export function listProcessesNow(): Listed[] | undefined {
  if (process.platform === "win32") return undefined;
  try {
    return rows(
      execFileSync("ps", [...LIST.slice(0, 2), `${LIST[2]},lstart=`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: LIST_NOW_MS,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch {
    return undefined;
  }
}
