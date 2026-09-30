import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertCheckoutAllowed,
  reserveUnoccupiedTarget,
} from "../../../src/core/worktree/access.ts";
import { addWorktree } from "../../../src/core/worktree/git.ts";
import { createBareRepo, exec } from "./fixture.ts";

const REF = "refs/heads/feature/active";

describe("unoccupied publication reservations", () => {
  it("excludes Orca checkout creation and switching until the reservation drains", async () => {
    const repo = createBareRepo();
    const owner = reserveUnoccupiedTarget(repo.commonDir, REF);
    try {
      expect(() => assertCheckoutAllowed(repo.commonDir, REF)).toThrow(
        "reserved",
      );
      await expect(
        addWorktree(exec, repo, "feature/active", "main"),
      ).rejects.toThrow("is held");
      owner.release();
      expect(() => assertCheckoutAllowed(repo.commonDir, REF)).not.toThrow();
      const added = await addWorktree(exec, repo, "feature/active", "main");
      expect(added.branch).toBe("feature/active");
    } finally {
      owner.release();
      repo.cleanup();
    }
  });

  it("allows a checkout over a stale reservation, which it then takes over", async () => {
    const repo = createBareRepo();
    try {
      const owner = reserveUnoccupiedTarget(repo.commonDir, REF);
      // Its owner crashed: the beat stopped long ago and its pid is gone.
      const file = path.join(owner.directory, "owner.json");
      const record = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(
        file,
        JSON.stringify({ ...record, pid: 999_999_999, token: randomUUID() }),
      );
      // No longer ours: release only stops beating it.
      owner.release();
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(file, old, old);
      expect(() => assertCheckoutAllowed(repo.commonDir, REF)).not.toThrow();
      const added = await addWorktree(exec, repo, "feature/active", "main");
      expect(added.branch).toBe("feature/active");
      expect(fs.existsSync(owner.directory)).toBe(false);
    } finally {
      repo.cleanup();
    }
  });
});
