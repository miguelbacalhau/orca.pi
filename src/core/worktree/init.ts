import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../execution/api.ts";
import { withoutCredentials } from "../notice/api.ts";
import {
  createWorktree,
  DEFAULT_WORKTREE_KEY,
  git,
  listWorktrees,
  locateRepo,
  setSharedConfig,
} from "./git.ts";
import { slugForBranch } from "./porcelain.ts";

/** `git rev-parse --path-format` arrived in 2.31; it resolves the git dir without guessing. */
const MIN_GIT = [2, 31] as const;

/** Directory of the bare repository under the layout's root. */
const BARE_DIR = ".bare";
/** What the root's `.git` pointer file says. */
const POINTER = `gitdir: ./${BARE_DIR}\n`;
/** Top-level entries the conversion never moves and the cleanup never deletes. */
const ORCA_DIR = ".orca";

/** Everything the conversion needs to know about a conventional checkout. */
export interface CheckoutReport {
  /** The checkout's top level, which becomes the layout's root. */
  root: string;
  /** The branch checked out. */
  branch: string;
  /** Directory name of the default worktree: `slugForBranch(branch)`. */
  slug: string;
  /** The `.git` directory, a real directory at `root`. */
  gitDir: string;
  /**
   * Every untracked path relative to `root`, ignored files included on
   * purpose (the `.env`s and caches a fresh checkout would lose), `.orca/`
   * excluded. A nested repository is listed as its directory with a
   * trailing `/`, as `git ls-files --others` prints it.
   */
  untracked: string[];
  /** Top-level names of the tracked content at HEAD. */
  tracked: string[];
}

/** What `inspectCheckout` found at a cwd. */
export type CheckoutInspection =
  | { kind: "checkout"; report: CheckoutReport }
  /** A repository the conversion refuses, and why. */
  | { kind: "refused"; reason: string }
  /** No repository at all: the clone case. */
  | { kind: "none" };

/** What `convertToBare` verified once every step ran. */
export interface ConversionResult {
  root: string;
  commonDir: string;
  /** The default worktree's path. */
  worktree: string;
  slug: string;
  branch: string;
  /** How many untracked entries were moved into the worktree. */
  moved: number;
  /** Whether the worktree's tracked files match HEAD. */
  clean: boolean;
  /** Untracked entries that did not arrive under the worktree. */
  missing: string[];
}

/** Top-level entries left beside the layout after a conversion. */
export interface Leftovers {
  /** The old checkout's tracked content and the emptied parents of moved entries. */
  deletable: string[];
  /** Anything else: unknown to the report, so never deleted. */
  refused: string[];
}

/** What `cloneBare` produced. */
export interface CloneResult {
  root: string;
  commonDir: string;
  worktree: string;
  slug: string;
  branch: string;
}

/** `[major, minor]` of the git on PATH. */
async function gitVersion(exec: Exec, cwd: string): Promise<[number, number]> {
  const output = await git(exec, cwd, ["--version"]);
  const match = /(\d+)\.(\d+)/.exec(output);
  if (match === null) {
    throw new Error(`cannot parse git version from "${output}"`);
  }
  return [Number(match[1]), Number(match[2])];
}

/** NUL-separated output as a list, the trailing empty item dropped. */
function splitNul(output: string): string[] {
  return output.split("\0").filter((entry) => entry !== "");
}

/** A path's first segment, the top-level name it lives under. */
function topLevelName(relative: string): string {
  const [first] = relative.split("/");
  return first ?? relative;
}

/**
 * Reads everything the conversion needs from the checkout at `cwd` and
 * refuses what it cannot convert: no repository, already the bare layout,
 * a subdirectory rather than the top level (pi has no chdir, and the top
 * level's content is about to move), a detached HEAD, staged or unstaged
 * changes, other registered worktrees, submodules, or a git older than
 * 2.31. Untracked files do not block: they travel into the worktree.
 */
export async function inspectCheckout(
  exec: Exec,
  cwd: string,
): Promise<CheckoutInspection> {
  const probe = await exec.exec("git", ["rev-parse", "--git-dir"], { cwd });
  if (probe.code !== 0) return { kind: "none" };

  const location = await locateRepo(exec, cwd);
  if (location.kind !== "none") {
    return {
      kind: "refused",
      reason: "already a bare-repository worktree layout",
    };
  }

  const [major, minor] = await gitVersion(exec, cwd);
  if (major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1])) {
    return {
      kind: "refused",
      reason: `git ${major}.${minor} is older than ${MIN_GIT.join(".")}, which the conversion needs`,
    };
  }

  const bareProbe = await git(exec, cwd, ["rev-parse", "--is-bare-repository"]);
  if (bareProbe === "true") {
    return {
      kind: "refused",
      reason: "a bare repository without worktrees; add them by hand",
    };
  }
  const [toplevel, gitDir] = (
    await git(exec, cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-dir",
    ])
  ).split("\n");
  if (toplevel === undefined || gitDir === undefined) {
    return { kind: "refused", reason: "unexpected git rev-parse output" };
  }
  const root = fs.realpathSync(toplevel);
  if (fs.realpathSync(cwd) !== root) {
    return {
      kind: "refused",
      reason: `${cwd} is not the worktree's top level; run it from ${root}`,
    };
  }
  const expectedGitDir = path.join(root, ".git");
  if (
    fs.realpathSync(gitDir) !== expectedGitDir ||
    !fs.lstatSync(expectedGitDir).isDirectory()
  ) {
    return {
      kind: "refused",
      reason: `the repository is not a .git directory at ${root} (a linked worktree or a separate git dir)`,
    };
  }

  const head = await exec.exec(
    "git",
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    { cwd: root },
  );
  if (head.code !== 0) {
    return { kind: "refused", reason: "HEAD is detached; check out a branch" };
  }
  const branch = head.stdout.trim();

  const changes = await git(exec, root, [
    "status",
    "--porcelain",
    "--untracked-files=no",
  ]);
  if (changes !== "") {
    return {
      kind: "refused",
      reason:
        "the worktree has staged or unstaged changes; commit or stash them",
    };
  }

  const others = (await listWorktrees(exec, root)).filter(
    (entry) => fs.realpathSync(entry.path) !== root,
  );
  if (others.length > 0) {
    return {
      kind: "refused",
      reason: `other worktrees are registered (${others.map((entry) => entry.path).join(", ")}); remove them first`,
    };
  }

  if (fs.existsSync(path.join(root, ".gitmodules"))) {
    return {
      kind: "refused",
      reason:
        "the repository has submodules (.gitmodules), which the conversion does not carry",
    };
  }

  const untracked = splitNul(
    await git(exec, root, ["ls-files", "--others", "-z"]),
  ).filter((entry) => topLevelName(entry) !== ORCA_DIR);
  const tracked = splitNul(
    await git(exec, root, ["ls-tree", "--name-only", "-z", "HEAD"]),
  );

  return {
    kind: "checkout",
    report: {
      root,
      branch,
      slug: slugForBranch(branch),
      gitDir: expectedGitDir,
      untracked,
      tracked,
    },
  };
}

/** Wraps a failed step with the commands that undo what already ran. */
function failed(step: string, error: unknown, reversal: string[]): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `${step} failed: ${detail}\nTo reverse what was done so far, run from the root:\n${reversal
      .map((command) => `  ${command}`)
      .join("\n")}`,
  );
}

/**
 * Turns the checkout `report` describes into the bare layout, in an order
 * that is reversible by hand until the cleanup: `.git` becomes `.bare`,
 * `core.bare` is set, a `.git` pointer file is written, the branch is
 * checked out as `<root>/<slug>`, every untracked entry moves to the same
 * relative path under it, and the slug becomes the default worktree. The
 * old checkout's tracked files stay at the root, for the user to delete
 * (`leftovers` says which).
 * A failed step throws with the reversal commands in its message.
 */
export async function convertToBare(
  exec: Exec,
  report: CheckoutReport,
): Promise<ConversionResult> {
  const { root, branch, slug } = report;
  const commonDir = path.join(root, BARE_DIR);
  const worktree = path.join(root, slug);
  const pointer = path.join(root, ".git");
  // Newest first: each step prepends what undoes it.
  const reversal: string[] = [];
  const run = async <T>(step: string, action: () => Promise<T> | T) => {
    try {
      return await action();
    } catch (error) {
      throw failed(step, error, reversal);
    }
  };

  if (fs.existsSync(commonDir)) {
    throw new Error(`${commonDir} already exists`);
  }
  if (fs.existsSync(worktree)) {
    throw new Error(`${worktree} already exists`);
  }

  await run(`mv .git ${BARE_DIR}`, () =>
    fs.renameSync(report.gitDir, commonDir),
  );
  reversal.unshift(`mv ${BARE_DIR} .git`);

  await run("git config core.bare true", () =>
    setSharedConfig(exec, commonDir, "core.bare", "true"),
  );
  reversal.unshift("git config core.bare false");

  await run("write .git pointer", () => fs.writeFileSync(pointer, POINTER));
  reversal.unshift("rm .git");

  await run(`git worktree add ${slug} ${branch}`, () =>
    createWorktree(exec, commonDir, { path: worktree, branch }),
  );
  reversal.unshift(`rm -rf ${slug}`, "git worktree prune");

  const moved: string[] = [];
  for (const entry of report.untracked) {
    const relative = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    const from = path.join(root, relative);
    const to = path.join(worktree, relative);
    await run(`move ${relative} into ${slug}`, () => {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
      moved.push(relative);
    });
    if (moved.length === 1) {
      reversal.unshift(
        `mv ${slug}/<entry> <entry> for each moved entry (${slug}/ holds them at their original paths)`,
      );
    }
  }

  await run(`git config ${DEFAULT_WORKTREE_KEY} ${slug}`, () =>
    setSharedConfig(exec, commonDir, DEFAULT_WORKTREE_KEY, slug),
  );

  const status = await git(exec, worktree, [
    "status",
    "--porcelain",
    "--untracked-files=no",
  ]);
  const missing = report.untracked
    .map((entry) => (entry.endsWith("/") ? entry.slice(0, -1) : entry))
    .filter((entry) => !fs.existsSync(path.join(worktree, entry)));
  return {
    root,
    commonDir,
    worktree,
    slug,
    branch,
    moved: moved.length,
    clean: status === "",
    missing,
  };
}

/**
 * The top-level entries that remain beside `.bare`, `.git`, `.orca`, and
 * the worktree after a conversion, each classified: a top-level name of
 * tracked content at HEAD or the top-level parent of a moved entry is
 * deletable; anything else is refused. Nothing here deletes: the user does,
 * and is told to only where nothing is refused.
 */
export function leftovers(report: CheckoutReport): Leftovers {
  const keep = new Set([BARE_DIR, ".git", ORCA_DIR, report.slug]);
  const known = new Set([
    ...report.tracked.map(topLevelName),
    ...report.untracked.map(topLevelName),
  ]);
  const deletable: string[] = [];
  const refused: string[] = [];
  for (const name of fs.readdirSync(report.root).sort()) {
    if (keep.has(name)) continue;
    (known.has(name) ? deletable : refused).push(name);
  }
  return { deletable, refused };
}

/** Most paths `unmatched` names: whoever reads them needs to know that some are, not all. */
const UNMATCHED_SHOWN = 10;

/**
 * The paths under the top-level `names` of `root` that `worktree` does not
 * hold as they are there: missing, of another kind, with other content, or
 * a file that may be run in one and not in the other.
 * Looked at all the way down, since a file written into a tracked directory
 * is in no worktree. None means that deleting those names loses nothing.
 */
export function unmatched(
  root: string,
  worktree: string,
  names: readonly string[],
): string[] {
  const found: string[] = [];
  const same = (relative: string): boolean => {
    const here = fs.lstatSync(path.join(root, relative));
    const there = fs.lstatSync(path.join(worktree, relative), {
      throwIfNoEntry: false,
    });
    if (!there) return false;
    if (here.isSymbolicLink())
      return (
        there.isSymbolicLink() &&
        fs.readlinkSync(path.join(root, relative)) ===
          fs.readlinkSync(path.join(worktree, relative))
      );
    if (here.isDirectory()) return there.isDirectory();
    return (
      here.isFile() &&
      there.isFile() &&
      // What git keeps of a mode: whether its owner may run it.
      (here.mode & 0o100) === (there.mode & 0o100) &&
      here.size === there.size &&
      fs
        .readFileSync(path.join(root, relative))
        .equals(fs.readFileSync(path.join(worktree, relative)))
    );
  };
  const walk = (relative: string) => {
    if (found.length >= UNMATCHED_SHOWN) return;
    if (!same(relative)) {
      found.push(relative);
      return;
    }
    const at = path.join(root, relative);
    if (fs.lstatSync(at).isDirectory())
      for (const name of fs.readdirSync(at).sort())
        walk(path.join(relative, name));
  };
  for (const name of names) walk(name);
  return found;
}

/** The repository name a clone URL implies: its last path segment without `.git`. */
export function repositoryNameFromUrl(url: string): string {
  const trimmed = url.replace(/\/+$/, "");
  const last = trimmed.split(/[/:]/).at(-1) ?? "";
  const name = last.replace(/\.git$/, "");
  if (name === "" || name === "." || name === "..") {
    throw new Error(`cannot derive a repository name from "${url}"`);
  }
  return name;
}

/** Where `cloneBare` puts the layout: `target` when given, else `<cwd>/<name from url>`. */
export function cloneTarget(cwd: string, url: string, target?: string): string {
  return path.resolve(cwd, target ?? repositoryNameFromUrl(url));
}

/**
 * Clones `url` into the bare layout at `root`, which must not exist: the
 * repository at `<root>/.bare`, the `.git` pointer file, a fetch refspec (a
 * bare clone gets none), a fetch, and a worktree for the remote's default
 * branch, which becomes the default worktree.
 */
export async function cloneBare(
  exec: Exec,
  url: string,
  root: string,
): Promise<CloneResult> {
  if (fs.existsSync(root)) {
    throw new Error(`${root} already exists`);
  }
  const commonDir = path.join(root, BARE_DIR);
  const reversal = [`rm -rf ${root}`];
  const run = async <T>(step: string, action: () => Promise<T> | T) => {
    try {
      return await action();
    } catch (error) {
      throw failed(step, error, reversal);
    }
  };

  fs.mkdirSync(root, { recursive: true });
  await run(`git clone --bare ${withoutCredentials(url)}`, () =>
    git(exec, root, ["clone", "--bare", url, commonDir]),
  );
  await run("write .git pointer", () =>
    fs.writeFileSync(path.join(root, ".git"), POINTER),
  );
  await run("git config remote.origin.fetch", () =>
    setSharedConfig(
      exec,
      commonDir,
      "remote.origin.fetch",
      "+refs/heads/*:refs/remotes/origin/*",
    ),
  );
  await run("git fetch origin", () =>
    git(exec, commonDir, ["fetch", "origin"]),
  );
  const branch = await run("resolve the default branch", () =>
    git(exec, commonDir, ["symbolic-ref", "--short", "HEAD"]),
  );
  const slug = slugForBranch(branch);
  const worktree = path.join(root, slug);
  await run(`git worktree add ${slug} ${branch}`, () =>
    createWorktree(exec, commonDir, { path: worktree, branch }),
  );
  await run(`git config ${DEFAULT_WORKTREE_KEY} ${slug}`, () =>
    setSharedConfig(exec, commonDir, DEFAULT_WORKTREE_KEY, slug),
  );
  return { root, commonDir, worktree, slug, branch };
}
