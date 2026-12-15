import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLogRoot } from "../../../src/core/subagents/log-root.ts";

const dirs: string[] = [];

/** A temp directory by its canonical path, as git would report it. */
function makeTempDir(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "log-root-")),
  );
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function layout(...names: string[]) {
  const root = makeTempDir();
  for (const name of names)
    fs.mkdirSync(path.join(root, name), { recursive: true });
  return { root, home: path.join(root, "home") };
}

describe("resolveLogRoot", () => {
  it("is inside the common directory of an ordinary clone, which git never stages", () => {
    const { root, home } = layout("repo/.git");
    const repo = path.join(root, "repo");
    expect(
      resolveLogRoot({
        cwd: repo,
        home,
        commonDir: path.join(repo, ".git"),
        worktrees: [repo],
      }),
    ).toBe(path.join(repo, ".git", "orca", "logs"));
  });

  it("is the same directory from every linked worktree", () => {
    const { root, home } = layout("repo/.git", "linked");
    const repo = path.join(root, "repo");
    const linked = path.join(root, "linked");
    const input = {
      home,
      commonDir: path.join(repo, ".git"),
      worktrees: [repo, linked],
    };
    expect(resolveLogRoot({ cwd: linked, ...input })).toBe(
      resolveLogRoot({ cwd: repo, ...input }),
    );
    expect(resolveLogRoot({ cwd: linked, ...input })).toBe(
      path.join(repo, ".git", "orca", "logs"),
    );
  });

  it("is inside the bare repository of the bare layout, beside its worktrees", () => {
    const { root, home } = layout("repo/.bare", "repo/main");
    const repo = path.join(root, "repo");
    expect(
      resolveLogRoot({
        cwd: path.join(repo, "main"),
        home,
        commonDir: path.join(repo, ".bare"),
        worktrees: [path.join(repo, "main")],
      }),
    ).toBe(path.join(repo, ".bare", "orca", "logs"));
  });

  it("leaves a checkout that holds its own git directory, keyed by that directory", () => {
    const { root, home } = layout("repo/gitdir", "other/gitdir");
    const repo = path.join(root, "repo");
    const resolved = resolveLogRoot({
      cwd: repo,
      home,
      commonDir: path.join(repo, "gitdir"),
      worktrees: [repo],
    });
    expect(path.dirname(resolved)).toBe(path.join(home, ".orca", "logs"));
    expect(path.basename(resolved)).toMatch(/^[0-9a-f]{16}$/);
    // Whichever directory of the checkout the session starts in.
    expect(
      resolveLogRoot({
        cwd: path.join(repo, "src"),
        home,
        commonDir: path.join(repo, "gitdir"),
        worktrees: [repo],
      }),
    ).toBe(resolved);
    // And another repository's logs are another directory.
    const other = path.join(root, "other");
    expect(
      resolveLogRoot({
        cwd: other,
        home,
        commonDir: path.join(other, "gitdir"),
        worktrees: [other],
      }),
    ).not.toBe(resolved);
  });

  it("compares canonical paths, so a symlinked worktree path hides nothing", () => {
    const { root, home } = layout("repo/gitdir");
    const repo = path.join(root, "repo");
    const alias = path.join(root, "alias");
    fs.symlinkSync(repo, alias);
    const resolved = resolveLogRoot({
      cwd: alias,
      home,
      commonDir: path.join(alias, "gitdir"),
      worktrees: [alias],
    });
    expect(resolved.startsWith(path.join(home, ".orca", "logs"))).toBe(true);
    // The git directory reached through a link from outside is inside all the same.
    const linkedGit = path.join(root, "elsewhere.git");
    fs.symlinkSync(path.join(repo, "gitdir"), linkedGit);
    expect(
      resolveLogRoot({
        cwd: repo,
        home,
        commonDir: linkedGit,
        worktrees: [repo],
      }),
    ).toBe(resolved);
  });

  it("takes a git directory whose name starts with two dots for what it is: inside the checkout", () => {
    const { root, home } = layout("repo/..metadata", "repo/...");
    const repo = path.join(root, "repo");
    for (const name of ["..metadata", "..."]) {
      const resolved = resolveLogRoot({
        cwd: repo,
        home,
        commonDir: path.join(repo, name),
        worktrees: [repo],
      });
      expect(path.dirname(resolved)).toBe(path.join(home, ".orca", "logs"));
    }
    // A sibling of the checkout is outside it, whatever it is called.
    fs.mkdirSync(path.join(root, "..metadata"));
    expect(
      resolveLogRoot({
        cwd: repo,
        home,
        commonDir: path.join(root, "..metadata"),
        worktrees: [repo],
      }),
    ).toBe(path.join(root, "..metadata", "orca", "logs"));
  });

  it("follows a link at orca or orca/logs before deciding, and touches nothing it rejects", () => {
    for (const link of ["orca", path.join("orca", "logs")]) {
      const { root, home } = layout("repo/.git", "repo/notes");
      const repo = path.join(root, "repo");
      const target = path.join(repo, "notes");
      fs.chmodSync(target, 0o755);
      fs.mkdirSync(path.dirname(path.join(repo, ".git", link)), {
        recursive: true,
      });
      fs.symlinkSync(target, path.join(repo, ".git", link));
      const resolved = resolveLogRoot({
        cwd: repo,
        home,
        commonDir: path.join(repo, ".git"),
        worktrees: [repo],
      });
      // The writer would have followed the link into the checkout.
      expect(path.dirname(resolved)).toBe(path.join(home, ".orca", "logs"));
      expect(fs.statSync(target).mode & 0o777).toBe(0o755);
      expect(fs.readdirSync(target)).toEqual([]);
      expect(fs.existsSync(home)).toBe(false);
    }
    // A link that stays outside every checkout is followed, and named by
    // where it leads.
    const { root, home } = layout("repo/.git/orca", "store");
    const repo = path.join(root, "repo");
    fs.symlinkSync(
      path.join(root, "store"),
      path.join(repo, ".git", "orca", "logs"),
    );
    expect(
      resolveLogRoot({
        cwd: repo,
        home,
        commonDir: path.join(repo, ".git"),
        worktrees: [repo],
      }),
    ).toBe(path.join(root, "store"));
  });

  it("refuses when the fallback is inside a checkout too, by a path or through a link", () => {
    // The home directory is itself a checkout of the repository.
    const { root } = layout("home/cfg");
    const home = path.join(root, "home");
    expect(() =>
      resolveLogRoot({
        cwd: home,
        home,
        commonDir: path.join(home, "cfg"),
        worktrees: [home],
      }),
    ).toThrow(/No place to record outside a checkout/);
    expect(fs.existsSync(path.join(home, ".orca"))).toBe(false);

    const linked = layout("repo/gitdir", "repo/notes", "home");
    const repo = path.join(linked.root, "repo");
    fs.symlinkSync(path.join(repo, "notes"), path.join(linked.home, ".orca"));
    expect(() =>
      resolveLogRoot({
        cwd: repo,
        home: linked.home,
        commonDir: path.join(repo, "gitdir"),
        worktrees: [repo],
      }),
    ).toThrow(/No place to record outside a checkout/);
    expect(fs.readdirSync(path.join(repo, "notes"))).toEqual([]);
  });

  it("leaves the repository when git cannot locate one of its checkouts, to the same place from each", () => {
    // A `--separate-git-dir` checkout seen from its linked worktree: the
    // main checkout, which holds the git directory, is not listed.
    const { root, home } = layout("repo/gitdir", "linked");
    const repo = path.join(root, "repo");
    const commonDir = path.join(repo, "gitdir");
    const fromLinked = resolveLogRoot({
      cwd: path.join(root, "linked"),
      home,
      commonDir,
      worktrees: [path.join(root, "linked")],
      unlocated: true,
    });
    expect(path.dirname(fromLinked)).toBe(path.join(home, ".orca", "logs"));
    expect(
      resolveLogRoot({
        cwd: repo,
        home,
        commonDir,
        worktrees: [repo, path.join(root, "linked")],
        unlocated: true,
      }),
    ).toBe(fromLinked);
  });

  it("is under the home directory outside git, keyed by the starting directory", () => {
    const { root, home } = layout("a", "b");
    const a = resolveLogRoot({ cwd: path.join(root, "a"), home });
    expect(path.dirname(a)).toBe(path.join(home, ".orca", "logs"));
    expect(resolveLogRoot({ cwd: path.join(root, "a"), home })).toBe(a);
    expect(resolveLogRoot({ cwd: path.join(root, "b"), home })).not.toBe(a);
    // Resolving creates nothing.
    expect(fs.existsSync(home)).toBe(false);
  });
});
