import * as fs from "node:fs";
import * as path from "node:path";
import { type Exec, quitting } from "../execution/api.ts";
import { integrationGit } from "./integration-git.ts";

/**
 * The end of a scratch worktree, a spike's, a snapshot's or an agent's: what
 * still works in it, what is in it that no commit has, and its removal.
 * Whoever makes one creates its directory exclusively and records its identity
 * before git fills it, so that only this very directory and its registration
 * are ever removed.
 */

/**
 * A directory's identity, what a path alone cannot prove: `<dev>:<ino>`, and
 * on Linux when it was made, since the next directory there gets the inode of
 * one that is gone. Elsewhere none does, and macOS moves that time back with
 * an earlier modification time, which an experiment may set.
 */
export function scratchIdentity(directory: string): string {
  return identityOf(fs.lstatSync(directory, { bigint: true }));
}
const identityOf = ({ dev, ino, birthtimeNs }: fs.BigIntStats): string =>
  `${dev}:${ino}${process.platform === "linux" ? `:${birthtimeNs}` : ""}`;
/** Whether the directory of that `identity` is at `target`; undefined when nothing is. */
export function isScratch(
  target: string,
  identity: string | undefined,
): boolean | undefined {
  const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  return stat.isDirectory() && identityOf(stat) === identity;
}

/**
 * Removes the scratch worktree at `cwd` and verifies it is gone, from disk and
 * from git's registry; throws when it is not. Removes nothing but the very
 * directory of that `identity`: a path that now holds something else (another
 * directory, a link) is somebody else's, so the scratch one is gone already
 * and nothing there is touched.
 */
export async function removeScratch(
  exec: Exec,
  repo: { commonDir: string },
  cwd: string,
  identity: string | undefined,
): Promise<void> {
  const own = (target: string) => isScratch(target, identity);
  // Where a removal by hand moves it, by a name that a later one knows when
  // this one is cut off.
  const trash = `${cwd}.removing`;
  if (own(trash)) fs.rmSync(trash, { recursive: true, force: true });
  if (own(cwd) === false) return;
  const git = integrationGit(exec, repo.commonDir);
  // Forced past a lock: an interrupted `worktree add` leaves one. Only its own
  // registration: git removes a path only while it is that worktree, and no
  // other registration is pruned along.
  const removal = await git.removeWorktree(cwd, { force: "locked" }).then(
    () => undefined,
    (error) => (error instanceof Error ? error.message : String(error)),
  );
  // Git took it away: what is there now, if anything, came since.
  if (removal === undefined) return;
  // What git never registered, or no longer knows, is still ours: checked
  // again now, then moved away before it is deleted, so nothing put at the
  // path meanwhile is ever removed.
  if (own(cwd) === false) return;
  // Without the time it was made (some FUSE file systems have none) it may be
  // another with its inode: kept then, for git or the user to remove.
  const proven = process.platform !== "linux" || !identity?.endsWith(":0");
  if (proven && own(cwd) && !fs.existsSync(trash)) {
    fs.renameSync(cwd, trash);
    try {
      if (own(trash)) fs.rmSync(trash, { recursive: true, force: true });
    } finally {
      // Another's, or not all of it would go: back where it is looked for.
      if (fs.lstatSync(trash, { throwIfNoEntry: false }))
        fs.renameSync(trash, cwd);
    }
  }
  // What git would not remove while half of it was there (a removal cut
  // off before) it forgets once nothing is.
  if (!fs.existsSync(cwd) && (await git.registered(cwd)))
    await git.removeWorktree(cwd, { force: "locked" }).catch(() => undefined);
  if (fs.existsSync(cwd) || (await git.registered(cwd)))
    throw new Error(`${cwd} could not be removed: ${removal}`);
}

/** How long the system may take to say what runs: no build waits for it longer. */
const LISTING_MS = 30_000;
/**
 * The processes still working inside the scratch worktree of that `identity` at
 * `cwd`, by their working directory: a background server outlives the harness
 * or the check that started it, in a process group of its own. None when the
 * path holds something else, whose processes are not ours to look at. Undefined
 * when the system cannot say.
 */
export async function scratchProcesses(
  exec: Exec,
  cwd: string,
  identity: string | undefined,
): Promise<number[] | undefined> {
  if (!isScratch(cwd, identity)) return [];
  let root: string;
  try {
    root = fs.realpathSync(cwd);
  } catch {
    return [];
  }
  const inside = (directory: string) =>
    directory === root || directory.startsWith(`${root}${path.sep}`);
  if (fs.existsSync("/proc/self/cwd")) {
    const pids: number[] = [];
    for (const name of fs.readdirSync("/proc")) {
      if (!/^[0-9]+$/.test(name)) continue;
      try {
        if (inside(fs.readlinkSync(`/proc/${name}/cwd`)))
          pids.push(Number(name));
      } catch {
        // Gone meanwhile, or another user's.
      }
    }
    return pids.filter((pid) => pid !== process.pid);
  }
  const listed = await exec
    .exec("lsof", ["-a", "-d", "cwd", "-Fpn"], { timeout: LISTING_MS })
    .catch(() => undefined);
  // lsof exits 1 when some process could not be read; its output still counts.
  if (!listed || listed.killed || (listed.code !== 0 && listed.stdout === ""))
    return undefined;
  const pids: number[] = [];
  let pid = 0;
  for (const line of listed.stdout.split("\n"))
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && inside(line.slice(1))) pids.push(pid);
  return pids.filter((found) => found !== process.pid);
}

/**
 * Those of `pids` that have no controlling terminal. One that has is a
 * person's shell, or runs in it: nothing Orca starts gets one.
 */
async function withoutTerminal(exec: Exec, pids: number[]): Promise<number[]> {
  // `??` on macOS and `?` on Linux. What ps does not list is not signalled.
  const listed = await exec
    .exec("ps", ["-o", "pid=,tty=", "-p", pids.join(",")], {
      timeout: LISTING_MS,
    })
    .catch(() => undefined);
  const none = (listed?.stdout ?? "")
    .split("\n")
    .map((row) => row.trim().split(/\s+/))
    .filter(([, terminal]) => terminal === "?" || terminal === "??")
    .map(([pid]) => Number(pid));
  return pids.filter((pid) => none.includes(pid));
}

/**
 * Ends whatever was left working inside the scratch worktree once its own
 * processes are drained, but never what a person runs there from a terminal.
 * Returns why the worktree is unsafe to remove, as long as something works in
 * it or the system does not say.
 */
export async function endScratchProcesses(
  exec: Exec,
  cwd: string,
  identity: string | undefined,
): Promise<string | undefined> {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let found = await scratchProcesses(exec, cwd, identity);
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!found?.length) break;
    const left = await withoutTerminal(exec, found);
    if (!left.length) break;
    for (const pid of left)
      try {
        process.kill(pid, signal);
      } catch {
        // Gone already, or not this user's: the look below says which.
      }
    // A process that quits waits less than its limit for an end in order.
    const patience = quitting() ? 250 : 1000;
    for (let waited = 0; waited < patience && left.some(alive); waited += 25)
      await new Promise((resolve) => setTimeout(resolve, 25));
    // What they started meanwhile is seen now.
    found = await scratchProcesses(exec, cwd, identity);
  }
  if (!found) return "the system does not say what works in it";
  return found.length ? `pid ${found.join(", ")} still works in it` : undefined;
}

/**
 * The submodules of the checkout at `cwd`, at any depth, that hold what no
 * commit of the checkout would: changed or new files in one that is checked
 * out, any file where one is not. From the index's own gitlinks, and each
 * asked itself, so one that the checkout's status takes for untouched is
 * looked at too.
 */
export async function submoduleWork(
  exec: Exec,
  cwd: string,
): Promise<string[]> {
  const git = async (directory: string, ...args: string[]) => {
    const result = await exec.exec("git", args, { cwd: directory });
    if (result.code !== 0)
      throw new Error(
        `git ${args[0]} failed: ${result.stderr.trim() || result.code}`,
      );
    return result.stdout;
  };
  const found: string[] = [];
  const look = async (directory: string, prefix: string): Promise<void> => {
    const links = (await git(directory, "ls-files", "--stage", "-z"))
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1));
    if (!links.length) return;
    for (const link of links) {
      const at = path.join(directory, link);
      if (fs.existsSync(path.join(at, ".git"))) {
        // Asked of the submodule itself, and with every new file: what
        // the checkout's status says of it leaves those out where the
        // user's configuration shows none (`status.showUntrackedFiles`).
        const changed = await git(
          at,
          ...["status", "--porcelain", "-z", "--untracked-files=all"],
          "--ignore-submodules=none",
        );
        if (changed) found.push(prefix + link);
        else await look(at, `${prefix}${link}/`);
      } else if (
        fs.statSync(at, { throwIfNoEntry: false })?.isDirectory() &&
        fs.readdirSync(at).length > 0
      )
        found.push(prefix + link);
    }
  };
  await look(cwd, "");
  return found;
}

/** Why a scratch worktree is not to be removed now: something works in it, or nobody can say. */
export async function scratchBusy(
  exec: Exec,
  cwd: string,
  identity: string | undefined,
): Promise<string | undefined> {
  const working = await scratchProcesses(exec, cwd, identity).catch(
    () => undefined,
  );
  return working === undefined
    ? "the system does not say what works in it"
    : working.length
      ? `pid ${working.join(", ")} works in it`
      : undefined;
}
