import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
  commitDrafter,
  commitDraftPrompt,
  commitMessageSchema,
} from "../../agents/commit-drafter.ts";
import {
  defineCommand,
  UsageError,
  type Verb,
} from "../../core/command/api.ts";
import { confirm } from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { pick, withoutTerminal } from "../../core/picker/api.ts";
import {
  provisionWarning,
  provisionWorktree,
  refusedSecrets,
  setupFile,
} from "../../core/provision/api.ts";
import { spawnAgent } from "../../core/subagents/api.ts";
import {
  addWorktree,
  type CheckoutReport,
  cleanupConversion,
  cloneBare,
  cloneTarget,
  commit,
  convertToBare,
  deleteBranch,
  inspectCheckout,
  isDirty,
  leftovers,
  locateRepo,
  type MergeResult,
  merge,
  type RepoLocation,
  removeWorktree,
  resolveScratch,
  resolveWorktree,
  stagedFiles,
  type WorktreeEntry,
  type WorktreeSnapshot,
} from "../../core/worktree/api.ts";
import {
  defaultChoice,
  ensureLogRoot,
  refreshLogRoot,
  spawnChoice,
  spawnOptions,
  TRANSCRIPT_HINT,
} from "../agents/api.ts";
import { runChange } from "../discuss/api.ts";
import { announceWorktreeAdded, worktreeNotice } from "./notice.ts";
import { claimRemoval } from "./removal.ts";
import { removeSessionDir } from "./session.ts";
import { refreshWorktrees, setDefault, worktrees } from "./store.ts";
import { switchToWorktree } from "./switch.ts";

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

/**
 * The worktree `ref` names, or a throw listing what there is. A temporary
 * checkout of Orca's counts only where `scratch` allows it.
 */
function resolve(
  snapshot: WorktreeSnapshot,
  ref: string,
  scratch: "scratch" | undefined = undefined,
): WorktreeEntry {
  const entry =
    resolveWorktree(snapshot, ref) ??
    (scratch ? resolveScratch(snapshot, ref) : undefined);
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
 * Provisions a checkout this command just created: `.orca/secrets/` placed,
 * then `.orca/setup` run. Advisory: a failure is a warning and the command
 * carries on, since the session that lands there may be what fixes it.
 */
async function provision(
  inv: WorktreeInvocation,
  root: string,
  worktree: string,
): Promise<void> {
  const { pi, ctx } = inv;
  const name = path.basename(worktree);
  if (fs.existsSync(setupFile(root)))
    ctx.ui.notify(`Provisioning ${name} with .orca/setup…`, "info");
  const result = await provisionWorktree(pi, root, worktree, "created", {
    secrets: true,
  });
  const refused = refusedSecrets(result);
  if (refused.length > 0)
    ctx.ui.notify(
      `Secrets not placed in ${name}:\n${refused.map((secret) => `  ${secret.path} (${secret.outcome})`).join("\n")}`,
      "warning",
    );
  const warning = provisionWarning(result);
  if (warning !== undefined) ctx.ui.notify(`${name}: ${warning}`, "warning");
  else if (result.setup.outcome === "ok")
    ctx.ui.notify(
      `Provisioned ${name} in ${result.setup.seconds}s${result.setup.stamped ? "" : " (unstamped .orca/setup; run /orca doctor)"}`,
      "info",
    );
}

/** Points at the Orca entry point that sets provisioning up; core cannot call a workflow. */
function provisioningHint(inv: WorktreeInvocation, root: string): void {
  if (!fs.existsSync(setupFile(root)))
    inv.ctx.ui.notify("Run /orca init to set up worktree provisioning", "info");
}

/** Refreshes the store from the layout at `root` and offers the switch into `worktree`. */
async function offerSwitch(
  inv: WorktreeInvocation,
  root: string,
  worktree: string,
): Promise<void> {
  const snapshot = await refreshWorktrees(inv.pi, root);
  if (snapshot === undefined) {
    throw new Error(`${root} does not read as a bare-repo layout after all`);
  }
  const go = await confirm(
    inv.ctx,
    "Switch worktree",
    `Switch the session into ${path.basename(worktree)}?`,
  );
  if (go) {
    await switchTo(inv.ctx, snapshot, worktree);
  }
}

/** Converts the checkout `report` describes, one confirm per mutating step. */
async function convertCheckout(
  inv: WorktreeInvocation,
  report: CheckoutReport,
): Promise<void> {
  const { pi, ctx } = inv;
  const { root, branch, slug, untracked } = report;
  const files = `${untracked.length} untracked ${untracked.length === 1 ? "file" : "files"}`;
  const go = await confirm(
    ctx,
    "Convert to bare layout",
    [
      `${root} is a conventional repository on ${branch} with ${files}.`,
      "After conversion:",
      `  ${root}/.bare   the repository (today's .git)`,
      `  ${root}/.git    pointer file to .bare`,
      `  ${root}/${slug}${" ".repeat(Math.max(1, 7 - slug.length))}worktree of ${branch}, the default, with the ${files} moved in`,
      "The old files stay at the root until the cleanup step. Convert?",
    ].join("\n"),
  );
  if (!go) {
    ctx.ui.notify("Conversion cancelled; nothing changed", "info");
    return;
  }
  let result: Awaited<ReturnType<typeof convertToBare>>;
  try {
    result = await convertToBare(pi, report);
  } finally {
    // The conversion renames `.git`, and the log root with it: a child
    // spawned from here on records at the new place, whether or not the
    // session switches. One already running keeps its open file.
    await refreshLogRoot(pi, root);
  }
  const problems = [
    ...(result.clean ? [] : [`${slug} has changes against ${branch}`]),
    ...result.missing.map((entry) => `${entry} did not arrive in ${slug}`),
  ];
  worktreeNotice(
    pi,
    problems.length === 0
      ? `Converted: ${slug} is a clean worktree of ${branch} with ${result.moved} untracked ${result.moved === 1 ? "file" : "files"} moved in`
      : `Converted with problems:\n${problems.join("\n")}`,
    problems.length === 0 ? "success" : "warning",
  );

  await provision(inv, root, result.worktree);
  const rest = leftovers(report);
  if (rest.refused.length > 0) {
    ctx.ui.notify(
      `Cleanup skipped: ${rest.refused.join(", ")} at ${root} ${rest.refused.length === 1 ? "is" : "are"} neither tracked content nor a moved entry; delete the old files by hand`,
      "warning",
    );
  } else if (rest.deletable.length > 0) {
    const clean = await confirm(
      ctx,
      "Delete the old files",
      `Delete from ${root}:\n${rest.deletable.map((name) => `  ${name}`).join("\n")}\nEverything is in ${slug} already.`,
    );
    if (clean) {
      const deleted = cleanupConversion(report);
      worktreeNotice(pi, `Deleted ${deleted.join(", ")}`);
    } else {
      ctx.ui.notify("Old files kept at the root", "info");
    }
  }
  provisioningHint(inv, root);
  await offerSwitch(inv, root, result.worktree);
}

/** Clones `url` into a fresh layout at `target` (or the URL's name under the cwd). */
async function cloneCheckout(
  inv: WorktreeInvocation,
  url: string,
  target: string | undefined,
): Promise<void> {
  const { pi, ctx } = inv;
  const root = cloneTarget(ctx.cwd, url, target);
  const go = await confirm(
    ctx,
    "Clone into bare layout",
    `Clone ${url} into ${root}/.bare with a worktree for its default branch?`,
  );
  if (!go) {
    ctx.ui.notify("Clone cancelled; nothing changed", "info");
    return;
  }
  const result = await cloneBare(pi, url, root);
  worktreeNotice(
    pi,
    `Cloned into ${root}: ${result.slug} checks out ${result.branch}, the default`,
    "success",
  );
  await provision(inv, root, result.worktree);
  provisioningHint(inv, root);
  await offerSwitch(inv, root, result.worktree);
}

/**
 * `/worktree`: the one slash command that owns every switch. Modal
 * `:worktree` and `:wt` and the startup hook dispatch to it through
 * `pi.sendUserMessage`, so the fragile part — a session replacement —
 * exists in exactly one place. Bare invocation opens the picker, which the
 * startup hook relies on when auto-switch is on and no default is set.
 */
const command = defineCommand<WorktreeInvocation>({
  name: "worktree",
  description:
    "Switch, add, remove, and merge bare-repo worktrees, or init the layout",
  help: (text, inv, error) => {
    inv.ctx.ui.notify(text, error === undefined ? "info" : "error");
  },
  guard: runChange,
  bare: {
    description: "pick a worktree to switch to",
    run: async (inv) => {
      const { ctx } = inv;
      if (
        withoutTerminal(
          ctx,
          "The worktree picker is in the main session's terminal; here, type /worktree switch <name>.",
        )
      )
        return;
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
      // It moves the session, discuss mode included, and no file of the project.
      changes: false,
      complete: oneName,
      run: async (rest, inv) => {
        const [target] = rest;
        if (target === undefined || rest.length !== 1) {
          throw new UsageError("takes exactly one worktree name");
        }
        const at = await locate(inv);
        if (at === undefined) return;
        await switchTo(
          inv.ctx,
          at.snapshot,
          resolve(at.snapshot, target, "scratch").path,
        );
      },
    },
    default: {
      usage: "[<name>]",
      description: "show or set the default worktree",
      changes: (rest) => rest.length > 0,
      complete: oneName,
      run: async (rest, inv) => {
        if (rest.length > 1) {
          throw new UsageError("takes at most one worktree name");
        }
        const [target] = rest;
        const at = await locate(inv);
        if (at === undefined) return;
        const { snapshot } = at;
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
        await setDefault(inv.pi, inv.ctx.cwd, entry.name);
        worktreeNotice(inv.pi, `Default worktree: ${entry.name}`);
      },
    },
    add: {
      usage: "<branch> [from <ref>]",
      description: "add a worktree for a branch",
      changes: true,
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
        await provision(inv, snapshot.root, added.path);
        const refreshed = await refreshWorktrees(inv.pi, inv.ctx.cwd, location);
        announceWorktreeAdded(inv.pi, added);
        const go = await confirm(
          inv.ctx,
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
      changes: true,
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
        const entry = resolve(snapshot, targetRef, "scratch");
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
          // Refused before it is left, when it would be after.
          await claimRemoval(ctx, entry.path, async () => {});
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
        await claimRemoval(ctx, entry.path, async () => {
          let force = false;
          if (await isDirty(pi, entry.path)) {
            force = await confirm(
              ctx,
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
            const drop = await confirm(
              ctx,
              "Delete branch",
              `Also delete branch ${entry.branch}?`,
            );
            if (drop) {
              try {
                await deleteBranch(pi, snapshot.commonDir, entry.branch);
                branchNote = ` and branch ${entry.branch}`;
              } catch (error) {
                branchNote = `; branch ${entry.branch} kept (${errorMessage(error)})`;
              }
            }
          }
          await refreshWorktrees(pi, ctx.cwd, location);
          worktreeNotice(pi, `Removed ${entry.name}${branchNote}`, "success");
        });
      },
    },
    merge: {
      usage: "<name> [into <name>]",
      description: "merge a worktree's branch",
      changes: true,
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
        const { location, snapshot } = at;
        const source = resolve(snapshot, sourceRef);
        if (source.branch === undefined) {
          throw new Error(
            `worktree "${source.name}" is detached; nothing to merge`,
          );
        }
        const intoRef = intoRefWord ?? snapshot.default;
        if (intoRef === undefined) {
          throw new Error(
            "merge needs a target when no default worktree is set",
          );
        }
        const into = resolve(snapshot, intoRef);
        if (into.path === source.path) {
          throw new Error(`cannot merge "${source.name}" into itself`);
        }
        // `git merge --no-ff` inside the target checkout; on conflict the
        // merge stays in progress there for the agent to resolve.
        let result: MergeResult;
        try {
          result = await merge(inv.pi, into.path, source.branch);
        } finally {
          await refreshWorktrees(inv.pi, inv.ctx.cwd, location);
        }
        worktreeNotice(
          inv.pi,
          describeMerge(result, source.name, into.name),
          result.status === "merged"
            ? "success"
            : result.status === "conflict"
              ? "warning"
              : "info",
        );
      },
    },
    init: {
      usage: "[<url> [<path>]]",
      description: "convert this repository, or clone a url, into the layout",
      changes: true,
      complete: () => [],
      run: async (rest, inv) => {
        if (rest.length > 2) {
          throw new UsageError("usage: init [<url> [<path>]]");
        }
        const [url, target] = rest;
        const { pi, ctx } = inv;
        if (
          withoutTerminal(
            ctx,
            "/worktree init moves the repository itself: run it from the main session's terminal.",
          )
        )
          return;
        const location = await locateRepo(pi, ctx.cwd);
        if (location.kind !== "none") {
          ctx.ui.notify(
            `/worktree init: ${location.root} is already a bare-repository worktree layout`,
            "info",
          );
          return;
        }
        const inspection = await inspectCheckout(pi, ctx.cwd);
        if (inspection.kind === "none") {
          if (url === undefined) {
            throw new UsageError(
              "not inside a repository: init needs a url to clone",
            );
          }
          await cloneCheckout(inv, url, target);
          return;
        }
        if (url !== undefined) {
          throw new UsageError(
            "inside a repository: init converts it and takes no url",
          );
        }
        if (inspection.kind === "refused") {
          ctx.ui.notify(`/worktree init: ${inspection.reason}`, "warning");
          return;
        }
        await convertCheckout(inv, inspection.report);
      },
    },
  },
});

export const WORKTREE_USAGE = command.usage;

/** The words `/worktree` dispatches as verbs, `help` included; what `:worktree` and `:wt` hand the cmd-line highlighter. */
export const WORKTREE_VERBS = command.verbs;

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
  const refusal = await runChange("/commit", () =>
    commitPending(pi, ctx, args),
  );
  if (refusal !== undefined) ctx.ui.notify(refusal, "error");
}

async function commitPending(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
): Promise<void> {
  const staged = (await stagedFiles(pi, ctx.cwd)).length > 0;
  let message = args.trim();
  if (message === "") {
    ctx.ui.notify("Drafting a commit message…", "info");
    // Filled by the agents wiring's `session_start`, or here on first use
    // when this module is loaded without it.
    await ensureLogRoot(pi, ctx.cwd);
    const handle = spawnAgent(spawnOptions(ctx), commitDrafter, {
      // The drafter belongs to no stage: it runs on the default row.
      ...spawnChoice(await defaultChoice(pi, ctx)),
      prompt: commitDraftPrompt(staged),
      reportsFailure: true,
      outputSchema: commitMessageSchema,
    });
    const result = await handle.wait();
    if (result.status !== "completed") {
      throw new Error(
        `commit-drafter ${result.status}${result.errorMessage === undefined ? "" : `: ${result.errorMessage}`}\n${TRANSCRIPT_HINT}`,
      );
    }
    message = result.value.message.trim();
    const go = await confirm(
      ctx,
      staged ? "Commit staged changes" : "Commit all pending changes",
      message,
    );
    if (!go) {
      ctx.ui.notify("Commit cancelled", "info");
      return;
    }
  }
  let sha: string;
  try {
    ({ sha } = await commit(pi, ctx.cwd, message, { all: !staged }));
  } finally {
    // The commit moves a branch head the panels show.
    await refreshWorktrees(pi, ctx.cwd);
  }
  worktreeNotice(
    pi,
    `Committed ${sha.slice(0, 7)}: ${message.split("\n")[0]}`,
    "success",
  );
}
