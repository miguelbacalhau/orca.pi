import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addWorktree,
  commit,
  deleteBranch,
  isDirty,
  refreshWorktrees,
  removeWorktree,
  worktrees,
} from "../../../src/core/worktree/api.ts";
import { setDefaultWorktree } from "../../../src/core/worktree/git.ts";
import { type BareRepo, createBareRepo, exec, git } from "./fixture.ts";

let repo: BareRepo;

function names(): string[] {
  return (worktrees.get()?.entries ?? []).map((entry) => entry.name).sort();
}

beforeAll(async () => {
  repo = createBareRepo();
  await refreshWorktrees(exec, repo.main);
});

afterAll(() => {
  worktrees.set(undefined);
  repo.cleanup();
});

describe("worktree orchestration primitives", () => {
  it("throw before the store is populated", async () => {
    worktrees.set(undefined);
    try {
      await expect(addWorktree(exec, "x")).rejects.toThrow(
        /no worktree snapshot/,
      );
      await expect(isDirty(exec, "main")).rejects.toThrow(
        /no worktree snapshot/,
      );
    } finally {
      await refreshWorktrees(exec, repo.main);
    }
  });

  it("addWorktree creates the checkout and refreshes the store", async () => {
    const added = await addWorktree(exec, "topic/one", "main");

    expect(added.path).toBe(path.join(repo.root, "topic-one"));
    expect(added.branch).toBe("topic/one");
    expect(names()).toEqual(["feature", "main", "topic-one"]);
  });

  it("isDirty resolves the worktree by name and reports its state", async () => {
    expect(await isDirty(exec, "topic-one")).toBe(false);
    fs.writeFileSync(path.join(repo.root, "topic-one", "scratch.txt"), "x\n");
    expect(await isDirty(exec, "topic/one")).toBe(true);
    await expect(isDirty(exec, "nope")).rejects.toThrow(
      /unknown worktree "nope"/,
    );
  });

  it("removeWorktree refuses a dirty checkout unless forced, then refreshes", async () => {
    await expect(removeWorktree(exec, "topic-one")).rejects.toThrow(
      /git worktree remove/,
    );
    expect(names()).toEqual(["feature", "main", "topic-one"]);

    await removeWorktree(exec, "topic-one", { force: true });

    expect(fs.existsSync(path.join(repo.root, "topic-one"))).toBe(false);
    expect(names()).toEqual(["feature", "main"]);
    await expect(removeWorktree(exec, "topic-one")).rejects.toThrow(
      /unknown worktree/,
    );
  });

  it("deleteBranch drops the branch and refreshes", async () => {
    await deleteBranch(exec, "topic/one");

    expect(git(repo.commonDir, "branch", "--list", "topic/one")).toBe("");
    await expect(deleteBranch(exec, "topic/one")).rejects.toThrow(
      /git branch -d/,
    );
    expect(names()).toEqual(["feature", "main"]);
  });

  it("commits in another worktree without moving the session active worktree", async () => {
    git(repo.commonDir, "config", "user.name", "test");
    git(repo.commonDir, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo.feature, "another.txt"), "another");
    await commit(exec, repo.feature, "another", { all: true });
    expect(worktrees.get()?.active).toBe(repo.main);
    await expect(commit(exec, repo.feature, "nothing")).rejects.toThrow();
    expect(worktrees.get()?.active).toBe(repo.main);
  });

  it("removeWorktree refuses the active and the default worktree", async () => {
    await expect(removeWorktree(exec, "main")).rejects.toThrow(
      /active worktree/,
    );

    await setDefaultWorktree(exec, repo.commonDir, "feature");
    await refreshWorktrees(exec, repo.main);
    try {
      await expect(removeWorktree(exec, "feature")).rejects.toThrow(
        /default worktree/,
      );
    } finally {
      git(
        repo.commonDir,
        "config",
        "--file",
        path.join(repo.commonDir, "config"),
        "--unset",
        "orca.defaultWorktree",
      );
      await refreshWorktrees(exec, repo.main);
    }
    expect(names()).toEqual(["feature", "main"]);
  });
});
