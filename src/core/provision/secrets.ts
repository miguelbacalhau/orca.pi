import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../execution/api.ts";

/**
 * What placement did with one file of `.orca/secrets/`, named after the
 * Claude plugin's typed lines (`LINKED`, `UNIGNORED`, …) so both tools
 * report the same facts.
 */
export type SecretOutcome =
  /** A new relative symlink. */
  | "linked"
  /** Our link was broken or spelled differently, and was replaced. */
  | "relinked"
  /** Already the expected link. */
  | "ok"
  /** Git would track the destination, so it never receives a secret. */
  | "unignored"
  /** A real file or someone else's symlink is there; never overwritten. */
  | "skipped-exists"
  /** Not a regular file inside `.orca/secrets/` (a symlink, a socket). */
  | "skipped-irregular"
  /** Our dangling link whose source is gone; removed. */
  | "skipped-gone"
  /** The link could not be written. */
  | "skipped-error";

export interface SecretResult {
  /** The destination relative to the worktree, which is also its path under `.orca/secrets/`. */
  path: string;
  outcome: SecretOutcome;
}

/** Directory names the sweep never descends into. */
const PRUNED = new Set([".git", ".orca", "node_modules"]);

/** `<root>/.orca/secrets`: the mirror tree the user fills. */
export function secretsDirectory(root: string): string {
  return path.join(root, ".orca", "secrets");
}

/**
 * The canonical absolute form of `file`, existence not required: the
 * longest existing ancestor is resolved through `realpath` and the rest is
 * appended lexically. A dangling symlink resolves through its target, so
 * the sweep can still judge where it points.
 */
function canonical(file: string): string {
  const absolute = path.resolve(file);
  try {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      return canonical(
        path.resolve(
          canonical(path.dirname(absolute)),
          fs.readlinkSync(absolute),
        ),
      );
    }
    return fs.realpathSync(absolute);
  } catch {
    const parent = path.dirname(absolute);
    if (parent === absolute) return absolute;
    return path.join(canonical(parent), path.basename(absolute));
  }
}

/** Every entry under `.orca/secrets/`, relative and sorted, split by kind. */
function walkSecrets(directory: string): {
  files: string[];
  irregular: string[];
} {
  const files: string[] = [];
  const irregular: string[] = [];
  const visit = (relative: string) => {
    const entries = fs
      .readdirSync(path.join(directory, relative), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(rel);
      else if (entry.isFile()) files.push(rel);
      else irregular.push(rel);
    }
  };
  if (fs.existsSync(directory)) visit("");
  return { files, irregular };
}

/**
 * Every symlink under `worktree`, relative, `.git`, `.orca`, and
 * `node_modules` pruned. Symlinked directories are listed, never followed.
 */
function worktreeLinks(worktree: string): string[] {
  const links: string[] = [];
  const visit = (relative: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(worktree, relative), {
        withFileTypes: true,
      });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isSymbolicLink()) links.push(rel);
      else if (entry.isDirectory() && !PRUNED.has(entry.name)) visit(rel);
    }
  };
  visit("");
  return links.sort();
}

/**
 * The paths among `paths` that `git check-ignore` reports ignored in
 * `worktree`. Check-ignore consults the index, so a tracked path is never
 * reported, whatever the ignore rules say.
 */
async function ignoredPaths(
  exec: Exec,
  worktree: string,
  paths: string[],
): Promise<Set<string>> {
  const ignored = new Set<string>();
  // One question per path: exec has no stdin for `--stdin -z`, and the
  // plain output quotes unusual names.
  for (const rel of paths) {
    const result = await exec.exec("git", ["check-ignore", "-q", "--", rel], {
      cwd: worktree,
    });
    // 1: not ignored.
    if (result.code === 0) ignored.add(rel);
    else if (result.code !== 1)
      throw new Error(
        `git check-ignore failed (exit ${result.code}): ${result.stderr.trim()}`,
      );
  }
  return ignored;
}

/** Whether the link at `link` is ours: it resolves to this repo's secrets file at `rel`. */
function owned(link: string, secretsRoot: string, rel: string): boolean {
  return canonical(link) === path.join(secretsRoot, rel);
}

/** Removes our dangling links, whose source was deleted since placement. */
function sweep(worktree: string, secretsRoot: string): string[] {
  const removed: string[] = [];
  for (const rel of worktreeLinks(worktree)) {
    const link = path.join(worktree, rel);
    if (fs.existsSync(link)) continue;
    if (!owned(link, secretsRoot, rel)) continue;
    try {
      fs.unlinkSync(link);
      removed.push(rel);
    } catch {
      // Left for the next sweep.
    }
  }
  return removed;
}

/**
 * Places every file of `<root>/.orca/secrets/` into `worktree` at the same
 * relative path, as a relative symlink so links survive the root moving.
 * A destination git would track never receives a secret, and a real file
 * or a symlink that is not ours is never overwritten. Our broken or
 * misspelled links are repaired, and our links whose source is gone are
 * swept. Idempotent: a re-run over a placed worktree is all `ok`.
 */
export async function placeSecrets(
  exec: Exec,
  root: string,
  worktree: string,
): Promise<SecretResult[]> {
  const directory = secretsDirectory(root);
  const { files, irregular } = walkSecrets(directory);
  const results: SecretResult[] = irregular.map((rel) => ({
    path: rel,
    outcome: "skipped-irregular",
  }));
  const secretsRoot = canonical(directory);
  const ignored = await ignoredPaths(exec, worktree, files);
  for (const rel of files) {
    if (!ignored.has(rel)) {
      results.push({ path: rel, outcome: "unignored" });
      continue;
    }
    const destination = path.join(worktree, rel);
    const target = path.relative(
      path.dirname(destination),
      path.join(directory, rel),
    );
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(destination);
    } catch {
      stat = undefined;
    }
    if (stat?.isSymbolicLink()) {
      if (!owned(destination, secretsRoot, rel)) {
        results.push({ path: rel, outcome: "skipped-exists" });
      } else if (fs.readlinkSync(destination) === target) {
        results.push({ path: rel, outcome: "ok" });
      } else {
        try {
          fs.unlinkSync(destination);
          fs.symlinkSync(target, destination);
          results.push({ path: rel, outcome: "relinked" });
        } catch {
          results.push({ path: rel, outcome: "skipped-error" });
        }
      }
    } else if (stat !== undefined) {
      results.push({ path: rel, outcome: "skipped-exists" });
    } else {
      try {
        // A parent holding only ignored files is not tracked, so a fresh
        // worktree may not have it.
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.symlinkSync(target, destination);
        results.push({ path: rel, outcome: "linked" });
      } catch {
        results.push({ path: rel, outcome: "skipped-error" });
      }
    }
  }
  for (const rel of sweep(worktree, secretsRoot)) {
    results.push({ path: rel, outcome: "skipped-gone" });
  }
  return results;
}

/**
 * `placeSecrets`' inverse, for a stage that reads adversarial content and
 * needs no credentials: removes every link in `worktree` that resolves to
 * this repo's `.orca/secrets/` at its own relative path, dangling ones
 * included. Anything else is left alone. Returns the removed paths.
 */
export function removeSecrets(root: string, worktree: string): string[] {
  const directory = secretsDirectory(root);
  const secretsRoot = canonical(directory);
  const removed: string[] = [];
  for (const rel of walkSecrets(directory).files) {
    const destination = path.join(worktree, rel);
    try {
      if (!fs.lstatSync(destination).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    if (!owned(destination, secretsRoot, rel)) continue;
    try {
      fs.unlinkSync(destination);
      removed.push(rel);
    } catch {
      // Left in place; the caller sees it missing from the result.
    }
  }
  removed.push(...sweep(worktree, secretsRoot));
  return removed;
}

/**
 * The secrets tree in one fact: `undefined` when `.orca/secrets/` does not
 * exist, otherwise how many files it holds.
 */
export function countSecrets(root: string): number | undefined {
  const directory = secretsDirectory(root);
  if (!fs.existsSync(directory)) return undefined;
  return walkSecrets(directory).files.length;
}
