import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import {
  type ReplacedSessionContext,
  type SwitchDeps,
  switchToWorktree,
} from "../../../src/session/worktrees/switch.ts";

const snapshot: WorktreeSnapshot = {
  root: "/repo",
  commonDir: "/repo/.bare",
  active: "/repo/main",
  default: "/repo/main",
  scratch: [],
  entries: [
    {
      path: "/repo/main",
      name: "main",
      head: "a",
      branch: "main",
      locked: false,
      lockedReason: undefined,
    },
    {
      path: "/repo/feature",
      name: "feature",
      head: "b",
      branch: "feature/x",
      locked: false,
      lockedReason: undefined,
    },
  ],
};

/** A command context whose `switchSession` records the call and runs `withSession`. */
function fakeCtx(opts: { cancelled?: boolean } = {}) {
  const log: string[] = [];
  const notify = vi.fn();
  const switchSession = vi.fn(
    async (
      file: string,
      options?: {
        withSession?: (next: ReplacedSessionContext) => Promise<void>;
      },
    ) => {
      log.push(`switch ${file}`);
      if (opts.cancelled) return { cancelled: true };
      await options?.withSession?.({
        ui: { notify },
      } as unknown as ReplacedSessionContext);
      return { cancelled: false };
    },
  );
  const ctx = {
    sessionManager: { getSessionFile: () => "/sessions/old.jsonl" },
    switchSession,
  } as unknown as ExtensionCommandContext;
  return { ctx, log, notify, switchSession };
}

function fakeDeps(log: string[]): SwitchDeps {
  return {
    prepare: (current, targetCwd) => {
      const source = current.getSessionFile();
      log.push(`prepare ${targetCwd} from ${source}`);
      return { file: "/sessions/new.jsonl", forkedFrom: source };
    },
    unlink: (file) => {
      log.push(`unlink ${file}`);
    },
    hold: () => {
      log.push("hold");
      let held = true;
      return () => {
        if (held) log.push("release");
        held = false;
      };
    },
  };
}

describe("switchToWorktree", () => {
  it("prepares, switches, then unlinks the old file inside withSession", async () => {
    const { ctx, log, notify } = fakeCtx();
    const after = vi.fn(async () => {
      log.push("after");
    });
    const outcome = await switchToWorktree(
      ctx,
      snapshot,
      "/repo/feature",
      after,
      fakeDeps(log),
    );
    expect(outcome).toBe("switched");
    expect(log).toEqual([
      "prepare /repo/feature from /sessions/old.jsonl",
      "hold",
      "switch /sessions/new.jsonl",
      "unlink /sessions/old.jsonl",
      "release",
      "after",
    ]);
    expect(notify).toHaveBeenCalledWith("Switched to feature", "info");
    expect(after).toHaveBeenCalledOnce();
  });

  it("keeps the old file and drops the prepared copy on a cancelled switch", async () => {
    const { ctx, log } = fakeCtx({ cancelled: true });
    const outcome = await switchToWorktree(
      ctx,
      snapshot,
      "/repo/feature",
      undefined,
      fakeDeps(log),
    );
    expect(outcome).toBe("cancelled");
    expect(log).toEqual([
      "prepare /repo/feature from /sessions/old.jsonl",
      "hold",
      "switch /sessions/new.jsonl",
      "release",
      "unlink /sessions/new.jsonl",
    ]);
  });

  it("never unlinks when there was no file to fork", async () => {
    const { ctx, log } = fakeCtx();
    const deps: SwitchDeps = {
      prepare: () => ({ file: "/sessions/new.jsonl", forkedFrom: undefined }),
      unlink: (file) => {
        log.push(`unlink ${file}`);
      },
      hold: () => () => {},
    };
    await switchToWorktree(ctx, snapshot, "/repo/feature", undefined, deps);
    expect(log).toEqual(["switch /sessions/new.jsonl"]);
  });

  it("is a no-op for the active worktree", async () => {
    const { ctx, log, switchSession } = fakeCtx();
    expect(
      await switchToWorktree(
        ctx,
        snapshot,
        "/repo/main/",
        undefined,
        fakeDeps(log),
      ),
    ).toBe("already-there");
    expect(switchSession).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });

  it("refuses a path that is not a registered worktree", async () => {
    const { ctx, log, switchSession } = fakeCtx();
    await expect(
      switchToWorktree(
        ctx,
        snapshot,
        "/repo/elsewhere",
        undefined,
        fakeDeps(log),
      ),
    ).rejects.toThrow(/not a registered worktree/);
    expect(switchSession).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });
});
