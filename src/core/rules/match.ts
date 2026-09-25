import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Rule } from "./parse.ts";

/**
 * A tool's `path` argument as an absolute path, resolved the way pi's
 * `resolveToCwd` does (`core/tools/path-utils.js`, not exported): a leading
 * `@` stripped, `~` expanded, anything relative taken against `cwd`.
 */
export function resolveToolPath(input: string, cwd: string): string {
  let path = input.startsWith("@") ? input.slice(1) : input;
  if (path === "~") path = homedir();
  else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
  return resolve(cwd, path);
}

/**
 * `path` through `realpath`, so a symlinked checkout matches its rules. A path
 * that does not exist yet keeps its missing tail below the nearest ancestor
 * that does.
 */
export async function canonicalPath(path: string): Promise<string> {
  const missing: string[] = [];
  for (let current = path; ; ) {
    try {
      return join(await realpath(current), ...missing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * The first of `rule`'s globs that `file` (canonical) matches, relative to the
 * rule's base, or `undefined`. A file outside the base never matches.
 *
 * `path.matchesGlob` has no `dot` option, so `*` and `**` never match a
 * segment that starts with `.`, and a single-item brace such as `*.{ts}`
 * matches nothing. If either bites, `picomatch` with `{ dot: true }` replaces
 * it at the cost of a runtime dependency.
 */
export function matchingGlob(rule: Rule, file: string): string | undefined {
  if (!rule.globs) return undefined;
  const rel = relative(rule.base, file);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) {
    return undefined;
  }
  if (isAbsolute(rel)) return undefined;
  const posix = rel.split(sep).join("/");
  return rule.globs.find((glob) =>
    matchesGlob(posix, glob.startsWith("./") ? glob.slice(2) : glob),
  );
}
