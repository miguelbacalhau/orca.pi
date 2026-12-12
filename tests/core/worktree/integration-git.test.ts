import { describe, expect, it } from "vitest";
import type { Exec } from "../../../src/core/execution/api.ts";
import { integrationGit } from "../../../src/core/worktree/integration-git.ts";
import { createBareRepo, exec } from "./fixture.ts";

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
