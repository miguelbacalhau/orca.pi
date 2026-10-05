import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  commit,
  refreshWorktrees,
  worktrees,
} from "../../../src/core/worktree/api.ts";
import { type BareRepo, createBareRepo, exec, git } from "./fixture.ts";

let repo: BareRepo;

beforeAll(async () => {
  repo = createBareRepo();
  await refreshWorktrees(exec, repo.main);
});

afterAll(() => {
  worktrees.set(undefined);
  repo.cleanup();
});

describe("commit", () => {
  it("commits in another worktree without moving the session active worktree", async () => {
    git(repo.commonDir, "config", "user.name", "test");
    git(repo.commonDir, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo.feature, "another.txt"), "another");
    await commit(exec, repo.feature, "another", { all: true });
    expect(worktrees.get()?.active).toBe(repo.main);
    await expect(commit(exec, repo.feature, "nothing")).rejects.toThrow();
    expect(worktrees.get()?.active).toBe(repo.main);
  });
});
