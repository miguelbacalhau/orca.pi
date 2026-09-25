import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseRule, type Rule, type RuleSource } from "./parse.ts";

export interface DiscoverOptions {
  /** The home directory whose `.claude/rules/` holds the user rules. */
  home: string;
  cwd: string;
  /** The git worktree top-level, or `cwd` outside git: the ancestor walk stops here. */
  top: string;
}

export interface Discovered {
  /** User rules first, then project rules outermost to innermost, each lexicographic. */
  rules: Rule[];
  /** One line per rule file that was skipped. */
  warnings: string[];
}

interface Root {
  dir: string;
  source: RuleSource;
  base: string;
}

/**
 * Every directory from `top` down to `cwd`, outermost first. A `cwd` outside
 * `top` gets only itself: nothing above it is known to be the same project.
 */
export function projectDirs(cwd: string, top: string): string[] {
  const rel = relative(top, cwd);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return [cwd];
  const dirs = [cwd];
  for (let dir = cwd; dir !== top; ) {
    dir = dirname(dir);
    dirs.push(dir);
  }
  return dirs.reverse();
}

/** An errno error's code, which says enough beside the path; else the message. */
function reason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Every regular `*.md` file under `root`, recursively, with symlinks followed.
 * A directory is entered once per walk by realpath, which is what ends a
 * symlink cycle. Sorted by the POSIX path relative to `root`.
 */
async function walk(
  root: string,
  warn: (message: string) => void,
): Promise<Array<{ rel: string; real: string }>> {
  const found: Array<{ rel: string; real: string }> = [];
  const visited = new Set<string>();

  async function visit(dir: string, rel: string): Promise<void> {
    let real: string;
    let names: string[];
    try {
      real = await realpath(dir);
      if (visited.has(real)) return;
      visited.add(real);
      names = await readdir(dir);
    } catch (error) {
      if (rel === "" && isMissing(error)) return;
      warn(`rules: skipped ${dir}: ${reason(error)}`);
      return;
    }
    for (const name of names.sort()) {
      const path = join(dir, name);
      const childRel = rel === "" ? name : `${rel}/${name}`;
      try {
        const info = await stat(path);
        if (info.isDirectory()) {
          await visit(path, childRel);
        } else if (info.isFile() && name.endsWith(".md")) {
          found.push({ rel: childRel, real: await realpath(path) });
        }
      } catch (error) {
        warn(`rules: skipped ${path}: ${reason(error)}`);
      }
    }
  }

  await visit(root, "");
  return found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/**
 * Find and parse the rules of `~/.claude/rules/` and of `.claude/rules/` in
 * every directory from the worktree top-level down to `cwd`. A rule reachable
 * twice loads once, where it is first found. An unreadable or malformed file
 * is a warning, never a throw.
 */
export async function discoverRules(
  options: DiscoverOptions,
): Promise<Discovered> {
  const cwd = await canonical(options.cwd);
  const top = await canonical(options.top);
  const roots: Root[] = [
    { dir: join(options.home, ".claude", "rules"), source: "user", base: top },
    ...projectDirs(cwd, top).map(
      (dir): Root => ({
        dir: join(dir, ".claude", "rules"),
        source: "project",
        base: dir,
      }),
    ),
  ];
  const rules: Rule[] = [];
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  const seen = new Set<string>();
  for (const root of roots) {
    for (const { real } of await walk(root.dir, warn)) {
      if (seen.has(real)) continue;
      seen.add(real);
      try {
        const parsed = parseRule(await readFile(real, "utf8"));
        rules.push({
          path: real,
          source: root.source,
          base: root.base,
          ...parsed,
        });
      } catch (error) {
        warn(`rules: skipped ${real}: ${reason(error)}`);
      }
    }
  }
  return { rules, warnings };
}
