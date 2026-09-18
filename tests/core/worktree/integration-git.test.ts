import { describe, expect, it } from "vitest";
import { integrationGit } from "../../../src/core/worktree/integration-git.ts";
import type { Exec } from "../../../src/core/worktree/types.ts";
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
          };
        },
      };
      const first = integrationGit(observed, repo.commonDir);
      const second = integrationGit(observed, repo.main);
      const results = await Promise.allSettled([
        first.run(["worktree", "add", "/unused", "main"]),
        second.run(["worktree", "remove", "/unused"]),
        first.run(["worktree", "list", "--porcelain"]),
      ]);
      expect(maximum).toBe(1);
      expect(calls.sort()).toEqual(["add", "list", "remove"]);
      expect(results.map((result) => result.status)).toEqual([
        "fulfilled",
        "rejected",
        "fulfilled",
      ]);
      await expect(second.run(["worktree", "list"])).resolves.toBe("");
    } finally {
      repo.cleanup();
    }
  });
});
