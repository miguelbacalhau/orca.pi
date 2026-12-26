import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sessionDirFor } from "../../src/session/worktrees/api.ts";

/** A committer identity, so the scratch history builds in any environment. */
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "worktree-demo",
  GIT_AUTHOR_EMAIL: "demo@example.com",
  GIT_COMMITTER_NAME: "worktree-demo",
  GIT_COMMITTER_EMAIL: "demo@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
  }).trim();
}

function commitFile(
  cwd: string,
  file: string,
  content: string,
  message: string,
): void {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

export interface ScratchRepo {
  /** Holds `.bare`, the `.git` pointer file, and one directory per worktree. */
  root: string;
  worktrees: { main: string; greeting: string; clash: string };
}

/**
 * Builds a throwaway bare-repo layout under the OS temp directory, shaped
 * like this repository's own: `<root>/.bare` is the repository, `<root>/.git`
 * points at it, and the checkouts are siblings. `main` is the default;
 * `feature/greeting` merges cleanly into it and `feature/clash` conflicts.
 */
export function createScratchRepo(): ScratchRepo {
  // realpath: git reports real paths, and macOS keeps tmp behind a symlink.
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-worktree-demo-")),
  );
  const bare = path.join(root, ".bare");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  fs.writeFileSync(path.join(root, ".git"), "gitdir: ./.bare\n");

  const main = path.join(root, "main");
  git(bare, "worktree", "add", "-q", "--orphan", "-b", "main", main);
  commitFile(
    main,
    "README.md",
    "# worktree demo\n\nA scratch repository.\n",
    "docs: add readme",
  );
  commitFile(main, "greeting.txt", "hello\n", "feat: greet");

  const greeting = path.join(root, "feature-greeting");
  git(bare, "worktree", "add", "-q", greeting, "-b", "feature/greeting");
  commitFile(
    greeting,
    "greeting.txt",
    "hello, world\n",
    "feat: greet the world",
  );

  const clash = path.join(root, "feature-clash");
  git(bare, "worktree", "add", "-q", clash, "-b", "feature/clash", "main");
  commitFile(clash, "greeting.txt", "goodbye\n", "feat: say goodbye");
  commitFile(main, "greeting.txt", "hello again\n", "feat: greet again");

  git(
    bare,
    "config",
    "--file",
    path.join(bare, "config"),
    "orca.defaultWorktree",
    "main",
  );
  return { root, worktrees: { main, greeting, clash } };
}

/** Every checkout path git still lists for the scratch repository. */
function listWorktreePaths(root: string): string[] {
  try {
    return git(path.join(root, ".bare"), "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
  } catch {
    return [];
  }
}

/**
 * Removes the scratch repository and every session pi stored for it: the
 * bare root's own sessions and those of each checkout still registered
 * (`/git worktree remove` already deleted the sessions of the ones it removed).
 * Nothing outside those directories is touched.
 */
export function cleanupScratchRepo(root: string, agentDir?: string): string[] {
  const removed: string[] = [];
  for (const cwd of [root, ...listWorktreePaths(root)]) {
    const dir = sessionDirFor(cwd, agentDir);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
  removed.push(root);
  return removed;
}
