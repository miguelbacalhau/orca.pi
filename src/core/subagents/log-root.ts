/**
 * Where a repository's recordings go: one directory shared by every session
 * and child that works on it, in whichever worktree. It is beside Pi's own
 * sessions, `<agent dir>/sessions/orca/<name>`, so whoever reads sessions
 * finds both in one place and no checkout ever holds a log. The repository
 * remembers the name in its Git common directory, which every worktree
 * shares and which keeps it wherever the repository is moved to.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** What the log root is resolved from; the session layer reads it off git. */
export interface LogRootInput {
  /** The directory the session started in. */
  cwd: string;
  /** The user's home directory. */
  home: string;
  /** Pi's agent directory, whose `sessions` the recordings go beside. */
  agentDir: string;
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

/**
 * `dir` with its symlinks resolved, as far as it exists, and spelled as the
 * file system has it: where case does not tell two names apart, a path
 * given in another spelling is inside a checkout all the same.
 */
function canonical(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync.native(resolved);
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
 * Whether git could stage `target`, or what is written into it, as content
 * of the worktree at `top`: it is that directory or lies under it, and not
 * behind a `.git` entry, which git never tracks.
 */
function trackable(top: string, target: string): boolean {
  const relative = path.relative(top, target);
  // The top itself is where its files would be written.
  if (relative === "") return true;
  // Outside is the parent segment itself: `..metadata` is a name like any other.
  if (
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
 * The file in which a repository remembers the name of its log root, under
 * `<git-common-dir>/orca`.
 */
const NAME_FILE = "log-root";

/** A name of ours, and nothing that leads anywhere: one plain directory name. */
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N}._-]*$/u;

/** The longest name of a file, in bytes of UTF-8, that every file system of ours takes. */
const NAME_BYTES = 255;

/** How much of what a repository is called goes into its name, in bytes of UTF-8. */
const CALLED_BYTES = 128;

/** Whether `name` is one plain directory name, and of a length that can be one. */
function plain(name: string): boolean {
  return (
    NAME.test(name) &&
    !name.endsWith(".") &&
    Buffer.byteLength(name, "utf8") <= NAME_BYTES
  );
}

/** The start of `text` that fits `limit` bytes of UTF-8, with no character cut in two. */
function clip(text: string, limit: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let end = limit;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/**
 * What the repository whose Git directory is `dir` is called: the directory
 * that holds `.git` or `.bare`, a bare `foo.git` without its ending, and else
 * the directory itself.
 */
export function repositoryName(dir: string): string {
  const base = path.basename(dir);
  return base === ".git" || base === ".bare"
    ? path.basename(path.dirname(dir))
    : base.replace(/\.git$/, "");
}

/**
 * The name of a log root for what is at `dir`, ending in `id`: what
 * `repositoryName` calls it, as far as that is a plain directory name. It
 * is always one that `plain` takes, since what is given is read again.
 */
function nameOf(dir: string, id: string): string {
  const safe = repositoryName(dir)
    .replace(/[^\p{L}\p{N}._-]/gu, "_")
    .replace(/^[.-]+/, "");
  const name = `${clip(safe, CALLED_BYTES)}-${id}`;
  return plain(name) ? name : `repository-${id}`;
}

/** The name of whatever is at `dir` and remembers none: the same for as long as it stays there. */
function derivedName(dir: string): string {
  return nameOf(
    dir,
    createHash("sha256").update(dir).digest("hex").slice(0, 12),
  );
}

/**
 * The name `file` holds: undefined when there is no file, and null when what
 * is there is not a name. Anyone may have written it, so only a single plain
 * directory name is one.
 */
function readName(file: string): string | null | undefined {
  let text: string;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024) return null;
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? undefined
      : null;
  }
  const name = text.replace(/\r?\n$/, "");
  return plain(name) ? name : null;
}

/**
 * The name the repository with the common directory `commonDir` remembers in
 * `file`, given now when it has none: what it is called and a few random
 * characters, which no directory in `taken` has yet. The file appears whole
 * or not at all, so of two sessions that start at once one gives the name
 * and the other reads it. Undefined when none can be remembered: the file
 * holds something else, which is left as it is, or cannot be written.
 */
function rememberedName(
  commonDir: string,
  file: string,
  taken: string,
): string | undefined {
  const known = readName(file);
  if (known !== undefined) return known ?? undefined;
  const dir = path.dirname(file);
  let temporary: string | undefined;
  try {
    // A common directory that is not there remembers nothing.
    if (!fs.statSync(commonDir).isDirectory()) return undefined;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let name: string;
    do name = nameOf(commonDir, randomBytes(3).toString("hex"));
    while (fs.existsSync(path.join(taken, name)));
    temporary = path.join(
      dir,
      `${NAME_FILE}.${randomBytes(6).toString("hex")}`,
    );
    fs.writeFileSync(temporary, `${name}\n`, { flag: "wx", mode: 0o600 });
    // A link is made only where nothing is, and with all of the content.
    fs.linkSync(temporary, file);
    return name;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
    // Another session of the repository was as fast: its name it is.
    return readName(file) ?? undefined;
  } finally {
    if (temporary !== undefined) fs.rmSync(temporary, { force: true });
  }
}

/** The tops of the worktrees of `input`, and whether one of them could stage a path. */
function checkouts(
  input: Pick<LogRootInput, "worktrees">,
): (target: string) => boolean {
  const tops = (input.worktrees ?? []).map(canonical);
  return (target) => tops.some((top) => trackable(top, target));
}

/**
 * The place a repository has for itself outside every checkout:
 * `<git-common-dir>/orca/logs`, unless a worktree could stage it: `git init
 * --separate-git-dir` can put the common directory inside the checkout,
 * where `git add -A` would pick up what is there. Then, and outside Git, it
 * is `<home>/.orca/logs/<hash>`, keyed by the common directory or by the
 * starting directory; so it is when git cannot locate every checkout. It is
 * where the recordings go when Pi's agent directory is inside a checkout,
 * and it names the repository for whatever is kept under the home by it.
 * Canonical and checked like the log root; throws when both are places a
 * worktree could stage. Nothing is created here.
 */
export function repositoryPlace(input: Omit<LogRootInput, "agentDir">): string {
  const staged = checkouts(input);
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

/**
 * The log root for `input`: `<agent dir>/sessions/orca/<name>`, a level
 * deeper than Pi lists for `/resume`, so no recording is offered as a
 * session. Inside a repository the name is what it is called and a short
 * id, kept in `<git-common-dir>/orca/log-root` and given at the first use:
 * a repository that is moved or renamed, or whose `.git` becomes `.bare`,
 * keeps its recordings together. Where a worktree could stage that file,
 * where git cannot locate every checkout, and outside Git, nothing is
 * written and the id is a hash of the common directory or of the starting
 * directory. The result is canonical, links resolved as far as the path
 * exists, and was checked as such: a destination a worktree could stage is
 * never returned. With the agent directory inside a checkout of the
 * repository it is `repositoryPlace`, and when that is one too this throws.
 * The directory itself is not created here.
 */
export function resolveLogRoot(input: LogRootInput): string {
  const staged = checkouts(input);
  const roots = path.join(input.agentDir, "sessions", "orca");
  let name: string;
  if (input.commonDir === undefined) name = derivedName(canonical(input.cwd));
  else {
    const commonDir = canonical(input.commonDir);
    // Resolved, since a link at `orca` can lead into a checkout.
    const file = canonical(path.join(commonDir, "orca", NAME_FILE));
    name =
      (input.unlocated || staged(file)
        ? undefined
        : rememberedName(commonDir, file, roots)) ?? derivedName(commonDir);
  }
  const root = canonical(path.join(roots, name));
  return staged(root) ? repositoryPlace(input) : root;
}
