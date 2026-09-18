import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { defineCommand, UsageError, type Verb } from "../command/api.ts";
import { pick } from "../picker/api.ts";
import { spawnAgent } from "../subagents/api.ts";
import {
  commit,
  mergeWorktree,
  refreshWorktrees,
  resolveWorktree,
  switchToWorktree,
  worktrees,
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
import type {
  MergeResult,
  RepoLocation,
  WorktreeEntry,
  WorktreeSnapshot,
} from "./types.ts";

/** One `/worktree` invocation: the runner and the session it runs in. */
export interface WorktreeInvocation {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
}

/** The bare layout the session is in, refreshed into the store; undefined after saying why not. */
async function locate(inv: WorktreeInvocation): Promise<
  | {
      location: Exclude<RepoLocation, { kind: "none" }>;
      snapshot: WorktreeSnapshot;
    }
  | undefined
> {
  const location = await locateRepo(inv.pi, inv.ctx.cwd);
  const snapshot = await refreshWorktrees(inv.pi, inv.ctx.cwd, location);
  if (location.kind === "none" || snapshot === undefined) {
    inv.ctx.ui.notify(
      `/worktree: ${location.kind === "none" ? location.reason : "no snapshot"}`,
      "warning",
    );
    return undefined;
  }
  return { location, snapshot };
}

/** The registered worktree `ref` names, or a throw listing what is registered. */
function resolve(snapshot: WorktreeSnapshot, ref: string): WorktreeEntry {
  const entry = resolveWorktree(snapshot, ref);
  if (entry === undefined) {
    throw new Error(
      `unknown worktree "${ref}"; registered: ${snapshot.entries.map((e) => e.name).join(", ")}`,
    );
  }
  return entry;
}

/** Move the session to `targetPath`, once it is idle. */
async function switchTo(
  ctx: ExtensionCommandContext,
  snapshot: WorktreeSnapshot,
  targetPath: string,
): Promise<void> {
  await ctx.waitForIdle();
  const outcome = await switchToWorktree(ctx, snapshot, targetPath);
  if (outcome === "already-there") {
    ctx.ui.notify(`Already in ${path.basename(targetPath)}`, "info");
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

/** `branch · active · default`, as the picker and completion describe an entry. */
function describeEntry(
  snapshot: WorktreeSnapshot,
  entry: WorktreeEntry,
): string {
  return [
    entry.branch ?? "detached",
    entry.path === snapshot.active ? "active" : undefined,
    entry.path === snapshot.default ? "default" : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(" · ");
}

/**
 * The worktree names the store currently holds that start with `word`.
 * Completion reads the store rather than git: it runs on every keystroke,
 * and the store is what the last command or `session_start` left there.
 */
function nameItems(word: string): AutocompleteItem[] {
  const snapshot = worktrees.get();
  if (snapshot === undefined) return [];
  return snapshot.entries
    .filter((entry) => entry.name.startsWith(word))
    .map((entry) => ({
      value: entry.name,
      label: entry.name,
      description: describeEntry(snapshot, entry),
    }));
}

/** Completion for `<name>`: a worktree name as the first word, nothing after. */
const oneName: Verb<WorktreeInvocation>["complete"] = (done, word) =>
  done.length === 0 ? nameItems(word) : [];

/** Completion for `<x> [<keyword> <name>]`: the keyword second, a name third. */
const keywordThenName =
  (keyword: string, first: (word: string) => AutocompleteItem[]) =>
  (done: string[], word: string): AutocompleteItem[] => {
    if (done.length === 0) return first(word);
    if (done.length === 1) {
      return keyword.startsWith(word)
        ? [{ value: keyword, label: keyword }]
        : [];
    }
    return done.length === 2 && done[1] === keyword ? nameItems(word) : [];
  };

/**
 * `/worktree`: the one slash command that owns every switch. Modal
 * `:worktree` and `:wt` and the startup hook dispatch to it through
 * `pi.sendUserMessage`, so the fragile part — a session replacement —
 * exists in exactly one place. Bare invocation opens the picker, which the
 * startup hook relies on when auto-switch is on and no default is set.
 */
const command = defineCommand<WorktreeInvocation>({
  name: "worktree",
  description: "Switch, add, remove, and merge bare-repo worktrees",
  help: (text, inv, error) => {
    inv.ctx.ui.notify(text, error === undefined ? "info" : "error");
  },
  bare: {
    description: "pick a worktree to switch to",
    run: async (inv) => {
      const { ctx } = inv;
      if (ctx.mode !== "tui") {
        throw new Error(
          `/worktree picker requires TUI mode, but the current mode is "${ctx.mode}"`,
        );
      }
      const at = await locate(inv);
      if (at === undefined) return;
      const { snapshot } = at;
      const chosen = await pick(ctx, {
        title: "Switch worktree",
        options: snapshot.entries.map((entry) => ({
          value: entry.path,
          label: entry.name,
          description: describeEntry(snapshot, entry),
        })),
      });
      if (chosen !== undefined) {
        await switchTo(ctx, snapshot, chosen.value);
      }
    },
  },
  verbs: {
    switch: {
      usage: "<name>",
      description: "switch to a worktree",
      complete: oneName,
      run: async (rest, inv) => {
        const [target] = rest;
        if (target === undefined || rest.length !== 1) {
          throw new UsageError("takes exactly one worktree name");
        }
        const at = await locate(inv);
        if (at === undefined) return;
        await switchTo(inv.ctx, at.snapshot, resolve(at.snapshot, target).path);
      },
    },
    default: {
      usage: "[<name>]",
      description: "show or set the default worktree",
      complete: oneName,
      run: async (rest, inv) => {
        if (rest.length > 1) {
          throw new UsageError("takes at most one worktree name");
        }
        const [target] = rest;
        const at = await locate(inv);
        if (at === undefined) return;
        const { location, snapshot } = at;
        if (target === undefined) {
          inv.ctx.ui.notify(
            snapshot.default === undefined
              ? "No default worktree set"
              : `Default worktree: ${path.basename(snapshot.default)}`,
            "info",
          );
          return;
        }
        const entry = resolve(snapshot, target);
        await setDefaultWorktree(inv.pi, snapshot.commonDir, entry.name);
        await refreshWorktrees(inv.pi, inv.ctx.cwd, location);
        inv.ctx.ui.notify(`Default worktree: ${entry.name}`, "info");
      },
    },
    add: {
      usage: "<branch> [from <ref>]",
      description: "add a worktree for a branch",
      complete: keywordThenName("from", () => []),
      run: async (rest, inv) => {
        const [branch, fromWord, ref, ...extra] = rest;
        if (branch === undefined) throw new UsageError("needs a branch name");
        if (
          fromWord !== undefined &&
          (fromWord !== "from" || ref === undefined || extra.length > 0)
        ) {
          throw new UsageError("usage: add <branch> [from <ref>]");
        }
        const from = fromWord === undefined ? undefined : ref;
        const at = await locate(inv);
        if (at === undefined) return;
        const { location, snapshot } = at;
        const added = await addWorktree(inv.pi, snapshot, branch, from);
        const refreshed = await refreshWorktrees(inv.pi, inv.ctx.cwd, location);
        const go = await inv.ctx.ui.confirm(
          "Worktree added",
          `Added ${added.name} on ${added.branch ?? "detached HEAD"}. Switch to it?`,
        );
        if (go) {
          // The pre-add snapshot does not list the new checkout.
          await switchTo(inv.ctx, refreshed ?? snapshot, added.path);
        }
      },
    },
    remove: {
      usage: "[<name>]",
      description: "remove a worktree",
      complete: oneName,
      run: async (rest, inv) => {
        if (rest.length > 1) {
          throw new UsageError("takes at most one worktree name");
        }
        const at = await locate(inv);
        if (at === undefined) return;
        const { location, snapshot } = at;
        const { pi, ctx } = inv;
        const targetRef = rest[0] ?? snapshot.active;
        if (targetRef === undefined) {
          throw new Error("remove needs a worktree name when not inside one");
        }
        const entry = resolve(snapshot, targetRef);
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
      },
    },
    merge: {
      usage: "<name> [into <name>]",
      description: "merge a worktree's branch",
      complete: keywordThenName("into", nameItems),
      run: async (rest, inv) => {
        const [sourceRef, intoWord, intoRefWord, ...extra] = rest;
        if (sourceRef === undefined) {
          throw new UsageError("needs a source worktree");
        }
        if (
          intoWord !== undefined &&
          (intoWord !== "into" || intoRefWord === undefined || extra.length > 0)
        ) {
          throw new UsageError("usage: merge <name> [into <name>]");
        }
        const at = await locate(inv);
        if (at === undefined) return;
        const { snapshot } = at;
        const source = resolve(snapshot, sourceRef);
        const intoRef = intoRefWord ?? snapshot.default;
        if (intoRef === undefined) {
          throw new Error(
            "merge needs a target when no default worktree is set",
          );
        }
        const into = resolve(snapshot, intoRef);
        const result = await mergeWorktree(inv.pi, source.name, into.name);
        inv.ctx.ui.notify(
          describeMerge(result, source.name, into.name),
          result.status === "conflict" ? "warning" : "info",
        );
      },
    },
  },
});

export const WORKTREE_USAGE = command.usage;

/** What pi's command list says about `/worktree`. */
export const WORKTREE_DESCRIPTION = command.description;

/** Runs `/worktree <args>` in `ctx`. */
export function runWorktreeCommand(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
): Promise<void> {
  return command.handler(args, { pi, ctx });
}

/** Argument completion for `/worktree`: the verbs, then worktree names from the store. */
export const worktreeArgumentCompletions = command.getArgumentCompletions;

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
