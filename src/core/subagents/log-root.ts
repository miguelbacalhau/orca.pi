/**
 * Where a repository's recordings go: one directory shared by every session
 * and child that works on it, in whichever worktree. It is inside the Git
 * common directory, so linked worktrees and temporary snapshots share it and
 * no checkout ever holds a log; outside Git, or when the common directory is
 * itself inside a checkout, it is under the user's home instead.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** What the log root is resolved from; the session layer reads it off git. */
export interface LogRootInput {
  /** The directory the session started in. */
  cwd: string;
  /** The user's home directory. */
  home: string;
  /** The absolute Git common directory, inside a repository. */
  commonDir?: string;
  /** The top level of every worktree of the repository. */
  worktrees?: readonly string[];
  /**
   * Some checkout of the repository is not among `worktrees` because git
   * cannot say where it is, so nothing inside the repository is known to
   * be outside every checkout.
   */
  unlocated?: boolean;
}

/** `dir` with its symlinks resolved, as far as it exists. */
function canonical(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved
      ? resolved
      : path.join(canonical(parent), path.basename(resolved));
  }
}

/** `<home>/.orca/logs/<hash of key>`: the log root that no repository holds. */
function outside(home: string, key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return path.join(home, ".orca", "logs", hash);
}

/**
 * Whether git could stage `target` as content of the worktree at `top`: it
 * lies under it, and not behind a `.git` entry, which git never tracks.
 */
function trackable(top: string, target: string): boolean {
  const relative = path.relative(top, target);
  // Outside is the parent segment itself: `..metadata` is a name like any other.
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    return false;
  return !relative
    .split(path.sep)
    .some((segment) => segment.toLowerCase() === ".git");
}

/**
 * The log root for `input`. Inside a repository it is
 * `<git-common-dir>/orca/logs`, unless a worktree could stage it: `git init
 * --separate-git-dir` can put the common directory inside the checkout,
 * where `git add -A` would pick the logs up. Then, and outside Git, it is
 * `<home>/.orca/logs/<hash>`, keyed by the common directory or by the
 * starting directory; so it is when git cannot locate every checkout. The
 * result is canonical, links resolved as far as the path exists, and was
 * checked as such: a destination a worktree could stage is never returned,
 * and when the fallback is one too this throws. Nothing is created here.
 */
export function resolveLogRoot(input: LogRootInput): string {
  const tops = (input.worktrees ?? []).map(canonical);
  const staged = (target: string) => tops.some((top) => trackable(top, target));
  // Outside Git the starting directory is no checkout, so nothing stages it.
  if (input.commonDir === undefined)
    return canonical(outside(input.home, canonical(input.cwd)));
  const commonDir = canonical(input.commonDir);
  // The whole of it, resolved: a link at `orca` or `orca/logs` can lead
  // back into a checkout as well as the common directory can.
  const root = canonical(path.join(commonDir, "orca", "logs"));
  if (!input.unlocated && !staged(root)) return root;
  const fallback = canonical(outside(input.home, commonDir));
  if (staged(fallback))
    throw new Error(
      `No place to record outside a checkout: ${root} and ${fallback} are both inside a worktree`,
    );
  return fallback;
}
