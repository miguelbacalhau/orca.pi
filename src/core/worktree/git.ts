import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../execution/api.ts";
import { withoutCredentials } from "../notice/api.ts";
import { reserveUnoccupiedTarget } from "./access.ts";
import { parseWorktreeList, slugForBranch } from "./porcelain.ts";
import { isScratchName } from "./scratch.ts";
import type {
  CommitOptions,
  CommitResult,
  MergeResult,
  RepoLocation,
  WorktreeEntry,
  WorktreeSnapshot,
} from "./types.ts";

/** Config key holding the default worktree's name, in the bare repo's shared config. */
export const DEFAULT_WORKTREE_KEY = "orca.defaultWorktree";
/** Config key (boolean) gating the startup switch; unset means on. */
export const AUTO_SWITCH_KEY = "orca.worktree.autoSwitch";

/** `git config --get` exits 1 for an unset key; anything higher is a real failure. */
const CONFIG_UNSET = 1;

export class GitError extends Error {
  constructor(args: string[], result: { stderr: string; code: number }) {
    const detail = result.stderr.trim();
    // An address in the arguments or in what git printed may hold a password.
    super(
      withoutCredentials(
        `git ${args.join(" ")} failed (exit ${result.code})${detail === "" ? "" : `: ${detail}`}`,
      ),
    );
    this.name = "GitError";
  }
}

/** Runs git and returns trimmed stdout; throws on a non-zero exit. */
export async function git(
  exec: Exec,
  cwd: string,
  args: string[],
): Promise<string> {
  const result = await exec.exec("git", args, { cwd });
  if (result.code !== 0) {
    throw new GitError(args, result);
  }
  return result.stdout.trim();
}

/**
 * Makes git fsync everything it writes before it exits. Every worktree
 * registration change carries it, because a run's retained checkouts and
 * refs must survive the durability boundary its journal records.
 */
export const DURABLE_ARGS = [
  "-c",
  "core.fsync=all",
  "-c",
  "core.fsyncMethod=fsync",
];

/** `git` with `DURABLE_ARGS`; a failure names `args` without them. */
export async function durableGit(
  exec: Exec,
  cwd: string,
  args: string[],
): Promise<string> {
  const result = await exec.exec("git", [...DURABLE_ARGS, ...args], { cwd });
  if (result.code !== 0) {
    throw new GitError(args, result);
  }
  return result.stdout.trim();
}

// Git can enumerate another worktree before its commondir file is
// initialized, so registry reads and changes are serialized per repository
// within this process.
const worktreeOperations = new Map<string, Promise<unknown>>();

/** One `git worktree` subcommand run in `commonDir`, after every earlier one on that repository. */
async function worktreeCommand(
  exec: Exec,
  commonDir: string,
  args: string[],
  durable: boolean,
): Promise<string> {
  let repository = path.resolve(commonDir);
  try {
    repository = fs.realpathSync(repository);
  } catch {
    // Not on disk (a stubbed exec in tests): the resolved path keys it.
  }
  const previous = worktreeOperations.get(repository) ?? Promise.resolve();
  const operation = previous
    .catch(() => undefined)
    .then(() =>
      durable
        ? durableGit(exec, commonDir, ["worktree", ...args])
        : git(exec, commonDir, ["worktree", ...args]),
    );
  worktreeOperations.set(repository, operation);
  try {
    return await operation;
  } finally {
    if (worktreeOperations.get(repository) === operation)
      worktreeOperations.delete(repository);
  }
}

/** What a new checkout holds: a detached commit, a new branch, or an existing branch. */
export type WorktreeCheckout =
  | { path: string; detach: true; commit: string }
  | { path: string; newBranch: string; commit?: string }
  | { path: string; branch: string };

/**
 * Registers a checkout at `checkout.path`: detached at a commit, on a new
 * branch created from `commit` (the repository's HEAD when omitted), or on
 * an existing branch. Durable and serialized with every other registry
 * change on the repository. Takes no reservation: `addWorktree` is the
 * interactive path that does.
 */
export async function createWorktree(
  exec: Exec,
  commonDir: string,
  checkout: WorktreeCheckout,
): Promise<void> {
  const args =
    "detach" in checkout
      ? ["add", "--detach", checkout.path, checkout.commit]
      : "newBranch" in checkout
        ? [
            "add",
            "-b",
            checkout.newBranch,
            checkout.path,
            ...(checkout.commit === undefined ? [] : [checkout.commit]),
          ]
        : ["add", checkout.path, checkout.branch];
  await worktreeCommand(exec, commonDir, args, true);
}

/** Drops registrations whose directories are gone. */
export async function pruneWorktrees(
  exec: Exec,
  commonDir: string,
): Promise<void> {
  await worktreeCommand(exec, commonDir, ["prune"], true);
}

/** The paths with unresolved conflicts in the checkout at `cwd`. */
export async function conflictedPaths(
  exec: Exec,
  cwd: string,
): Promise<string[]> {
  const output = await git(exec, cwd, [
    "diff",
    "--name-only",
    "--diff-filter=U",
  ]);
  return output === "" ? [] : output.split("\n");
}

/** The shared config file every worktree of a bare repo reads. */
function sharedConfigFile(commonDir: string): string {
  return path.join(commonDir, "config");
}

/** A value from the shared config, or undefined when the key is unset. */
export async function getSharedConfig(
  exec: Exec,
  commonDir: string,
  key: string,
): Promise<string | undefined> {
  const args = ["config", "--file", sharedConfigFile(commonDir), "--get", key];
  const result = await exec.exec("git", args, { cwd: commonDir });
  if (result.code === 0) return result.stdout.trim();
  if (result.code === CONFIG_UNSET) return undefined;
  throw new GitError(args, result);
}

export async function setSharedConfig(
  exec: Exec,
  commonDir: string,
  key: string,
  value: string,
): Promise<void> {
  await git(exec, commonDir, [
    "config",
    "--file",
    sharedConfigFile(commonDir),
    key,
    value,
  ]);
}

/** Git's own boolean spelling: `true`/`yes`/`on`/`1` are true, everything else false. */
function gitBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ["true", "yes", "on", "1"].includes(value.trim().toLowerCase());
}

/**
 * The last value of each of `keys` in the shared config, in one read; a key
 * that is unset is left out. Git spells a key's section and variable in
 * lower case, so `keys` must be.
 */
async function sharedConfigValues(
  exec: Exec,
  commonDir: string,
  keys: string[],
): Promise<Map<string, string>> {
  const pattern = `^(${keys.map((key) => key.replaceAll(".", "\\.")).join("|")})$`;
  const args = [
    "config",
    "--file",
    sharedConfigFile(commonDir),
    "-z",
    "--get-regexp",
    pattern,
  ];
  const result = await exec.exec("git", args, { cwd: commonDir });
  if (result.code === CONFIG_UNSET) return new Map();
  if (result.code !== 0) throw new GitError(args, result);
  const values = new Map<string, string>();
  // Each entry is `key\nvalue\0`, or the key alone for one without a value.
  for (const entry of result.stdout.split("\0").filter(Boolean)) {
    const end = entry.indexOf("\n");
    if (end < 0) values.set(entry, "");
    else values.set(entry.slice(0, end), entry.slice(end + 1).trim());
  }
  return values;
}

/**
 * Locates `cwd` in a bare-repo layout with one `git rev-parse` plus one read
 * of the shared config. A worktree of an ordinary repository is not a
 * bare-repo worktree: its common dir is a `.git` directory with
 * `core.bare = false`, and this module leaves such repositories alone. A
 * repository that splits config per worktree (`extensions.worktreeConfig`)
 * breaks the shared-config assumption the default lives on, so it is
 * refused too.
 */
export async function locateRepo(
  exec: Exec,
  cwd: string,
): Promise<RepoLocation> {
  // The top level is asked last: outside a work tree git fails on it, having
  // answered the two before, which is all a root needs.
  const probeArgs = [
    "rev-parse",
    "--git-common-dir",
    "--is-bare-repository",
    "--show-toplevel",
  ];
  const probe = await exec.exec("git", probeArgs, { cwd });
  // A path may hold a newline, and the top level is all that follows the
  // first two answers.
  const [commonDirLine, isBareLine, ...rest] = probe.stdout.trim().split("\n");
  const toplevel = rest.join("\n").trim();
  if (
    probe.code !== 0 &&
    (commonDirLine === undefined || isBareLine === undefined)
  ) {
    return {
      kind: "none",
      reason: "not inside a git repository",
      convertible: false,
    };
  }
  if (commonDirLine === undefined || isBareLine === undefined) {
    return {
      kind: "none",
      reason: "unexpected git rev-parse output",
      convertible: false,
    };
  }
  const commonDir = path.resolve(cwd, commonDirLine);
  const root = path.dirname(commonDir);

  const config = await sharedConfigValues(exec, commonDir, [
    "core.bare",
    "extensions.worktreeconfig",
  ]);
  const bare = gitBoolean(config.get("core.bare"), false);
  if (!bare) {
    return {
      kind: "none",
      reason:
        "not a bare-repository worktree layout; run /worktree init to convert it",
      convertible: true,
    };
  }
  if (gitBoolean(config.get("extensions.worktreeconfig"), false)) {
    return {
      kind: "none",
      reason:
        "extensions.worktreeConfig is enabled, so worktrees do not share one config",
      convertible: false,
    };
  }

  if (isBareLine === "true") {
    return { kind: "root", commonDir, root };
  }
  if (probe.code !== 0 || !toplevel)
    throw new GitError(["rev-parse", "--show-toplevel"], probe);
  return { kind: "worktree", commonDir, root, toplevel };
}

function samePath(a: string, b: string): boolean {
  const real = (target: string) => {
    try {
      return fs.realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  };
  return real(a) === real(b);
}

/** A repository as its recordings need it located, whatever its layout. */
export interface GitDirectories {
  /** The absolute Git common directory, shared by every worktree. */
  commonDir: string;
  /** The top level of every worktree, the one `cwd` is in included. */
  worktrees: string[];
  /**
   * Git could not say where the main checkout is: `git worktree list` names
   * a `--separate-git-dir` checkout by its git directory, and nothing in
   * that directory points back at the checkout. `worktrees` is then
   * incomplete from every worktree but that one.
   */
  unlocated: boolean;
}

/**
 * The common directory and the worktrees of the repository `cwd` is in, or
 * undefined outside one. Any layout: an ordinary clone, a linked worktree,
 * the bare layout, a `--separate-git-dir` checkout. `git worktree list`
 * names such a checkout by its git directory, so the top level of `cwd` is
 * asked for as well, and the result says the main checkout is `unlocated`:
 * a linked worktree of it cannot find it at all.
 */
export async function gitDirectories(
  exec: Exec,
  cwd: string,
): Promise<GitDirectories | undefined> {
  const probe = await exec.exec("git", ["rev-parse", "--git-common-dir"], {
    cwd,
  });
  const line = probe.stdout.trim().split("\n")[0];
  if (probe.code !== 0 || line === undefined || line === "") return undefined;
  const commonDir = path.resolve(cwd, line);
  const worktrees = new Set<string>();
  const top = await exec.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
  // Fails at a bare root, which is no checkout.
  if (top.code === 0 && top.stdout.trim() !== "")
    worktrees.add(path.resolve(cwd, top.stdout.trim()));
  const listed = await exec.exec("git", ["worktree", "list", "--porcelain"], {
    cwd,
  });
  // A list that cannot be read locates nothing.
  let unlocated = listed.code !== 0;
  if (listed.code === 0)
    for (const entry of parseWorktreeList(listed.stdout)) {
      // The git directory of a `--separate-git-dir` checkout, listed in
      // its place: no checkout is its own common directory.
      // (A bare repository's own entry never gets here: the parser drops it.)
      if (samePath(entry.path, commonDir)) {
        unlocated = true;
        continue;
      }
      worktrees.add(entry.path);
    }
  return { commonDir, worktrees: [...worktrees], unlocated };
}

/** Every registered checkout of the repository, bare entry excluded. */
export async function listWorktrees(
  exec: Exec,
  commonDir: string,
): Promise<WorktreeEntry[]> {
  const output = await worktreeCommand(
    exec,
    commonDir,
    ["list", "--porcelain"],
    false,
  );
  return parseWorktreeList(output);
}

/**
 * The full read model for the repository `cwd` is in, or undefined outside a
 * bare-repo layout (`location` skips detection when the caller has it).
 * `active` is the checkout containing the cwd; `default`
 * resolves the configured name against the registered entries, so a stale
 * name (its worktree removed) reads as no default. Orca's temporary
 * checkouts are kept apart from the entries, in `scratch`.
 */
export async function readSnapshot(
  exec: Exec,
  cwd: string,
  location?: RepoLocation,
): Promise<WorktreeSnapshot | undefined> {
  const where = location ?? (await locateRepo(exec, cwd));
  if (where.kind === "none") return undefined;

  const registered = await listWorktrees(exec, where.commonDir);
  const entries = registered.filter((entry) => !isScratchName(entry.name));
  const defaultName = await getSharedConfig(
    exec,
    where.commonDir,
    DEFAULT_WORKTREE_KEY,
  );
  return {
    root: where.root,
    commonDir: where.commonDir,
    active: where.kind === "worktree" ? where.toplevel : undefined,
    default: entries.find((entry) => entry.name === defaultName)?.path,
    entries,
    scratch: registered.filter((entry) => isScratchName(entry.name)),
  };
}

/** Whether the startup switch is enabled (`orca.worktree.autoSwitch`, default on). */
export async function autoSwitchEnabled(
  exec: Exec,
  commonDir: string,
): Promise<boolean> {
  return gitBoolean(
    await getSharedConfig(exec, commonDir, AUTO_SWITCH_KEY),
    true,
  );
}

export async function setDefaultWorktree(
  exec: Exec,
  commonDir: string,
  name: string,
): Promise<void> {
  await setSharedConfig(exec, commonDir, DEFAULT_WORKTREE_KEY, name);
}

/** Leaves the repository with no default worktree; already none is not an error. */
export async function clearDefaultWorktree(
  exec: Exec,
  commonDir: string,
): Promise<void> {
  const args = [
    "config",
    "--file",
    sharedConfigFile(commonDir),
    "--unset",
    DEFAULT_WORKTREE_KEY,
  ];
  const result = await exec.exec("git", args, { cwd: commonDir });
  // 5: the key was not set.
  if (result.code !== 0 && result.code !== 5) throw new GitError(args, result);
}

async function branchExists(
  exec: Exec,
  commonDir: string,
  branch: string,
): Promise<boolean> {
  const result = await exec.exec(
    "git",
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    { cwd: commonDir },
  );
  return result.code === 0;
}

/**
 * Adds a checkout for `branch` directly under the root, named after the
 * branch with `/` replaced by `-`. A branch that already exists is checked
 * out as is (so `from` is rejected for it); otherwise it is created, from
 * `from` when given and from HEAD of the bare repo otherwise.
 */
export async function addWorktree(
  exec: Exec,
  snapshot: Pick<WorktreeSnapshot, "root" | "commonDir">,
  branch: string,
  from?: string,
): Promise<WorktreeEntry> {
  const access = reserveUnoccupiedTarget(
    snapshot.commonDir,
    `refs/heads/${branch}`,
  );
  try {
    return await addWorktreeWithAccess(exec, snapshot, branch, from);
  } finally {
    access.release();
  }
}

async function addWorktreeWithAccess(
  exec: Exec,
  snapshot: Pick<WorktreeSnapshot, "root" | "commonDir">,
  branch: string,
  from?: string,
): Promise<WorktreeEntry> {
  const target = path.join(snapshot.root, slugForBranch(branch));
  const exists = await branchExists(exec, snapshot.commonDir, branch);
  if (exists && from !== undefined) {
    throw new Error(
      `branch "${branch}" already exists; drop "from ${from}" to check it out`,
    );
  }
  await createWorktree(
    exec,
    snapshot.commonDir,
    exists
      ? { path: target, branch }
      : { path: target, newBranch: branch, commit: from },
  );
  const entries = await listWorktrees(exec, snapshot.commonDir);
  const added = entries.find((entry) => entry.name === path.basename(target));
  if (added === undefined) {
    throw new Error(`git added ${target} but does not list it as a worktree`);
  }
  return added;
}

/**
 * The paths in the checkout at `worktreePath` that are changed, staged or
 * untracked, as `git status` names them; none when it is clean.
 */
export async function pendingChanges(
  exec: Exec,
  worktreePath: string,
): Promise<string[]> {
  const status = await git(exec, worktreePath, ["status", "--porcelain"]);
  return status
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.replace(/^\s*\S{1,2}\s+/, ""));
}

/** What a repository of a checkout's own holds that is nowhere else. */
export interface HeldSubmodule {
  /** The submodule's name, with those it lies in before it. */
  name: string;
  /** Its git directory, where a command reaches it whether it is checked out or not. */
  gitDir: string;
  /** A commit on a branch or at its `HEAD` that no remote of it has. */
  commits: boolean;
  stash: boolean;
  /** Commits the checkout's own history points at that no remote of it has. */
  missing: string[];
}

/**
 * The repositories of its own (submodules, at any depth) that the checkout
 * at `worktreePath` keeps under its git directory and that hold what only
 * they hold: a commit on a branch or at their `HEAD` that no remote of
 * theirs has, or a stash. Removing the checkout removes them, checked out
 * or deinitialized, and so the only copy. With `range`, the commits of the
 * submodules that the checkout's commits in it, and its index, point at
 * count too: one that is here and on no remote is `missing`, wherever the
 * submodule stands now. No reflog is read: what was amended away is not
 * owed. One that does not say counts as holding commits.
 */
export async function unpushedSubmodules(
  exec: Exec,
  worktreePath: string,
  range?: string,
): Promise<HeldSubmodule[]> {
  const modules = await git(exec, worktreePath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "modules",
  ]);
  /** Every git directory under `dir`: a name may have a slash, and each has its own `modules`. */
  const under = (dir: string, prefix: string): [string, string][] => {
    let names: string[];
    try {
      names = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    return names.flatMap((one): [string, string][] => {
      const here = path.join(dir, one);
      const name = `${prefix}${one}`;
      return fs.existsSync(path.join(here, "HEAD"))
        ? [[name, here], ...under(path.join(here, "modules"), `${name}/`)]
        : under(here, `${name}/`);
    });
  };
  const repos = under(modules, "");
  if (repos.length === 0) return [];
  const inside = (gitDir: string, args: string[]) =>
    exec.exec("git", [`--git-dir=${gitDir}`, ...args], { cwd: worktreePath });
  // Which commit of which submodule the checkout's own commits name.
  const pointed = new Map<string, Set<string>>();
  if (range !== undefined) {
    const names = new Map(
      (
        await exec.exec(
          "git",
          [
            "config",
            "-f",
            ".gitmodules",
            "--get-regexp",
            "^submodule\\..*\\.path$",
          ],
          { cwd: worktreePath },
        )
      ).stdout
        .split("\n")
        .map((line) => /^submodule\.(.+)\.path (.+)$/.exec(line))
        .flatMap((match) => (match ? [[match[2], match[1]] as const] : [])),
    );
    const note = (file: string, commit: string) => {
      const name = names.get(file) ?? file;
      pointed.set(name, (pointed.get(name) ?? new Set()).add(commit));
    };
    const history = await git(exec, worktreePath, [
      "log",
      "--first-parent",
      "-m",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      // Whatever the repository says to pass over in a status.
      "--ignore-submodules=none",
      "--format=",
      range,
    ]);
    for (const line of history.split("\n")) {
      const match = /^:\d{6} 160000 [0-9a-f]+ ([0-9a-f]+) \S+\t(.+)$/.exec(
        line,
      );
      if (match) note(match[2], match[1]);
    }
    const index = await git(exec, worktreePath, ["ls-files", "--stage"]);
    for (const line of index.split("\n")) {
      const match = /^160000 ([0-9a-f]+) \d\t(.+)$/.exec(line);
      if (match) note(match[2], match[1]);
    }
  }
  const held: HeldSubmodule[] = [];
  for (const [name, gitDir] of repos) {
    const only = await inside(gitDir, [
      "log",
      "--format=%H",
      "-1",
      "HEAD",
      "--branches",
      "--not",
      "--remotes",
    ]);
    const stash = await inside(gitDir, [
      "rev-parse",
      "-q",
      "--verify",
      "refs/stash",
    ]);
    const missing: string[] = [];
    for (const commit of pointed.get(name) ?? []) {
      // One that is not here is not lost with it.
      const here = await inside(gitDir, [
        "cat-file",
        "-e",
        `${commit}^{commit}`,
      ]);
      if (here.code !== 0) continue;
      const remote = await inside(gitDir, [
        "branch",
        "-r",
        "--contains",
        commit,
      ]);
      if (remote.code !== 0 || remote.stdout.trim() === "")
        missing.push(commit);
    }
    const one = {
      name,
      gitDir,
      commits: only.code !== 0 || only.stdout.trim() !== "",
      stash: stash.code === 0,
      missing,
    };
    if (one.commits || one.stash || missing.length) held.push(one);
  }
  return held;
}

/**
 * `git worktree remove`; `force` discards a dirty tree. Durable and
 * serialized like `createWorktree`.
 */
export async function removeWorktree(
  exec: Exec,
  commonDir: string,
  worktreePath: string,
  opts: { force?: boolean | "locked" } = {},
): Promise<void> {
  // Twice forced, git removes a locked worktree too: what a `worktree add`
  // killed during its checkout leaves registered.
  const force =
    opts.force === "locked"
      ? ["--force", "--force"]
      : opts.force
        ? ["--force"]
        : [];
  await worktreeCommand(
    exec,
    commonDir,
    ["remove", ...force, worktreePath],
    true,
  );
}

/**
 * `git merge --no-ff <branch>` inside the checkout at `targetPath`, the shape
 * of every merge commit already in this repository's history. A conflict is a
 * result, not an error: the merge stays in progress so whoever owns that
 * checkout can resolve it. Any other failure (a dirty target, an unknown
 * branch) throws with git's own message.
 */
export async function merge(
  exec: Exec,
  targetPath: string,
  branch: string,
): Promise<MergeResult> {
  const args = ["merge", "--no-ff", "--no-edit", branch];
  const result = await exec.exec("git", args, { cwd: targetPath });
  if (result.code === 0) {
    if (/Already up to date/i.test(result.stdout)) {
      return { status: "up-to-date" };
    }
    const sha = await git(exec, targetPath, ["rev-parse", "HEAD"]);
    return { status: "merged", sha };
  }
  const conflicts = await conflictedPaths(exec, targetPath);
  if (conflicts.length > 0) {
    return { status: "conflict", conflicts };
  }
  throw new GitError(args, result);
}

/** These operate on the caller's index, with hooks enabled. */
export async function stageAll(
  exec: Exec,
  cwd: string,
  durable = false,
): Promise<void> {
  await (durable ? durableGit : git)(exec, cwd, ["add", "-A"]);
}
export async function commitIndex(
  exec: Exec,
  cwd: string,
  message: string,
  durable = false,
): Promise<void> {
  await (durable ? durableGit : git)(exec, cwd, ["commit", "-m", message]);
}

/** Stages everything when `all`, then commits with `message`. */
export async function commit(
  exec: Exec,
  cwd: string,
  message: string,
  opts: CommitOptions = {},
): Promise<CommitResult> {
  if (opts.all) await stageAll(exec, cwd);
  await commitIndex(exec, cwd, message);
  const sha = await git(exec, cwd, ["rev-parse", "HEAD"]);
  return { sha };
}

/** What a commit of the checkout at `cwd` would be made on and of, as it is now. */
export interface Pending {
  /** The branch it is on, or "" on none. */
  branch: string;
  /** The commit it is on, or "" before the first. */
  tip: string;
  /**
   * A digest of what would be committed: the index when `staged`, else the
   * index, every unstaged change and every untracked file (by size, mode
   * and time of change, never by content, which may be large), over the
   * whole checkout wherever in it `cwd` is.
   */
  changes: string;
}

/** `pending` of the checkout at `cwd`: taken twice, it says whether a commit is still of the same. */
export async function pending(
  exec: Exec,
  cwd: string,
  staged: boolean,
): Promise<Pending> {
  const quiet = async (args: string[]) => {
    const result = await exec.exec("git", args, { cwd });
    return result.code === 0 ? result.stdout.trim() : "";
  };
  // From the top, as the commit is: in a directory below it git lists that
  // directory alone.
  const root = await git(exec, cwd, ["rev-parse", "--show-toplevel"]);
  const hash = createHash("sha256");
  hash.update(await git(exec, root, ["ls-files", "--stage", "-z"]));
  if (!staged) {
    hash.update(
      await git(exec, root, [
        "diff",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
      ]),
    );
    const others = await git(exec, root, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    for (const name of others.split("\0").filter(Boolean)) {
      const stat = fs.lstatSync(path.join(root, name), {
        throwIfNoEntry: false,
      });
      hash.update(
        JSON.stringify([name, stat?.size, stat?.mtimeMs, stat?.mode]),
      );
    }
  }
  return {
    branch: await quiet(["symbolic-ref", "-q", "--short", "HEAD"]),
    tip: await quiet(["rev-parse", "-q", "--verify", "HEAD"]),
    changes: hash.digest("hex"),
  };
}

/** Paths with staged changes in the checkout at `cwd`. */
export async function stagedFiles(exec: Exec, cwd: string): Promise<string[]> {
  const output = await git(exec, cwd, ["diff", "--cached", "--name-only"]);
  return output === "" ? [] : output.split("\n");
}
