import * as path from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { assertCheckoutAllowed } from "./access.ts";
import {
  type PreparedSession,
  prepareSession,
  removeSessionFile,
} from "./session.ts";
import type { WorktreeSnapshot } from "./types.ts";

/** What the switch primitive does with session files; replaced by tests. */
export interface SwitchDeps {
  prepare(
    current: ExtensionCommandContext["sessionManager"],
    targetCwd: string,
  ): PreparedSession;
  unlink(file: string): void;
}

const defaultDeps: SwitchDeps = {
  prepare: (current, targetCwd) => prepareSession(current, targetCwd),
  unlink: removeSessionFile,
};

export type SwitchOutcome = "switched" | "already-there" | "cancelled";

/** The context `switchSession` hands `withSession`: pi does not export the name. */
export type ReplacedSessionContext = Parameters<
  NonNullable<
    NonNullable<
      Parameters<ExtensionCommandContext["switchSession"]>[1]
    >["withSession"]
  >
>[0];

/**
 * Moves the session into the worktree at `targetPath`.
 *
 * pi has no `chdir`: cwd is a property of a session, so the move is a
 * `switchSession` into a session file whose header names the target. The
 * old file is unlinked only inside `withSession`, after pi has torn the old
 * runtime down and opened the new file — a cancelled switch leaves it
 * untouched and drops the prepared copy instead, and a crash between the
 * fork and the unlink leaves two copies, which is the safe direction.
 *
 * The extension is re-imported for the new cwd, so `pi`, `ctx`, and every
 * store of the calling instance are stale once this resolves. Work that must
 * happen after landing goes in `afterSwitch`, which receives the replacement
 * session's own context. The new instance's `session_start` rebuilds the
 * store from git; nothing here refreshes the dead one.
 */
export async function switchToWorktree(
  ctx: ExtensionCommandContext,
  snapshot: WorktreeSnapshot,
  targetPath: string,
  afterSwitch?: (ctx: ReplacedSessionContext) => Promise<void>,
  deps: SwitchDeps = defaultDeps,
): Promise<SwitchOutcome> {
  const target = path.resolve(targetPath);
  if (
    snapshot.active !== undefined &&
    path.resolve(snapshot.active) === target
  ) {
    return "already-there";
  }
  const entry = snapshot.entries.find((e) => path.resolve(e.path) === target);
  if (entry === undefined) {
    throw new Error(
      `${targetPath} is not a registered worktree of ${snapshot.commonDir}`,
    );
  }

  if (entry.branch)
    assertCheckoutAllowed(snapshot.commonDir, `refs/heads/${entry.branch}`);
  const prepared = deps.prepare(ctx.sessionManager, entry.path);
  const result = await ctx.switchSession(prepared.file, {
    withSession: async (next) => {
      if (prepared.forkedFrom !== undefined) {
        deps.unlink(prepared.forkedFrom);
      }
      next.ui.notify(`Switched to ${entry.name}`, "info");
      await afterSwitch?.(next);
    },
  });
  if (result.cancelled) {
    // Nothing opened the prepared file, so it is a stray copy; the old file
    // is still the live session and stays.
    deps.unlink(prepared.file);
    return "cancelled";
  }
  return "switched";
}
