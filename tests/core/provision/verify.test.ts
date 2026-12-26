import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  proven,
  verified,
  verifySetup,
} from "../../../src/core/provision/api.ts";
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
    expect(path.basename(result.worktree)).toMatch(/^orca\.\.doctor-/);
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

  it("fails a candidate that rewrites a tracked file or leaves untracked output", async () => {
    const bare = layout();
    commitFile(bare.main, "bun.lock", "v1\n");
    const result = await verifySetup(
      exec,
      bare.root,
      "echo v2 > bun.lock; echo out > build.txt",
      { check: "true" },
    );
    expect(result).toMatchObject({
      rc: 0,
      checkRc: 0,
      clean: false,
      removed: true,
    });
    expect(result.dirty).toContain("?? build.txt");
    expect(result.dirty.join("\n")).toContain("bun.lock");
    expect(verified(result)).toBe(false);
  });

  it("reports a failing check", async () => {
    const bare = layout();
    const result = await verifySetup(exec, bare.root, "exit 0", {
      check: "echo broken https://bot:s3cret@example.com/dep.git >&2; exit 2",
    });
    expect(result).toMatchObject({ rc: 0, checkRc: 2, clean: true });
    // What it printed is kept without the password of an address in it.
    expect(result.tail).toContain("broken https://example.com/dep.git");
    expect(result.tail).not.toContain("s3cret");
    // Nor of one that the kept end of the output begins in the middle of,
    // right after its `https://`: what is left of it is dropped.
    const url = "https://bot:s3cret@example.com/x";
    const long = await verifySetup(exec, bare.root, "exit 0", {
      check: `printf '${url} %s\\n' "$(head -c ${4096 + 8 - url.length - 2} /dev/zero | tr '\\0' a)"; exit 2`,
    });
    expect(long.tail).toMatch(/^ a+\n$/);
    expect(long.tail).toHaveLength(4096 - (url.length - 8));
    expect(verified(result)).toBe(false);
  });

  it("proves each check in the provisioned tree, on its own", async () => {
    const bare = layout();
    commitFile(bare.main, "bun.lock", "v1\n");
    const result = await verifySetup(
      exec,
      bare.root,
      "mkdir -p node_modules && echo dep > node_modules/dep",
      {
        checks: [
          { id: "deps", run: "test -f node_modules/dep", timeoutMs: 10000 },
          {
            id: "red",
            run: "echo failing https://bot:s3cret@example.com >&2; exit 4",
            timeoutMs: 10000,
          },
          { id: "slow", run: "sleep 600", timeoutMs: 1000 },
          {
            id: "dirty",
            run: "echo v2 > bun.lock; echo out > out.txt",
            timeoutMs: 10000,
          },
          { id: "after", run: "test ! -f out.txt", timeoutMs: 10000 },
          { id: "stdin", run: 'read line; test -z "$line"', timeoutMs: 5000 },
        ],
      },
    );
    expect(result).toMatchObject({ rc: 0, clean: true, removed: true });
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));
    expect(proven(byId.deps)).toBe(true);
    expect(byId.red).toMatchObject({ rc: 4, clean: true });
    expect(byId.red.tail).toContain("failing https://example.com");
    expect(byId.slow).toMatchObject({ rc: 124, timedOut: true });
    expect(byId.dirty).toMatchObject({ rc: 0, clean: false });
    expect(byId.dirty.dirty).toContain("?? out.txt");
    expect(byId.dirty.dirty).toContain("(tracked bytes changed)");
    // The dirty check was put back before the next one ran.
    expect(proven(byId.after)).toBe(true);
    // stdin is closed: the read ends at once instead of hanging.
    expect(byId.stdin.timedOut).toBe(false);
    expect(result.checks.filter(proven).map((c) => c.id)).toEqual([
      "deps",
      "after",
      "stdin",
    ]);
    expect(verified(result)).toBe(true);
  });

  it("runs no check after a failed candidate", async () => {
    const bare = layout();
    const result = await verifySetup(exec, bare.root, "exit 1", {
      checks: [{ id: "test", run: "true", timeoutMs: 1000 }],
    });
    expect(result.checks).toEqual([]);
  });

  it("rejects with the abort when a check is aborted, and removes the worktree", async () => {
    const bare = layout();
    const started = path.join(bare.root, "started");
    const controller = new AbortController();
    const reason = new Error("stopped");
    const running = verifySetup(exec, bare.root, "true", {
      checks: [
        {
          id: "slow",
          run: `echo > '${started}'; sleep 600`,
          timeoutMs: 900_000,
        },
      ],
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true));
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    expect(extraWorktrees(bare)).toEqual([]);
  });
});
