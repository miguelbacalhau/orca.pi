import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  registerSlashAlias,
  runCommand,
  type VerbTable,
} from "../../core/modal/api.ts";
import { registerNotices } from "../../core/notice/api.ts";
import { autoSwitchEnabled, locateRepo } from "../../core/worktree/api.ts";
import {
  runCommitCommand,
  runWorktreeCommand,
  WORKTREE_DESCRIPTION,
  WORKTREE_VERBS,
  worktreeArgumentCompletions,
} from "./commands.ts";
import { GIT, WORKTREE_NOTICE } from "./notice.ts";
import { refreshWorktrees } from "./store.ts";

/**
 * Session module of the orca.pi extension: bare-repo worktrees as a
 * first-class citizen. Registers `/worktree` (picker, switch, default, add, remove,
 * merge, init), `/commit`, the modal `/worktree` alias and its short form `/wt`,
 * the `--worktree <name>` flag, the git-voiced notices those commands leave in
 * the transcript, and the `session_start` hook that fills the
 * `worktrees` store from git and, at startup only, lands the session in a
 * worktree when pi was launched at the bare root.
 *
 * `/worktree` gets argument completion for free, because pi's provider looks
 * the `/` command up by the name typed on the command line; `/wt` is there for
 * typing speed and completes nothing after its name, though it carries the
 * same verb table, so the cmd line highlights `/wt switch` like
 * `/worktree switch`.
 */
export default function worktreeExtension(pi: ExtensionAPI): void {
  pi.registerCommand("worktree", {
    description: WORKTREE_DESCRIPTION,
    handler: (args, ctx) =>
      runCommand(ctx, (ctx) => runWorktreeCommand(pi, ctx, args)),
    getArgumentCompletions: worktreeArgumentCompletions,
  });
  pi.registerCommand("commit", {
    description:
      "Commit pending changes, drafting the message when none is given",
    handler: (args, ctx) =>
      runCommand(ctx, (ctx) => runCommitCommand(pi, ctx, args)),
  });
  pi.registerFlag("worktree", {
    description: "Land in this worktree of the bare repo at startup",
    type: "string",
  });
  const description =
    "Worktrees: /worktree [switch|default|add|remove|merge|init] …";
  const verbs: VerbTable = { names: WORKTREE_VERBS };
  registerSlashAlias(pi, { name: "worktree", description, verbs });
  registerSlashAlias(pi, {
    name: "wt",
    target: "worktree",
    description,
    verbs,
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
      line = `/worktree switch ${flag}`;
    } else if (
      location.kind === "root" &&
      (await autoSwitchEnabled(pi, snapshot.commonDir))
    ) {
      line =
        snapshot.default === undefined
          ? "/worktree"
          : `/worktree switch ${path.basename(snapshot.default)}`;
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
