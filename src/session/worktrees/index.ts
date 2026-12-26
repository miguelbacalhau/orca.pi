import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerNotices } from "../../core/notice/api.ts";
import { autoSwitchEnabled, locateRepo } from "../../core/worktree/api.ts";
import { GIT, WORKTREE_NOTICE } from "./notice.ts";
import { refreshWorktrees } from "./store.ts";

/**
 * Session module of the orca.pi extension: bare-repo worktrees as a
 * first-class citizen. Registers the `--worktree <name>` flag, the git-voiced
 * notices its commands leave in the transcript, and the `session_start` hook
 * that fills the `worktrees` store from git and, at startup only, lands the
 * session in a worktree when pi was launched at the bare root. Its commands,
 * `/git worktree` and `/git commit`, are registered by `session/git`, which
 * owns `/git`.
 */
export default function worktreeExtension(pi: ExtensionAPI): void {
  pi.registerFlag("worktree", {
    description: "Land in this worktree of the bare repo at startup",
    type: "string",
  });
  registerNotices(pi, WORKTREE_NOTICE, GIT);

  pi.on("session_start", async (event, ctx) => {
    const location = await locateRepo(pi, ctx.cwd);
    const snapshot = await refreshWorktrees(pi, ctx.cwd, location);
    if (
      event.reason !== "startup" ||
      ctx.mode !== "tui" ||
      snapshot === undefined
    ) {
      // Only a fresh interactive launch moves the session: reload, new,
      // resume, and fork keep the directory the user is in, and outside the
      // TUI pi has no session switching to speak of.
      return;
    }

    let line: string | undefined;
    const flag = pi.getFlag("worktree");
    if (typeof flag === "string" && flag !== "") {
      line = `/git worktree switch ${flag}`;
    } else if (
      location.kind === "root" &&
      (await autoSwitchEnabled(pi, snapshot.commonDir))
    ) {
      line =
        snapshot.default === undefined
          ? "/git worktree"
          : `/git worktree switch ${path.basename(snapshot.default)}`;
    }
    if (line === undefined) return;

    // The switch replaces the runtime that is still finishing this
    // `session_start` emit, so it is deferred past the current task rather
    // than dispatched from inside the handler. Should the runtime be gone by
    // then (the session was replaced or shut down first), there is nothing
    // left to move and nobody to tell.
    const pending = line;
    setTimeout(() => {
      try {
        pi.sendUserMessage(pending, { expandPromptTemplates: true });
      } catch {
        // stale runtime
      }
    }, 0);
  });
}
