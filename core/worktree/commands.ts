import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { pick } from "../picker/api.ts";
import { spawnAgent } from "../subagents/api.ts";
import {
  commit,
  mergeWorktree,
  refreshWorktrees,
  resolveWorktree,
  switchToWorktree,
} from "./api.ts";
import {
  commitDrafter,
  commitDraftPrompt,
  commitMessageSchema,
} from "./commit-agent.ts";
import {
  addWorktree,
  deleteBranch,
  isDirty,
  locateRepo,
  removeWorktree,
  setDefaultWorktree,
  stagedFiles,
} from "./git.ts";
import { removeSessionDir } from "./session.ts";
import type { MergeResult } from "./types.ts";

/** The parsed form of `/worktree <args>`. */
export type WorktreeCommand =
  | { kind: "pick" }
  | { kind: "switch"; target: string }
  | { kind: "default"; target: string | undefined }
  | { kind: "add"; branch: string; from: string | undefined }
  | { kind: "remove"; target: string | undefined }
  | { kind: "merge"; source: string; into: string | undefined }
  | { kind: "help"; error: string | undefined };

export const WORKTREE_USAGE = [
  "/worktree                       pick a worktree to switch to",
  "/worktree switch <name>         switch to a worktree",
  "/worktree default [<name>]      show or set the default worktree",
  "/worktree add <branch> [from <ref>]  add a worktree for a branch",
  "/worktree remove [<name>]       remove a worktree",
  "/worktree merge <name> [into <name>]  merge a worktree's branch",
].join("\n");

/** Splits `/worktree` arguments into a command; never throws. */
export function parseWorktreeArgs(args: string): WorktreeCommand {
  const words = args
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "");
  const [verb, ...rest] = words;
  const help = (error?: string): WorktreeCommand => ({ kind: "help", error });
  switch (verb) {
    case undefined:
      return { kind: "pick" };
    case "switch":
      return rest.length === 1 && rest[0] !== undefined
        ? { kind: "switch", target: rest[0] }
        : help("switch takes exactly one worktree name");
    case "default":
      return rest.length <= 1
        ? { kind: "default", target: rest[0] }
        : help("default takes at most one worktree name");
    case "add": {
      const [branch, fromWord, ref, ...extra] = rest;
      if (branch === undefined) return help("add needs a branch name");
      if (fromWord === undefined)
        return { kind: "add", branch, from: undefined };
      if (fromWord !== "from" || ref === undefined || extra.length > 0) {
        return help("usage: add <branch> [from <ref>]");
      }
      return { kind: "add", branch, from: ref };
    }
    case "remove":
      return rest.length <= 1
        ? { kind: "remove", target: rest[0] }
        : help("remove takes at most one worktree name");
    case "merge": {
      const [source, intoWord, into, ...extra] = rest;
      if (source === undefined) return help("merge needs a source worktree");
      if (intoWord === undefined)
        return { kind: "merge", source, into: undefined };
      if (intoWord !== "into" || into === undefined || extra.length > 0) {
        return help("usage: merge <name> [into <name>]");
      }
      return { kind: "merge", source, into };
    }
    case "help":
      return help();
    default:
      return help(`unknown subcommand "${verb}"`);
  }
}

function describeMerge(
  result: MergeResult,
  source: string,
  into: string,
): string {
  switch (result.status) {
    case "merged":
      return `Merged ${source} into ${into} (${result.sha.slice(0, 7)})`;
    case "up-to-date":
      return `${into} already contains ${source}`;
    case "conflict":
      return `Merge of ${source} into ${into} has conflicts in ${into}:\n${result.conflicts.join("\n")}`;
  }
}

/**
 * `/worktree`: the one slash command that owns every switch. Modal `:wt`
 * and the startup hook dispatch to it through `pi.sendUserMessage`, so the
 * fragile part — a session replacement — exists in exactly one place.
 */
export async function runWorktreeCommand(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
): Promise<void> {
  const command = parseWorktreeArgs(args);
  if (command.kind === "help") {
    ctx.ui.notify(
      command.error === undefined
        ? WORKTREE_USAGE
        : `${command.error}\n${WORKTREE_USAGE}`,
      command.error === undefined ? "info" : "error",
    );
    return;
  }

  const location = await locateRepo(pi, ctx.cwd);
  const snapshot = await refreshWorktrees(pi, ctx.cwd, location);
  if (location.kind === "none" || snapshot === undefined) {
    ctx.ui.notify(
      `/worktree: ${location.kind === "none" ? location.reason : "no snapshot"}`,
      "warning",
    );
    return;
  }

  const resolve = (ref: string) => {
    const entry = resolveWorktree(snapshot, ref);
    if (entry === undefined) {
      throw new Error(
        `unknown worktree "${ref}"; registered: ${snapshot.entries.map((e) => e.name).join(", ")}`,
      );
    }
    return entry;
  };
  const switchTo = async (targetPath: string, current = snapshot) => {
    await ctx.waitForIdle();
    const outcome = await switchToWorktree(ctx, current, targetPath);
    if (outcome === "already-there") {
      ctx.ui.notify(`Already in ${path.basename(targetPath)}`, "info");
    }
  };

  switch (command.kind) {
    case "pick": {
      if (ctx.mode !== "tui") {
        throw new Error(
          `/worktree picker requires TUI mode, but the current mode is "${ctx.mode}"`,
        );
      }
      const chosen = await pick(ctx, {
        title: "Switch worktree",
        options: snapshot.entries.map((entry) => ({
          value: entry.path,
          label: entry.name,
          description: [
            entry.branch ?? "detached",
            entry.path === snapshot.active ? "active" : undefined,
            entry.path === snapshot.default ? "default" : undefined,
          ]
            .filter((part) => part !== undefined)
            .join(" · "),
        })),
      });
      if (chosen !== undefined) {
        await switchTo(chosen.value);
      }
      return;
    }
    case "switch":
      await switchTo(resolve(command.target).path);
      return;
    case "default": {
      if (command.target === undefined) {
        ctx.ui.notify(
          snapshot.default === undefined
            ? "No default worktree set"
            : `Default worktree: ${path.basename(snapshot.default)}`,
          "info",
        );
        return;
      }
      const entry = resolve(command.target);
      await setDefaultWorktree(pi, snapshot.commonDir, entry.name);
      await refreshWorktrees(pi, ctx.cwd, location);
      ctx.ui.notify(`Default worktree: ${entry.name}`, "info");
      return;
    }
    case "add": {
      const added = await addWorktree(
        pi,
        snapshot,
        command.branch,
        command.from,
      );
      const refreshed = await refreshWorktrees(pi, ctx.cwd, location);
      const go = await ctx.ui.confirm(
        "Worktree added",
        `Added ${added.name} on ${added.branch ?? "detached HEAD"}. Switch to it?`,
      );
      if (go) {
        // The pre-add snapshot does not list the new checkout.
        await switchTo(added.path, refreshed ?? snapshot);
      }
      return;
    }
    case "remove": {
      const targetRef = command.target ?? snapshot.active;
      if (targetRef === undefined) {
        throw new Error("remove needs a worktree name when not inside one");
      }
      const entry = resolve(targetRef);
      if (entry.path === snapshot.default) {
        throw new Error(
          `${entry.name} is the default worktree; set another default first`,
        );
      }
      if (entry.path === snapshot.active) {
        if (snapshot.default === undefined) {
          throw new Error(
            "cannot remove the active worktree without a default to switch to; set one first",
          );
        }
        // Leave first; the re-dispatched command runs in the new instance,
        // where this worktree is no longer the active one.
        await ctx.waitForIdle();
        await switchToWorktree(
          ctx,
          snapshot,
          snapshot.default,
          async (next) => {
            await next.sendUserMessage(`/worktree remove ${entry.name}`, {
              expandPromptTemplates: true,
            });
          },
        );
        return;
      }
      let force = false;
      if (await isDirty(pi, entry.path)) {
        force = await ctx.ui.confirm(
          "Uncommitted changes",
          `${entry.name} has uncommitted changes. Remove it and discard them?`,
        );
        if (!force) {
          ctx.ui.notify(`Kept ${entry.name}`, "info");
          return;
        }
      }
      await removeWorktree(pi, snapshot.commonDir, entry.path, { force });
      removeSessionDir(entry.path);
      let branchNote = "";
      if (entry.branch !== undefined) {
        const drop = await ctx.ui.confirm(
          "Delete branch",
          `Also delete branch ${entry.branch}?`,
        );
        if (drop) {
          try {
            await deleteBranch(pi, snapshot.commonDir, entry.branch);
            branchNote = ` and branch ${entry.branch}`;
          } catch (error) {
            branchNote = `; branch ${entry.branch} kept (${String(error)})`;
          }
        }
      }
      await refreshWorktrees(pi, ctx.cwd, location);
      ctx.ui.notify(`Removed ${entry.name}${branchNote}`, "info");
      return;
    }
    case "merge": {
      const source = resolve(command.source);
      const intoRef = command.into ?? snapshot.default;
      if (intoRef === undefined) {
        throw new Error("merge needs a target when no default worktree is set");
      }
      const into = resolve(intoRef);
      const result = await mergeWorktree(pi, source.name, into.name);
      ctx.ui.notify(
        describeMerge(result, source.name, into.name),
        result.status === "conflict" ? "warning" : "info",
      );
      return;
    }
  }
}

/**
 * `/commit [message]`: commits the checkout the session runs in. With a
 * message it commits at once; without one it spawns `commitDrafter` to
 * draft a Conventional Commit from the diff and confirms it first. Staged
 * changes alone are committed when any exist; otherwise everything pending
 * is staged, so a plain `/commit` after editing commits the edits.
 */
export async function runCommitCommand(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
): Promise<void> {
  const staged = (await stagedFiles(pi, ctx.cwd)).length > 0;
  let message = args.trim();
  if (message === "") {
    ctx.ui.notify("Drafting a commit message…", "info");
    const handle = spawnAgent(ctx, commitDrafter, {
      prompt: commitDraftPrompt(staged),
      outputSchema: commitMessageSchema,
    });
    const result = await handle.wait();
    if (result.status !== "completed") {
      throw new Error(
        `commit-drafter ${result.status}${result.errorMessage === undefined ? "" : `: ${result.errorMessage}`}`,
      );
    }
    message = result.value.message.trim();
    const go = await ctx.ui.confirm(
      staged ? "Commit staged changes" : "Commit all pending changes",
      message,
    );
    if (!go) {
      ctx.ui.notify("Commit cancelled", "info");
      return;
    }
  }
  const { sha } = await commit(pi, ctx.cwd, message, { all: !staged });
  ctx.ui.notify(
    `Committed ${sha.slice(0, 7)}: ${message.split("\n")[0]}`,
    "info",
  );
}
