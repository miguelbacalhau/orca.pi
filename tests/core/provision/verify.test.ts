import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verified, verifySetup } from "../../../src/core/provision/api.ts";
import {
  type BareRepo,
  commitFile,
  createBareRepo,
  exec,
  git,
} from "../worktree/fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function layout(): BareRepo {
  const bare = createBareRepo();
  cleanups.push(bare.cleanup);
  commitFile(bare.main, ".gitignore", "node_modules/\n.env\n");
  return bare;
}

/** Registered worktree names beside `main` and `feature`. */
function extraWorktrees(bare: BareRepo): string[] {
  return git(bare.root, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => path.basename(line.slice("worktree ".length)))
    .filter((name) => !["main", "feature", ".bare"].includes(name));
}

describe("verifySetup", () => {
  it("proves a candidate in a throwaway worktree at the trunk tip and removes it", async () => {
    const bare = layout();
    fs.mkdirSync(path.join(bare.root, ".orca", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(bare.root, ".orca", "secrets", ".env"), "x\n");
    const result = await verifySetup(
      exec,
      bare.root,
      [
        "test -L .env || exit 5",
        'test "$ORCA_ARRIVAL" = created || exit 6',
        "mkdir -p node_modules && echo dep > node_modules/dep",
        "echo installed",
      ].join("\n"),
      { check: "test -f node_modules/dep && echo checked" },
    );
    expect(result).toMatchObject({
      rc: 0,
      checkRc: 0,
      clean: true,
      removed: true,
      trunk: "main",
    });
    expect(result.secrets).toEqual([{ path: ".env", outcome: "linked" }]);
    expect(result.tail).toContain("checked");
    expect(path.basename(result.worktree)).toMatch(/^orca-doctor-/);
    expect(verified(result)).toBe(true);
    expect(fs.existsSync(result.worktree)).toBe(false);
    expect(extraWorktrees(bare)).toEqual([]);
  });

  it("removes the worktree on failure too, and skips the check", async () => {
    const bare = layout();
    const result = await verifySetup(exec, bare.root, "echo nope; exit 3", {
      check: "echo should-not-run",
    });
    expect(result).toMatchObject({ rc: 3, checkRc: undefined, removed: true });
    expect(result.tail).not.toContain("should-not-run");
    expect(verified(result)).toBe(false);
    expect(extraWorktrees(bare)).toEqual([]);
  });

  it("fails a candidate that rewrites a tracked file", async () => {
    const bare = layout();
    commitFile(bare.main, "bun.lock", "v1\n");
    const result = await verifySetup(exec, bare.root, "echo v2 > bun.lock");
    expect(result).toMatchObject({ rc: 0, clean: false, removed: true });
    expect(result.dirty.join("\n")).toContain("bun.lock");
    expect(verified(result)).toBe(false);
  });

  it("fails a candidate that leaves untracked output", async () => {
    const bare = layout();
    const result = await verifySetup(exec, bare.root, "echo out > build.txt", {
      check: "true",
    });
    expect(result).toMatchObject({ rc: 0, checkRc: 0, clean: false });
    expect(result.dirty).toEqual(["?? build.txt"]);
  });

  it("reports a failing check", async () => {
    const bare = layout();
    const result = await verifySetup(exec, bare.root, "exit 0", {
      check: "echo broken >&2; exit 2",
    });
    expect(result).toMatchObject({ rc: 0, checkRc: 2, clean: true });
    expect(result.tail).toContain("broken");
    expect(verified(result)).toBe(false);
  });
});
