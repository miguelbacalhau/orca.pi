import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCommand } from "../modal/api.ts";
import { runPrCommand } from "./commands.ts";

/**
 * Anchor for the function that dispatches a `/pr …` line into the current
 * session, on the same reasoning as `core/worktree`'s: the modal registry
 * lives on `globalThis` and outlives this module's evaluation, so the `:pr`
 * command registered by an earlier evaluation survives with a stale `pi` in
 * its closure. It reads the dispatcher from here at execute time instead,
 * and every wiring pass installs the live one first.
 */
const DISPATCH_KEY: unique symbol = Symbol.for("orca.pi/github-dispatch");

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
    throw new Error("github dispatcher is not installed");
  }
  send(line);
}

/** Registers `:pr`, tolerating the registration an earlier evaluation left behind. */
function registerModalCommand(): void {
  try {
    registerCommand({
      name: "pr",
      description:
        "Pull requests: :pr [show|comments|checks|web|create|ready] …",
      execute: (args) => {
        dispatch(args.trim() === "" ? "/pr" : `/pr ${args.trim()}`);
      },
    });
  } catch {
    // Already registered by an earlier evaluation of this module in the same
    // process; that definition dispatches through the anchor too.
  }
}

/**
 * Core module of the orca.pi extension: the active worktree's pull request,
 * through `gh`. Registers `/pr` and the modal `:pr` alias, and deliberately
 * registers no `session_start` handler — every session replacement, a
 * worktree switch included, re-imports this module, and paying a `gh` round
 * trip per switch for a surface that may never be opened is the wrong
 * trade. The capability probe and the first fetch are lazy, and everything
 * here degrades silently when `gh`, auth, or a GitHub `origin` is missing.
 */
export default function githubExtension(pi: ExtensionAPI): void {
  installDispatcher(pi);
  pi.registerCommand("pr", {
    description: "Show, refresh, create, and publish the branch's pull request",
    handler: (args, ctx) => runPrCommand(pi, ctx, args),
  });
  registerModalCommand();
}
