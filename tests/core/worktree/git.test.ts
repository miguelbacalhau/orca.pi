import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addWorktree,
  autoSwitchEnabled,
  commit,
  deleteBranch,
  getSharedConfig,
  isDirty,
  listWorktrees,
  locateRepo,
  merge,
  readSnapshot,
  removeWorktree,
  setDefaultWorktree,
  setSharedConfig,
  stagedFiles,
} from "../../../src/core/worktree/git.ts";
import {
  type BareRepo,
  commitFile,
  createBareRepo,
  exec,
  git,
} from "./fixture.ts";

let repo: BareRepo;

beforeAll(() => {
  repo = createBareRepo();
});

afterAll(() => {
  repo.cleanup();
});

describe("locateRepo", () => {
  it("finds a worktree of the bare repo from inside it, even from a subdirectory", async () => {
    const sub = path.join(repo.main, "nested", "dir");
    fs.mkdirSync(sub, { recursive: true });
    expect(await locateRepo(exec, sub)).toEqual({
      kind: "worktree",
      commonDir: repo.commonDir,
      root: repo.root,
      toplevel: repo.main,
    });
  });

  it("recognizes the bare root", async () => {
    expect(await locateRepo(exec, repo.root)).toEqual({
      kind: "root",
      commonDir: repo.commonDir,
      root: repo.root,
    });
  });

  it("reports no repository outside git", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-nogit-"));
    try {
      expect(await locateRepo(exec, dir)).toEqual({
        kind: "none",
        reason: "not inside a git repository",
        convertible: false,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves an ordinary repository alone, linked worktrees included", async () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "orca-plain-")),
    );
    try {
      git(dir, "init", "-q", "-b", "main");
      commitFile(dir, "a.txt", "a\n");
      const linked = path.join(dir, "..", `${path.basename(dir)}-linked`);
      git(dir, "worktree", "add", "-q", linked, "-b", "other");
      try {
        for (const cwd of [dir, linked]) {
          expect(await locateRepo(exec, cwd)).toEqual({
            kind: "none",
            reason:
              "not a bare-repository worktree layout; run /worktree init to convert it",
            convertible: true,
          });
        }
      } finally {
        git(dir, "worktree", "remove", "--force", linked);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks git twice, and finds a worktree whose path holds a newline", async () => {
    const odd = path.join(repo.root, "two\nlines");
    git(repo.commonDir, "worktree", "add", "-q", odd, "-b", "odd");
    try {
      const asked: string[][] = [];
      const counting = {
        exec: (...call: Parameters<typeof exec.exec>) => {
          asked.push(call[1]);
          return exec.exec(...call);
        },
      };
      expect(await locateRepo(counting, odd)).toEqual({
        kind: "worktree",
        commonDir: repo.commonDir,
        root: repo.root,
        toplevel: odd,
      });
      expect(asked.map(([command]) => command)).toEqual([
        "rev-parse",
        "config",
      ]);
    } finally {
      git(repo.commonDir, "worktree", "remove", "--force", odd);
      git(repo.commonDir, "branch", "-D", "odd");
    }
  });

  it("goes by the last value of a key, and takes one without a value for unset", async () => {
    const file = path.join(repo.commonDir, "config");
    const before = fs.readFileSync(file, "utf8");
    try {
      // Git reads a key twice as its last value.
      fs.writeFileSync(file, `${before}[core]\n\tbare = false\n`);
      expect((await locateRepo(exec, repo.main)).kind).toBe("none");
      fs.writeFileSync(
        file,
        `${before}[core]\n\tbare = false\n\tbare = true\n`,
      );
      expect((await locateRepo(exec, repo.main)).kind).toBe("worktree");
      fs.writeFileSync(file, `${before}[extensions]\n\tworktreeConfig\n`);
      expect((await locateRepo(exec, repo.main)).kind).not.toBe("none");
      fs.writeFileSync(file, `${before}[extensions]\n\tWorktreeConfig = yes\n`);
      expect(await locateRepo(exec, repo.main)).toMatchObject({
        kind: "none",
        convertible: false,
      });
    } finally {
      fs.writeFileSync(file, before);
    }
  });

  it("takes the git directory of an ordinary repository for no layout, not for an error", async () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "orca-plain-")),
    );
    try {
      git(dir, "init", "-q", "-b", "main");
      expect(await locateRepo(exec, path.join(dir, ".git"))).toEqual({
        kind: "none",
        reason:
          "not a bare-repository worktree layout; run /worktree init to convert it",
        convertible: true,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a repository with per-worktree config", async () => {
    await setSharedConfig(
      exec,
      repo.commonDir,
      "extensions.worktreeConfig",
      "true",
    );
    try {
      const location = await locateRepo(exec, repo.main);
      expect(location.kind).toBe("none");
      if (location.kind === "none") {
        expect(location.reason).toContain("extensions.worktreeConfig");
        expect(location.convertible).toBe(false);
      }
    } finally {
      git(
        repo.commonDir,
        "config",
        "--file",
        path.join(repo.commonDir, "config"),
        "--unset",
        "extensions.worktreeConfig",
      );
    }
  });
});

describe("listWorktrees and readSnapshot", () => {
  it("lists both checkouts with their branches and no bare entry", async () => {
    const entries = await listWorktrees(exec, repo.commonDir);
    expect(entries.map((e) => [e.name, e.branch]).sort()).toEqual([
      ["feature", "feature/x"],
      ["main", "main"],
    ]);
    expect(entries.every((e) => e.head.length === 40)).toBe(true);
  });

  it("marks the active worktree and resolves the default by name", async () => {
    expect(
      await getSharedConfig(exec, repo.commonDir, "orca.defaultWorktree"),
    ).toBeUndefined();
    let snapshot = await readSnapshot(exec, repo.feature);
    expect(snapshot?.active).toBe(repo.feature);
    expect(snapshot?.default).toBeUndefined();

    await setDefaultWorktree(exec, repo.commonDir, "main");
    snapshot = await readSnapshot(exec, repo.feature);
    expect(snapshot?.default).toBe(repo.main);
    expect(snapshot?.root).toBe(repo.root);
    expect(snapshot?.commonDir).toBe(repo.commonDir);

    // A default naming a worktree that is not registered reads as none.
    await setDefaultWorktree(exec, repo.commonDir, "gone");
    snapshot = await readSnapshot(exec, repo.root);
    expect(snapshot?.default).toBeUndefined();
    expect(snapshot?.active).toBeUndefined();
    await setDefaultWorktree(exec, repo.commonDir, "main");
  });
});

describe("autoSwitchEnabled", () => {
  it("defaults on and honors git's boolean spellings", async () => {
    expect(await autoSwitchEnabled(exec, repo.commonDir)).toBe(true);
    await setSharedConfig(
      exec,
      repo.commonDir,
      "orca.worktree.autoSwitch",
      "no",
    );
    expect(await autoSwitchEnabled(exec, repo.commonDir)).toBe(false);
    await setSharedConfig(
      exec,
      repo.commonDir,
      "orca.worktree.autoSwitch",
      "1",
    );
    expect(await autoSwitchEnabled(exec, repo.commonDir)).toBe(true);
  });
});

describe("addWorktree", () => {
  it("checks out an existing branch without -b and rejects `from` for it", async () => {
    git(repo.commonDir, "branch", "existing", "main");
    await expect(addWorktree(exec, repo, "existing", "main")).rejects.toThrow(
      /already exists/,
    );
    const added = await addWorktree(exec, repo, "existing");
    expect(added.branch).toBe("existing");
    await removeWorktree(exec, repo.commonDir, added.path);
    await deleteBranch(exec, repo.commonDir, "existing");
  });
});

describe("isDirty, removeWorktree, and deleteBranch", () => {
  it("creates a branch from `from`, sees it dirty, keeps a dirty checkout unless forced, and refuses an unmerged branch", async () => {
    const added = await addWorktree(exec, repo, "topic/one", "main");
    expect(added.path).toBe(path.join(repo.root, "topic-one"));
    expect(added.branch).toBe("topic/one");

    expect(await isDirty(exec, added.path)).toBe(false);
    fs.writeFileSync(path.join(added.path, "scratch.txt"), "x\n");
    expect(await isDirty(exec, added.path)).toBe(true);

    await expect(
      removeWorktree(exec, repo.commonDir, added.path),
    ).rejects.toThrow(/git worktree remove/);
    expect(fs.existsSync(added.path)).toBe(true);
    await removeWorktree(exec, repo.commonDir, added.path, { force: true });
    expect(fs.existsSync(added.path)).toBe(false);

    await deleteBranch(exec, repo.commonDir, "topic/one");
    expect(git(repo.commonDir, "branch", "--list", "topic/one")).toBe("");
    await expect(
      deleteBranch(exec, repo.commonDir, "topic/one"),
    ).rejects.toThrow(/git branch -d/);
  });
});

describe("merge", () => {
  it("merges with a merge commit, reports up-to-date, surfaces conflicts, and throws git's message for an unknown branch", async () => {
    const merged = await merge(exec, repo.main, "feature/x");
    expect(merged.status).toBe("merged");
    expect(git(repo.main, "log", "-1", "--pretty=%P").split(" ")).toHaveLength(
      2,
    );
    expect(fs.existsSync(path.join(repo.main, "feature.txt"))).toBe(true);

    expect(await merge(exec, repo.main, "feature/x")).toEqual({
      status: "up-to-date",
    });

    commitFile(repo.main, "clash.txt", "main side\n", "main clash");
    commitFile(repo.feature, "clash.txt", "feature side\n", "feature clash");
    const conflict = await merge(exec, repo.main, "feature/x");
    expect(conflict).toEqual({ status: "conflict", conflicts: ["clash.txt"] });
    // The merge is left in progress for the agent to resolve.
    expect(
      fs.existsSync(
        path.join(repo.commonDir, "worktrees", "main", "MERGE_HEAD"),
      ),
    ).toBe(true);
    git(repo.main, "merge", "--abort");

    await expect(merge(exec, repo.main, "no-such-branch")).rejects.toThrow(
      /no-such-branch/,
    );
  });
});

describe("commit", () => {
  it("stages everything with `all` and returns the new sha", async () => {
    fs.writeFileSync(path.join(repo.feature, "new.txt"), "new\n");
    expect(await stagedFiles(exec, repo.feature)).toEqual([]);
    const { sha } = await commit(exec, repo.feature, "feat: new file", {
      all: true,
    });
    expect(sha).toBe(git(repo.feature, "rev-parse", "HEAD"));
    expect(git(repo.feature, "log", "-1", "--pretty=%s")).toBe(
      "feat: new file",
    );
    expect(await isDirty(exec, repo.feature)).toBe(false);
  });

  it("commits only what is staged without `all`", async () => {
    fs.writeFileSync(path.join(repo.feature, "staged.txt"), "s\n");
    fs.writeFileSync(path.join(repo.feature, "unstaged.txt"), "u\n");
    git(repo.feature, "add", "staged.txt");
    expect(await stagedFiles(exec, repo.feature)).toEqual(["staged.txt"]);
    await commit(exec, repo.feature, "chore: staged only");
    expect(git(repo.feature, "show", "--pretty=", "--name-only", "HEAD")).toBe(
      "staged.txt",
    );
    expect(await isDirty(exec, repo.feature)).toBe(true);
    fs.rmSync(path.join(repo.feature, "unstaged.txt"));
  });

  it("throws when there is nothing to commit", async () => {
    await expect(commit(exec, repo.feature, "empty")).rejects.toThrow(
      /git commit/,
    );
  });
});
