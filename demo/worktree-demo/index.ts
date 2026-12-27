import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorktreeSnapshot } from "../../src/core/worktree/api.ts";
import { refreshWorktrees } from "../../src/session/worktrees/api.ts";

/** The widget key under the editor; setting it again replaces the line. */
const WIDGET_KEY = "worktree-demo";

const WALKTHROUGH = [
  "Worktree demo — pi started at the bare root and landed in the default worktree (main).",
  "The line under the editor is this harness reading the worktree snapshot through api.ts.",
  "",
  "0. g (from normal mode), or /git      git mode: j/k over the worktrees, enter switches, d/+/X/c act, r refreshes",
  "1. /git worktree                      picker; choose feature-greeting and watch the footer cwd change",
  "2. /git worktree switch main          the same command, with its verb",
  "3. /git worktree add topic/demo from main then /git worktree switch topic-demo",
  "4. ! echo note > note.txt   /git commit   commits everything pending (no message: a subagent drafts one)",
  "5. ! git -C ../main merge feature/clash   merging is git's own: this one conflicts in greeting.txt,",
  "   and `! git -C ../main merge --abort` clears it",
  "6. /git worktree remove               inside topic-demo: switches to main first, removes it and keeps the branch",
  "7. /git worktree default feature-greeting   sets the default; /git worktree default says which it is",
  "",
  "Everything lives under a temp directory that the launcher deletes on exit, sessions included.",
].join("\n");

/** One line: worktree, branch when it differs, default marker, count. */
export function statusLine(snapshot: WorktreeSnapshot | undefined): string {
  if (snapshot === undefined) return "⎇ not in a bare-repo worktree layout";
  if (snapshot.active === undefined) return "⎇ at the bare root";
  const active = snapshot.entries.find(
    (entry) => entry.path === snapshot.active,
  );
  const name = path.basename(snapshot.active);
  const parts = [name];
  if (active?.branch !== undefined && active.branch !== name) {
    parts.push(active.branch);
  }
  if (snapshot.default === snapshot.active) {
    parts.push("default");
  } else if (snapshot.default !== undefined) {
    parts.push(`default: ${path.basename(snapshot.default)}`);
  }
  parts.push(`${snapshot.entries.length} worktrees`);
  return `⎇ ${parts.join("  ·  ")}`;
}

/**
 * Harness for `session/worktrees`. `/worktree-demo` prints the walkthrough, the
 * `session_start` hook draws a status line under the editor from the
 * snapshot. The `modes/git` module supplies the git mode separately. The harness reads
 * that snapshot itself: pi gives every `-e` extension its own load graph,
 * so the `worktrees` store the module fills is a different instance from
 * the one this file imports.
 */
export default function worktreeDemoExtension(pi: ExtensionAPI): void {
  pi.registerCommand("worktree-demo", {
    description: "Print the worktree walkthrough",
    handler: async (_args, ctx) => {
      ctx.ui.notify(WALKTHROUGH, "info");
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const snapshot = await refreshWorktrees(pi, ctx.cwd);
    ctx.ui.setWidget(WIDGET_KEY, [statusLine(snapshot)], {
      placement: "belowEditor",
    });
  });
}
