import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCommand } from "../modal/api.ts";
import { refreshWorktrees } from "./api.ts";
import { runCommitCommand, runWorktreeCommand } from "./commands.ts";
import { autoSwitchEnabled, locateRepo } from "./git.ts";

/**
 * Anchor for the function that dispatches a `/worktree …` line into the
 * current session. The modal registry outlives this module's evaluation
 * (it lives on `globalThis`, and a worktree switch re-imports the
 * extension), so the `:wt` command registered by an earlier evaluation
 * survives with a stale `pi` in its closure. It reads the dispatcher from
 * here at execute time instead, and every wiring pass installs the live one
 * before anything else it does.
 */
const DISPATCH_KEY: unique symbol = Symbol.for("orca.pi/worktree-dispatch");

type Dispatch = (line: string) => void;

function installDispatcher(pi: ExtensionAPI): void {
  const holder = globalThis as Record<symbol, Dispatch | undefined>;
  holder[DISPATCH_KEY] = (line) => {
    pi.sendUserMessage(line, { expandPromptTemplates: true });
  };
}

function dispatch(line: string): void {
  const holder = globalThis as Record<symbol, Dispatch | undefined>;
  const send = holder[DISPATCH_KEY];
  if (send === undefined) {
    throw new Error("worktree dispatcher is not installed");
  }
  send(line);
}

/** Registers `:wt`, tolerating the registration an earlier evaluation left behind. */
function registerModalCommand(): void {
  try {
    registerCommand({
      name: "wt",
      description: "Worktrees: :wt [switch|default|add|remove|merge] …",
      execute: (args) => {
        dispatch(args.trim() === "" ? "/worktree" : `/worktree ${args.trim()}`);
      },
    });
  } catch {
    // Already registered by an earlier evaluation of this module in the same
    // process; that definition dispatches through the anchor too.
  }
}

/**
 * Core module of the orca.pi extension: bare-repo worktrees as a first-class
 * citizen. Registers `/worktree` (picker, switch, default, add, remove,
 * merge), `/commit`, the modal `:wt` alias, the `--worktree <name>` flag,
 * and the `session_start` hook that fills the `worktrees` store from git
 * and, at startup only, lands the session in a worktree when pi was
 * launched at the bare root.
 */
export default function worktreeExtension(pi: ExtensionAPI): void {
  installDispatcher(pi);
  pi.registerCommand("worktree", {
    description: "Switch, add, remove, and merge bare-repo worktrees",
    handler: (args, ctx) => runWorktreeCommand(pi, ctx, args),
  });
  pi.registerCommand("commit", {
    description:
      "Commit pending changes, drafting the message when none is given",
    handler: (args, ctx) => runCommitCommand(pi, ctx, args),
  });
  pi.registerFlag("worktree", {
    description: "Land in this worktree of the bare repo at startup",
    type: "string",
  });
  registerModalCommand();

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
        dispatch(pending);
      } catch {
        // stale runtime
      }
    }, 0);
  });
}
