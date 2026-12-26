/**
 * A real bare repository with worktrees under a temporary directory, and an
 * `Exec` built on `node:child_process` in place of `pi.exec`. Not a test
 * file: vitest does not collect it; tsc and Biome check it like any `.ts`.
 *
 * Layout, matching this repository's own: `<root>/.bare` holds the
 * repository, `<root>/.git` is a pointer file to it, and `<root>/main` and
 * `<root>/feature` are checkouts of `main` and `feature/x`.
 */
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Exec } from "../../../src/core/execution/api.ts";

/** Committer identity so commits work in a clean environment. */
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

/**
 * Runs the code under test's git with the same test identity the fixture's
 * own `git()` uses, so commits and merges work on a machine with no global
 * git config, such as a CI runner.
 */
export const exec: Exec = {
  exec: (command, args, options) =>
    new Promise((resolve) => {
      execFile(
        command,
        args,
        { cwd: options?.cwd, encoding: "utf8", env: GIT_ENV },
        (error, stdout, stderr) => {
          const code =
            error === null
              ? 0
              : typeof error.code === "number"
                ? error.code
                : 1;
          resolve({ stdout, stderr, code, killed: false, truncated: false });
        },
      );
    }),
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
  }).trim();
}

export interface BareRepo {
  root: string;
  commonDir: string;
  main: string;
  feature: string;
  cleanup(): void;
}

/** Writes and commits `file` with `content` in the checkout at `cwd`. */
export function commitFile(
  cwd: string,
  file: string,
  content: string,
  message = `add ${file}`,
): string {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

export function createBareRepo(): BareRepo {
  // realpath: macOS puts tmp under a symlink, and git reports real paths.
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-wt-")),
  );
  const commonDir = path.join(root, ".bare");
  git(root, "init", "-q", "--bare", "-b", "main", commonDir);
  fs.writeFileSync(path.join(root, ".git"), "gitdir: ./.bare\n");

  const main = path.join(root, "main");
  git(commonDir, "worktree", "add", "-q", "--orphan", "-b", "main", main);
  commitFile(main, "README.md", "# fixture\n", "initial");

  const feature = path.join(root, "feature");
  git(commonDir, "worktree", "add", "-q", feature, "-b", "feature/x");
  commitFile(feature, "feature.txt", "feature\n", "feat: add feature file");

  return {
    root,
    commonDir,
    main,
    feature,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** A temporary agent dir, so no test ever reads or writes `~/.pi`. */
export function createAgentDir(): { dir: string; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-agent-"));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export interface ConventionalRepo {
  /** The checkout's top level. */
  root: string;
  /** Relative paths of the untracked entries, ignored one included. */
  untracked: string[];
  cleanup(): void;
}

/**
 * An ordinary checkout on `main` with a tracked README and `.gitignore`,
 * an untracked file, an ignored file, and a nested untracked path with a
 * space in its name: what `/git worktree init` converts.
 */
export function createConventionalRepo(branch = "main"): ConventionalRepo {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-plain-")),
  );
  git(root, "init", "-q", "-b", branch);
  fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "index.ts"), "export {};\n");
  commitFile(root, "README.md", "# plain\n", "initial");
  fs.writeFileSync(path.join(root, "notes.txt"), "untracked\n");
  fs.writeFileSync(path.join(root, "debug.log"), "ignored\n");
  fs.mkdirSync(path.join(root, "scratch", "my notes"), { recursive: true });
  fs.writeFileSync(path.join(root, "scratch", "my notes", "todo.txt"), "x\n");
  return {
    root,
    untracked: ["debug.log", "notes.txt", "scratch/my notes/todo.txt"],
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** Sets `key` in the shared config of the bare repository at `commonDir`. */
export function setSharedConfig(
  commonDir: string,
  key: string,
  value: string,
): void {
  git(
    commonDir,
    "config",
    "--file",
    path.join(commonDir, "config"),
    key,
    value,
  );
}
