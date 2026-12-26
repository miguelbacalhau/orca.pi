import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { isScratchName, scratchName } from "../../../src/core/worktree/api.ts";
import { slugForBranch } from "../../../src/core/worktree/porcelain.ts";

describe("scratchName", () => {
  it("marks a temporary checkout by a name no branch can give a worktree", () => {
    const name = scratchName("doctor-1a2b");
    expect(name).toBe("orca..doctor-1a2b");
    expect(isScratchName(name)).toBe(true);
    // git itself refuses the branch, so `/git worktree add` cannot make one.
    expect(() =>
      execFileSync("git", ["check-ref-format", "--branch", name], {
        stdio: "ignore",
      }),
    ).toThrow();
    // An objective's worktree, and branches that look close, are nobody's scratch.
    for (const branch of ["orca-spike-x", "orca/spike", "orca.spike", "main"])
      expect(isScratchName(slugForBranch(branch))).toBe(false);
  });
});
