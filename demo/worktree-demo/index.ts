import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMode } from "../../core/modal/api.ts";
import {
  refreshWorktrees,
  type WorktreeSnapshot,
} from "../../core/worktree/api.ts";
import { createGitMode, installGitModeHost } from "./git-mode.ts";

/** The widget key under the editor; setting it again replaces the line. */
const WIDGET_KEY = "worktree-demo";

const WALKTHROUGH = [
  "Worktree demo — pi started at the bare root and landed in the default worktree (main).",
  "The line under the editor is this harness reading the worktree snapshot through api.ts.",
  "",
  "0. g (from normal mode)               git mode: j/k over the worktrees, enter switches, d/a/x/m/c act, r refreshes",
  "1. /worktree                          picker; choose feature-greeting and watch the footer cwd change",
  "2. :wt switch main                    the modal alias dispatches the same command",
  "3. /worktree add topic/demo from main then confirm the switch into topic-demo",
  "4. ! echo note > note.txt   /commit   commits everything pending (no message: a subagent drafts one)",
  "5. /worktree merge feature-greeting   merges cleanly into main; then /worktree merge feature-clash",
  "   reports the conflict in greeting.txt — run `! git -C ../main merge --abort` to clear it",
  "6. /worktree remove                   inside topic-demo: switches to main first, then asks about the branch",
  "7. /worktree default feature-greeting then quit and `bun run demo:worktree` again to land there",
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

/** Registers the `git` mode, tolerating the registration an earlier evaluation left behind. */
function registerGitMode(): void {
  try {
    registerMode(createGitMode());
  } catch {
    // Already registered by an earlier evaluation of this harness in the
    // same process; that definition reads the live host from the anchor.
  }
}

/**
 * Harness for `core/worktree`. `/worktree-demo` prints the walkthrough, the
 * `session_start` hook draws a status line under the editor from the
 * snapshot, and the `git` mode (`g` from normal mode) is a panel over the
 * same data with keys that dispatch `/worktree …` lines. The harness reads
 * that snapshot itself: pi gives every `-e` extension its own load graph,
 * so the `worktrees` store the module fills is a different instance from
 * the one this file imports.
 */
export default function worktreeDemoExtension(pi: ExtensionAPI): void {
  installGitModeHost(pi);
  registerGitMode();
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
