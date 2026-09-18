import { describe, expect, it } from "vitest";
import {
  assertCheckoutAllowed,
  reserveUnoccupiedTarget,
} from "../../../src/core/worktree/access.ts";
import { addWorktree } from "../../../src/core/worktree/git.ts";
import { createBareRepo, exec } from "./fixture.ts";

describe("unoccupied publication reservations", () => {
  it("excludes Orca checkout creation and switching until the reservation drains", async () => {
    const repo = createBareRepo();
    const owner = reserveUnoccupiedTarget(
      repo.commonDir,
      "refs/heads/feature/active",
    );
    try {
      expect(() =>
        assertCheckoutAllowed(repo.commonDir, "refs/heads/feature/active"),
      ).toThrow("reserved");
      await expect(
        addWorktree(exec, repo, "feature/active", "main"),
      ).rejects.toThrow("ownership exists");
      owner.release();
      expect(() =>
        assertCheckoutAllowed(repo.commonDir, "refs/heads/feature/active"),
      ).not.toThrow();
      const added = await addWorktree(exec, repo, "feature/active", "main");
      expect(added.branch).toBe("feature/active");
    } finally {
      owner.release();
      repo.cleanup();
    }
  });
});
