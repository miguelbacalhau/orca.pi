import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { Exec } from "../../../src/core/execution/api.ts";
import { integrationGit } from "../../../src/core/worktree/integration-git.ts";
import { commitFile, createBareRepo, exec, git } from "./fixture.ts";

describe("integration worktree registry operations", () => {
  it("serializes clients in the same repository and releases the queue after failure", async () => {
    const repo = createBareRepo();
    try {
      let active = 0;
      let maximum = 0;
      const calls: string[] = [];
      const observed: Exec = {
        exec: async (command, args, options) => {
          const index = args.indexOf("worktree");
          if (index === -1) return exec.exec(command, args, options);
          active++;
          maximum = Math.max(maximum, active);
          calls.push(args[index + 1]);
          await new Promise((resolve) => setTimeout(resolve, 10));
          active--;
          return {
            code: args[index + 1] === "remove" ? 1 : 0,
            stdout: "",
            stderr: "simulated failure",
            killed: false,
            truncated: false,
          };
        },
      };
      const first = integrationGit(observed, repo.commonDir);
      const second = integrationGit(observed, repo.main);
      const results = await Promise.allSettled([
        first.createWorktree({ path: "/unused", branch: "main" }),
        second.removeWorktree("/unused"),
        first.occupied("refs/heads/main"),
      ]);
      expect(maximum).toBe(1);
      expect(calls.sort()).toEqual(["add", "list", "remove"]);
      expect(results.map((result) => result.status)).toEqual([
        "fulfilled",
        "rejected",
        "fulfilled",
      ]);
      await expect(second.pruneWorktrees()).resolves.toBeUndefined();
    } finally {
      repo.cleanup();
    }
  });

  it("makes every registry change durable", async () => {
    const repo = createBareRepo();
    try {
      const seen: string[][] = [];
      const recording: Exec = {
        exec: async (command, args, options) => {
          if (args.includes("worktree")) seen.push(args);
          return exec.exec(command, args, options);
        },
      };
      const git = integrationGit(recording, repo.main);
      const directory = `${repo.root}/durable`;
      await git.createWorktree({
        path: directory,
        detach: true,
        commit: "main",
      });
      await git.removeWorktree(directory);
      await git.pruneWorktrees();
      expect(seen.map((args) => args.slice(0, 6))).toEqual(
        ["add", "remove", "prune"].map((verb) => [
          "-c",
          "core.fsync=all",
          "-c",
          "core.fsyncMethod=fsync",
          "worktree",
          verb,
        ]),
      );
    } finally {
      repo.cleanup();
    }
  });

  it("refuses git worktree through run, so no caller bypasses the typed operations", async () => {
    const repo = createBareRepo();
    try {
      const git = integrationGit(exec, repo.main);
      await expect(git.run(["worktree", "list"])).rejects.toThrow(
        /createWorktree, removeWorktree, or pruneWorktrees/,
      );
      await expect(git.run(["rev-parse", "HEAD"])).resolves.toMatch(
        /^[0-9a-f]{40}$/,
      );
    } finally {
      repo.cleanup();
    }
  });
});

describe("trackedDigest", () => {
  /** The digest as it is defined: over two listings, asked for one by one. */
  const defined = (cwd: string): string => {
    const digest = createHash("sha256");
    digest.update(git(cwd, "ls-files", "-v", "-z"));
    const entries = git(cwd, "ls-files", "--stage", "-z");
    for (const entry of entries.split("\0").filter(Boolean)) {
      const file = path.join(cwd, entry.slice(entry.indexOf("\t") + 1));
      const stat = fs.lstatSync(file);
      const bytes = stat.isSymbolicLink()
        ? fs.readlinkSync(file, { encoding: "buffer" })
        : fs.readFileSync(file);
      digest.update(JSON.stringify([entry, stat.mode & 0o111, bytes.length]));
      digest.update(bytes);
    }
    return digest.digest("hex");
  };

  it("is the digest of the staged entries, their flags and the files' bytes, from one listing", async () => {
    const repo = createBareRepo();
    try {
      const cwd = repo.main;
      const tracked = integrationGit(exec, cwd);
      const asked: string[][] = [];
      const counting = integrationGit(
        {
          exec: (command, args, options) => {
            asked.push(args);
            return exec.exec(command, args, options);
          },
        },
        cwd,
      );
      commitFile(cwd, "plain.txt", "plain\n");
      commitFile(cwd, "dir/a name with spaces.txt", "spaces\n");
      commitFile(cwd, "quiet.txt", "quiet\n");
      commitFile(cwd, "sparse.txt", "sparse\n");
      fs.writeFileSync(path.join(cwd, "run.sh"), "#!/bin/sh\n", {
        mode: 0o755,
      });
      fs.symlinkSync("plain.txt", path.join(cwd, "link"));
      git(cwd, "add", "-A");
      const staged = await counting.trackedDigest(cwd);
      expect(staged).toBe(defined(cwd));
      expect(asked.filter((args) => args.includes("ls-files"))).toHaveLength(1);

      // Each flag is in the digest, as is a change git is told not to look for.
      git(cwd, "update-index", "--assume-unchanged", "quiet.txt");
      const assumed = await tracked.trackedDigest(cwd);
      expect(assumed).toBe(defined(cwd));
      expect(assumed).not.toBe(staged);
      git(cwd, "update-index", "--skip-worktree", "sparse.txt");
      const skipped = await tracked.trackedDigest(cwd);
      expect(skipped).toBe(defined(cwd));
      expect(skipped).not.toBe(assumed);
      fs.writeFileSync(path.join(cwd, "quiet.txt"), "loud\n");
      const rewritten = await tracked.trackedDigest(cwd);
      expect(rewritten).toBe(defined(cwd));
      expect(rewritten).not.toBe(skipped);
    } finally {
      repo.cleanup();
    }
  });

  it("is the same over an entry that is unmerged, which is listed once per stage", async () => {
    const repo = createBareRepo();
    try {
      const cwd = repo.main;
      commitFile(cwd, "both.txt", "base\n");
      git(cwd, "checkout", "-q", "-b", "other");
      commitFile(cwd, "both.txt", "theirs\n");
      git(cwd, "checkout", "-q", "main");
      commitFile(cwd, "both.txt", "ours\n");
      expect(() => git(cwd, "merge", "-q", "other")).toThrow();
      expect(git(cwd, "ls-files", "--stage")).toMatch(/ 3\tboth\.txt$/);
      expect(await integrationGit(exec, cwd).trackedDigest(cwd)).toBe(
        defined(cwd),
      );
    } finally {
      repo.cleanup();
    }
  });
});
