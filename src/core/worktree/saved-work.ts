import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Exec } from "../execution/api.ts";
import { DURABLE_ARGS, durableGit, GitError } from "./git.ts";

/**
 * A checkout's uncommitted work, kept as a commit on a ref of its own, taken
 * out of the checkout and put back. The branch, HEAD and git's stash stay as
 * they are, and no hook of a commit runs. Nothing in the checkout is changed
 * before all of it is known to be in git, and what is in neither of the two
 * trees the checkout goes between is never touched. What a clean filter of the
 * repository strips is not kept: git keeps that in no commit and no stash.
 */

/**
 * Work kept on `ref`: `commit`, whose parent is the commit it was done on. What
 * was staged and is in neither of the two is in the commit `staged`, of which
 * the ref is `stagedRef(ref)`: beside it, so that `git show` of the work shows it.
 */
export interface SavedWork {
  ref: string;
  commit: string;
  staged?: string;
}
export const stagedRef = (ref: string): string => `${ref}-staged`;
type Git = (...args: string[]) => Promise<string>;

/** Runs `body` with a git on an index of its own, which goes with it. */
async function withIndex<T>(
  exec: Exec,
  cwd: string,
  body: (git: Git) => Promise<T>,
): Promise<T> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-index-"));
  const index = `GIT_INDEX_FILE=${path.join(directory, "index")}`;
  try {
    return await body(async (...args) => {
      const result = await exec.exec(
        "env",
        [index, "git", ...DURABLE_ARGS, ...args],
        { cwd },
      );
      if (result.code !== 0) throw new GitError(args, result);
      return result.stdout.trim();
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The tree of all that the checkout holds and git does not ignore. The index
 * begins as `seed`, so that every file is read anew, whatever flags the
 * checkout's own index has on it, and one that `seed` has counts even where it
 * is ignored by now.
 */
const treeOf = (exec: Exec, cwd: string, seed: string): Promise<string> =>
  withIndex(exec, cwd, async (git) => {
    await git("read-tree", seed);
    await git("add", "-A");
    return git("write-tree");
  });

/** What a checkout is: the commit it is on, its index, and all it holds (`treeOf`). */
export interface CheckoutState {
  head: string;
  index: string;
  tree: string;
}
export async function checkoutState(
  exec: Exec,
  cwd: string,
): Promise<CheckoutState> {
  const head = await durableGit(exec, cwd, ["rev-parse", "HEAD"]);
  const index = await durableGit(exec, cwd, ["write-tree"]);
  return { head, index, tree: await treeOf(exec, cwd, head) };
}
/** What differs between two states of the checkout at `cwd`, in words; undefined when nothing does. */
export async function stateChanged(
  exec: Exec,
  cwd: string,
  was: CheckoutState,
  is: CheckoutState,
): Promise<string | undefined> {
  if (was.head !== is.head) return `the commit it is on, now ${is.head}`;
  for (const part of ["tree", "index"] as const) {
    if (was[part] === is[part]) continue;
    const git: Git = (...args) => durableGit(exec, cwd, args);
    return some([...(await changed(git, was[part], is[part])).keys()]);
  }
  return undefined;
}

const some = (paths: readonly string[]): string =>
  `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", …" : ""}`;

/** What differs between two trees: each path, and which of them has it at all. */
async function changed(
  git: Git,
  from: string,
  to: string,
): Promise<Map<string, { added: boolean; removed: boolean }>> {
  const raw = await git(
    ...["diff-tree", "-r", "-z", "--raw", "--no-renames", from, to],
  );
  const fields = raw.split("\0");
  const paths = new Map<string, { added: boolean; removed: boolean }>();
  for (let i = 0; i + 1 < fields.length; i += 2)
    paths.set(fields[i + 1], {
      added: fields[i].endsWith(" A"),
      removed: fields[i].endsWith(" D"),
    });
  return paths;
}
/** The paths of `index` whose content none of `trees` has there. */
async function only(
  git: Git,
  index: string,
  trees: readonly string[],
): Promise<string[]> {
  let names: string[] | undefined;
  for (const tree of trees) {
    const differ = await changed(git, tree, index);
    names = (names ?? [...differ.keys()]).filter(
      (name) => differ.get(name)?.removed === false,
    );
  }
  return names ?? [];
}

/**
 * Keeps the work in the checkout at `cwd`, which is on commit `base`, as a
 * commit on `ref`: everything there that git does not ignore, deletions and
 * modes included, and what is only staged (`SavedWork`). Undefined when there is
 * none. The commit is compared with the
 * checkout once more before this returns, and the checkout and its index are not
 * changed. A ref that holds other work is left alone, and `<ref>-2` or the next
 * free one is taken; one that holds this very work, as after a crash, is it.
 */
export async function saveWork(
  exec: Exec,
  cwd: string,
  { base, ref, message }: { base: string; ref: string; message: string },
): Promise<SavedWork | undefined> {
  const git: Git = (...args) => durableGit(exec, cwd, args);
  const tree = await treeOf(exec, cwd, base);
  const index = await git("write-tree");
  const staged = (await only(git, index, [base, tree])).length > 0;
  if (!staged && tree === (await git("rev-parse", `${base}^{tree}`)))
    return undefined;
  // Git would keep the commit such a directory is on, and none of its files.
  const listed = await git("ls-tree", "-r", "-z", tree);
  const nested = listed
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
  if (nested.length)
    throw new Error(
      `${some(nested)}: a repository of its own, whose files git would not keep`,
    );
  /** The commit on ref `name`, and its tree and parent. */
  const held = async (name: string) => {
    const found = await exec.exec(
      "git",
      ["rev-parse", "--verify", "--quiet", `${name}^{commit}`],
      { cwd },
    );
    if (found.code !== 0) return undefined;
    const commit = found.stdout.trim();
    return {
      commit,
      work: await git("rev-parse", `${commit}^{tree}`, `${commit}^@`),
    };
  };
  /** Whether `name` is free for `what`, or has it already. */
  const takes = async (name: string, what: string) => {
    const found = await held(name);
    return !found || found.work === `${what}\n${base}`;
  };
  const keep = async (name: string, what: string): Promise<string> => {
    if (!(await held(name)))
      await git(
        ...["update-ref", name],
        await git("commit-tree", what, "-p", base, "-m", message),
        // Only where there is none.
        "",
      );
    const kept = await held(name);
    if (kept?.work !== `${what}\n${base}`)
      throw new Error(`${name} is not what was saved on it`);
    return kept.commit;
  };
  for (let n = 1; ; n++) {
    const name = n === 1 ? ref : `${ref}-${n}`;
    if (!(await takes(name, tree))) continue;
    if (staged && !(await takes(stagedRef(name), index))) continue;
    const saved: SavedWork = {
      ref: name,
      commit: await keep(name, tree),
      ...(staged ? { staged: await keep(stagedRef(name), index) } : {}),
    };
    if (
      (await treeOf(exec, cwd, saved.commit)) !== tree ||
      (await git("write-tree")) !== index
    )
      throw new Error(`The files changed while they were saved on ${name}`);
    return saved;
  }
}

/**
 * Takes the checkout at `cwd` from tree `from` to tree `to`, its index with it.
 * One that was cut off is gone on from: every path may be as either has it. It
 * throws, with nothing changed, when a path the two trees have is as neither
 * has it, when something is staged that is in neither nor in `staged`, or when
 * what git does not hold is in the way.
 *
 * Whatever is in neither tree stays where it is, ignored files above all: they
 * are no part of the work git was asked to keep, they may be the user's (a
 * local setting) or cost much to make again (dependencies), and a finished
 * phase leaves its own in place just so.
 */
export async function moveWork(
  exec: Exec,
  cwd: string,
  from: string,
  to: string,
  staged?: string,
): Promise<void> {
  const own: Git = (...args) => durableGit(exec, cwd, args);
  const wanted = await own("rev-parse", `${to}^{tree}`);
  const now = await withIndex(exec, cwd, async (git) => {
    // The paths of both, each then as the checkout has it.
    const none = await git("hash-object", "-t", "tree", "/dev/null");
    await git("read-tree", "-i", "-m", "--aggressive", none, from, to);
    await git("add", "-u");
    const tree = await git("write-tree");
    const left = await changed(git, tree, to);
    const other = [...(await changed(git, tree, from)).keys()].filter((name) =>
      left.has(name),
    );
    if (other.length)
      throw new Error(`Changed since by something else: ${some(other)}`);
    // Git overwrites ignored files, and removes a directory that holds nothing
    // else, to make room.
    const inTheWay = new Set<string>();
    for (const [name, { added }] of left) {
      if (!added) continue;
      const parts = name.split("/");
      for (let i = 1; i <= parts.length; i++) {
        const part = parts.slice(0, i).join("/");
        const stat = fs.lstatSync(path.join(cwd, part), {
          throwIfNoEntry: false,
        });
        if (!stat) break;
        if (i < parts.length && stat.isDirectory()) continue;
        inTheWay.add(part);
        break;
      }
    }
    if (inTheWay.size) {
      const kept = await git(
        ...["--literal-pathspecs", "ls-files", "--others", "-z", "--"],
        ...inTheWay,
      );
      if (kept)
        throw new Error(
          `Files that git ignores are in the way: ${some(kept.split("\0").filter(Boolean))}`,
        );
    }
    return tree;
  });
  // The index is replaced whole, and what is only there is in no file.
  const lost = await only(own, await own("write-tree"), [
    ...[from, to],
    ...(staged ? [staged] : []),
  ]);
  if (lost.length)
    throw new Error(`Staged since by something else: ${some(lost)}`);
  await own("read-tree", now);
  // A file that differs by now keeps the next command from touching any.
  await exec.exec("git", ["update-index", "-q", "--refresh"], { cwd });
  await own("read-tree", "-m", "-u", now, to);
  const differs = await own("diff", "--name-only", "--no-ext-diff");
  if (differs || (await own("write-tree")) !== wanted)
    throw new Error(
      `The files are not all as they should be: ${some(differs.split("\n"))}`,
    );
}

/**
 * The tree of commit `onto` with `work` on it, which was done on commit `base`,
 * or undefined where the two do not go together, or nothing of it is left to
 * do. The checkout is not touched.
 */
export async function workOnto(
  exec: Exec,
  cwd: string,
  { base, work, onto }: { base: string; work: string; onto: string },
): Promise<string | undefined> {
  const treeAt = (commit: string) =>
    durableGit(exec, cwd, ["rev-parse", `${commit}^{tree}`]);
  if (onto === base) return treeAt(work);
  const args = ["merge-tree", "--write-tree", `--merge-base=${base}`];
  const merged = await exec.exec("git", [...args, onto, work], { cwd });
  if (merged.code !== 0) return undefined;
  const tree = merged.stdout.split("\n")[0].trim();
  return tree === (await treeAt(onto)) ? undefined : tree;
}
