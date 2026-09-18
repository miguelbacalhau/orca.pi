import { describe, expect, it } from "vitest";
import {
  parseWorktreeList,
  slugForBranch,
} from "../../../src/core/worktree/porcelain.ts";

const OUTPUT = [
  "worktree /repo/.bare",
  "bare",
  "",
  "worktree /repo/main",
  "HEAD 2be695d76de6c1fa0e18aeb9a27f528669c4c1bd",
  "branch refs/heads/main",
  "",
  "worktree /repo/orca-feature",
  "HEAD 73441b8708436b94a2d21ea7a60b8b972d8c80e9",
  "branch refs/heads/feature/x",
  "locked reason with spaces",
  "",
  "worktree /repo/detached",
  "HEAD ce5014fc447d7bc5c04cae7e2c0fd1907ff2a6cf",
  "detached",
  "prunable gitdir file points to non-existent location",
  "",
].join("\n");

describe("parseWorktreeList", () => {
  it("drops the bare entry and reads branch, lock, and detached state", () => {
    expect(parseWorktreeList(OUTPUT)).toEqual([
      {
        path: "/repo/main",
        name: "main",
        head: "2be695d76de6c1fa0e18aeb9a27f528669c4c1bd",
        branch: "main",
        locked: false,
        lockedReason: undefined,
      },
      {
        path: "/repo/orca-feature",
        name: "orca-feature",
        head: "73441b8708436b94a2d21ea7a60b8b972d8c80e9",
        branch: "feature/x",
        locked: true,
        lockedReason: "reason with spaces",
      },
      {
        path: "/repo/detached",
        name: "detached",
        head: "ce5014fc447d7bc5c04cae7e2c0fd1907ff2a6cf",
        branch: undefined,
        locked: false,
        lockedReason: undefined,
      },
    ]);
  });

  it("returns nothing for empty output", () => {
    expect(parseWorktreeList("")).toEqual([]);
    expect(parseWorktreeList("\n\n")).toEqual([]);
  });

  it("marks a bare lock without a reason", () => {
    const [entry] = parseWorktreeList("worktree /r/a\nHEAD abc\nlocked\n");
    expect(entry?.locked).toBe(true);
    expect(entry?.lockedReason).toBeUndefined();
  });
});

describe("slugForBranch", () => {
  it("replaces every slash", () => {
    expect(slugForBranch("feature/core/state")).toBe("feature-core-state");
    expect(slugForBranch("main")).toBe("main");
  });
});
