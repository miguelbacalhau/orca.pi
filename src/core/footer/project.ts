import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { repositoryName } from "../subagents/api.ts";

/** What `file` says, trimmed; undefined when it cannot be read or says nothing. */
function said(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Git directory of the repository that the checkout at `dir` is of,
 * the one all its worktrees share; undefined when `dir` is the top of none.
 * Read from `.git` alone, a directory or the file of a worktree, and from
 * the `commondir` that git writes into a worktree's own directory: git is
 * not asked, and no name on the way is taken for a sign of anything.
 */
function gitDirectory(dir: string): string | undefined {
  const git = path.join(dir, ".git");
  try {
    if (fs.statSync(git).isDirectory()) return git;
  } catch {
    return undefined;
  }
  const [, target] = /^gitdir: (.+)$/m.exec(said(git) ?? "") ?? [];
  if (target === undefined) return undefined;
  const own = path.resolve(dir, target.trim());
  const common = said(path.join(own, "commondir"));
  return common === undefined ? own : path.resolve(own, common);
}

/**
 * What the project `cwd` is in is called, in a word: the repository, by the
 * directory that holds its `.git` or `.bare` (`repositoryName`, as its log
 * root is named), whichever worktree of it or directory in one `cwd` is. So
 * a checkout named like its branch says the project and not the branch
 * twice. Outside every repository it is the directory's own name, and `~`
 * at home, whose own repository names nothing under it.
 */
export function projectName(cwd: string, home: string = homedir()): string {
  if (cwd === home) return "~";
  for (let dir = cwd; dir !== home; ) {
    const git = gitDirectory(dir);
    if (git !== undefined) return repositoryName(git);
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return path.basename(cwd) || cwd;
}
