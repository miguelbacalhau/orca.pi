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
import { errorMessage, withoutCredentials } from "../../core/notice/api.ts";
import { pick, withoutTerminal } from "../../core/picker/api.ts";
import {
  provisionSays,
  provisionWorktree,
  refusedSecrets,
  secretSays,
  setupFile,
} from "../../core/provision/api.ts";
import { spawnAgent } from "../../core/subagents/api.ts";
import {
  addWorktree,
  type CheckoutReport,
  cloneBare,
  cloneTarget,
  commit,
  convertToBare,
  inspectCheckout,
  leftovers,
  locateRepo,
  type MergeResult,
  merge,
  pending,
  pendingChanges,
  type RepoLocation,
  removeWorktree,
  resolveScratch,
  resolveWorktree,
  stagedFiles,
  unmatched,
  unpushedSubmodules,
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
      `/worktree: ${location.kind === "none" ? location.reason : "this is not a git repository Orca can read"}`,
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
    ctx.ui.notify(`Running the setup script in ${name}…`, "info");
  const result = await provisionWorktree(pi, root, worktree, "created", {
    secrets: true,
  });
  const refused = refusedSecrets(result).flatMap(
    (secret) => secretSays(secret) ?? [],
  );
  if (refused.length > 0)
    ctx.ui.notify(
      [
        `${refused.length} secret file${refused.length === 1 ? " was" : "s were"} not linked into ${name}:`,
        ...refused.map((line) => `  ${line}`),
      ].join("\n"),
      "warning",
    );
  const failed = provisionSays(result, name);
  if (failed !== undefined) ctx.ui.notify(failed, "warning");
  else if (result.setup.outcome === "ok")
    ctx.ui.notify(
      result.setup.stamped
        ? `Set up ${name} in ${result.setup.seconds} s`
        : `Set up ${name} in ${result.setup.seconds} s, with a setup script that was edited by hand: /health status says more`,
      "info",
    );
}

/** Points at the Orca entry point that sets provisioning up; core cannot call a workflow. */
function provisioningHint(inv: WorktreeInvocation, root: string): void {
  if (!fs.existsSync(setupFile(root)))
    inv.ctx.ui.notify(
      "New worktrees get no setup yet: /orca init works out a setup script",
      "info",
    );
}

/** `word` as a shell takes it for one argument. */
const shellWord = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** At most three of `names`, then how many more there are. */
function someOf(names: readonly string[]): string {
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

/** Refreshes the store from the layout at `root` and says how to go into `worktree`. */
async function tellSwitch(
  inv: WorktreeInvocation,
  root: string,
  worktree: string,
): Promise<void> {
  const snapshot = await refreshWorktrees(inv.pi, root);
  if (snapshot === undefined) {
    throw new Error(`${root} does not read as a bare-repo layout after all`);
  }
  // The command works only from inside the layout: a clone lies beside
  // where this session is, and no command of ours goes there.
  const inside = !path.relative(root, inv.ctx.cwd).startsWith("..");
  inv.ctx.ui.notify(
    inside
      ? `To work there: /worktree switch ${path.basename(worktree)}`
      : `To work there, start Pi in ${worktree}`,
    "info",
  );
}

/** What a conversion of the checkout `report` describes would do, in words. */
function describeConversion(report: CheckoutReport): string {
  const { root, branch, slug, untracked } = report;
  const files = `${untracked.length} untracked ${untracked.length === 1 ? "file" : "files"}`;
  return [
    `${root} is an ordinary repository on ${branch} with ${files}. Nothing was changed.`,
    "/worktree init --convert turns it into a layout with a folder per branch:",
    `  ${root}/.bare   the repository (today's .git)`,
    `  ${root}/.git    a file that points to .bare`,
    `  ${root}/${slug}${" ".repeat(Math.max(1, 7 - slug.length))}the worktree of ${branch}, with the ${files} moved in`,
    "The files of today stay where they are; once it is done it says how to delete them.",
  ].join("\n");
}

/** Converts the checkout `report` describes. It deletes nothing: it says what may be. */
async function convertCheckout(
  inv: WorktreeInvocation,
  report: CheckoutReport,
): Promise<void> {
  const { pi, ctx } = inv;
  const { root, branch, slug } = report;
  let result: Awaited<ReturnType<typeof convertToBare>>;
  try {
    result = await convertToBare(pi, report);
  } finally {
    // The conversion renames `.git`, and with it the file that names the
    // log root: the recordings stay where they are, those of running agents
    // too. Only the repository's own place is another now, and with it a
    // log root that is that place, for an agent directory inside a checkout.
    await refreshLogRoot(pi, root);
  }
  const problems = [
    ...(result.clean
      ? []
      : [`${slug} differs from ${branch}: git status there shows how`]),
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
  // Looked at only now, after provisioning, and all the way down: what was
  // written there meanwhile is in no worktree.
  const alone = unmatched(root, result.worktree, rest.deletable);
  const unknown = [
    ...rest.refused.map(
      (name) => `${name} is neither a file git tracked nor one that was moved`,
    ),
    ...alone.map((name) => `${name} is not in ${slug} as it is here`),
  ];
  if (problems.length > 0 || unknown.length > 0) {
    // Not everything is known to be in the worktree: no command to delete with.
    ctx.ui.notify(
      [
        `The old files are still at ${root}, and nothing was deleted. Check before you delete any of them:`,
        ...[...problems, ...unknown].map((line) => `  ${line}`),
      ].join("\n"),
      "warning",
    );
  } else if (rest.deletable.length > 0) {
    // Everything arrived and nothing is unknown: the command is theirs to run.
    ctx.ui.notify(
      [
        `The old files are still at ${root}. Everything in them is in ${slug} too. To delete them:`,
        `  rm -rf -- ${rest.deletable.map((name) => shellWord(path.join(root, name))).join(" ")}`,
      ].join("\n"),
      "info",
    );
  }
  provisioningHint(inv, root);
  await tellSwitch(inv, root, result.worktree);
}

/** Clones `url` into a fresh layout at `target` (or the URL's name under the cwd). */
async function cloneCheckout(
  inv: WorktreeInvocation,
  url: string,
  target: string | undefined,
): Promise<void> {
  const { pi, ctx } = inv;
  const root = cloneTarget(ctx.cwd, url, target);
  ctx.ui.notify(`Cloning ${withoutCredentials(url)} into ${root}…`, "info");
  const result = await cloneBare(pi, url, root);
  worktreeNotice(
    pi,
    `Cloned into ${root}: ${result.slug} checks out ${result.branch}, the default`,
    "success",
  );
  await provision(inv, root, result.worktree);
  provisioningHint(inv, root);
  await tellSwitch(inv, root, result.worktree);
}

/**
 * `/worktree`: the one slash command that owns every switch. Modal
 * `/worktree` and `/wt` and the startup hook dispatch to it through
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
        await refreshWorktrees(inv.pi, inv.ctx.cwd, location);
        announceWorktreeAdded(inv.pi, added);
        inv.ctx.ui.notify(
          `To work there: /worktree switch ${added.name}`,
          "info",
        );
      },
    },
    remove: {
      usage: "[<name>] [--discard]",
      description:
        "remove a worktree and Pi's saved sessions of it; --discard also where it has uncommitted changes",
      complete: (done, word) =>
        "--discard".startsWith(word) && word !== ""
          ? [{ value: "--discard", label: "--discard" }]
          : done.filter((one) => one !== "--discard").length === 0
            ? nameItems(word)
            : [],
      run: async (rest, inv) => {
        const discard = rest.includes("--discard");
        const names = rest.filter((word) => word !== "--discard");
        if (names.length > 1 || names.some((word) => word.startsWith("--"))) {
          throw new UsageError(
            "takes at most one worktree name, and --discard",
          );
        }
        const at = await locate(inv);
        if (at === undefined) return;
        const { location, snapshot } = at;
        const { pi, ctx } = inv;
        const targetRef = names[0] ?? snapshot.active;
        if (targetRef === undefined) {
          throw new Error("remove needs a worktree name when not inside one");
        }
        const entry = resolve(snapshot, targetRef, "scratch");
        if (entry.path === snapshot.default) {
          throw new Error(
            `${entry.name} is the default worktree; set another default first`,
          );
        }
        // A lock is somebody's word that it stays: git removes none, and
        // `--discard` is no answer to it.
        const lockedSays = `Not removed: ${entry.name} is locked, and git removes no locked worktree. Nothing was deleted.\ngit worktree unlock ${entry.path} unlocks it.`;
        const isLocked = async () => {
          const now = await refreshWorktrees(pi, ctx.cwd, location);
          return (
            [...(now?.entries ?? []), ...(now?.scratch ?? [])].find(
              (one) => one.path === entry.path,
            )?.locked === true
          );
        };
        if (entry.locked) throw new Error(lockedSays);
        /**
         * What is changed there and would be lost; none when nothing is, or
         * the user said to discard it. Said, when it keeps the worktree.
         */
        const kept = async (): Promise<string[]> => {
          const changes = await pendingChanges(pi, entry.path);
          // Commits of a repository of its own that are nowhere else: git
          // says nothing of them, and they go with the worktree.
          const nested = (await unpushedSubmodules(pi, entry.path)).map(
            (one) => one.name,
          );
          if ((changes.length === 0 && nested.length === 0) || discard)
            return [];
          const lost = [
            ...(changes.length
              ? [
                  `${changes.length} uncommitted change${changes.length === 1 ? "" : "s"}, which removing it would discard (${someOf(changes)})`,
                ]
              : []),
            ...(nested.length
              ? [
                  `commits or a stash in a repository of its own that no remote of it has, which go with it (${someOf(nested)})`,
                ]
              : []),
          ].join(", and ");
          ctx.ui.notify(
            [
              `Not removed: ${entry.name} has ${lost}.`,
              `/worktree remove ${entry.name} --discard removes it all the same, with Pi's saved sessions of this worktree${nested.length ? " and those commits" : ""}.`,
            ].join("\n"),
            "warning",
          );
          return [...changes, ...nested];
        };
        if (entry.path === snapshot.active) {
          if (snapshot.default === undefined) {
            throw new Error(
              "cannot remove the active worktree without a default to switch to; set one first",
            );
          }
          // Refused before it is left, when it would be after.
          await claimRemoval(ctx, entry.path, async () => {});
          if ((await kept()).length > 0) return;
          // Leave first; the re-dispatched command runs in the new instance,
          // where this worktree is no longer the active one.
          await ctx.waitForIdle();
          await switchToWorktree(
            ctx,
            snapshot,
            snapshot.default,
            async (next) => {
              await next.sendUserMessage(
                `/worktree remove ${entry.name}${discard ? " --discard" : ""}`,
                { expandPromptTemplates: true },
              );
            },
          );
          return;
        }
        await claimRemoval(ctx, entry.path, async () => {
          // Looked at again with the claim held: what changed since is not lost.
          if ((await kept()).length > 0) return;
          if (await isLocked()) throw new Error(lockedSays);
          // Forced only by the flag. Without it git's own removal refuses
          // whatever was written there since the look, and nothing is lost.
          const changed =
            discard && (await pendingChanges(pi, entry.path)).length > 0;
          const nested = discard
            ? (await unpushedSubmodules(pi, entry.path)).map((one) => one.name)
            : [];
          try {
            await removeWorktree(pi, snapshot.commonDir, entry.path, {
              force: discard,
            });
          } catch (error) {
            // Locked since the look: no flag of ours removes that.
            if (await isLocked().catch(() => false))
              throw new Error(lockedSays);
            if (discard) throw error;
            throw new Error(
              `Not removed: git refused to remove ${entry.name}, which changed while it was looked at (${errorMessage(error)}). Nothing was deleted.\n/worktree remove ${entry.name} --discard removes it with whatever is uncommitted there, and Pi's saved sessions of it.`,
            );
          }
          // Only once the worktree is gone.
          removeSessionDir(entry.path);
          const force = changed;
          await refreshWorktrees(pi, ctx.cwd, location);
          worktreeNotice(
            pi,
            [
              `Removed ${entry.name} and Pi's saved sessions of it${force ? ", and discarded its uncommitted changes" : ""}${nested.length ? `${force ? "," : ""} and the commits that only its own repository had (${someOf(nested)})` : ""}`,
              ...(entry.branch === undefined
                ? []
                : [
                    `Branch ${entry.branch} is kept. To delete it: git branch -d ${shellWord(entry.branch)}`,
                  ]),
            ].join("\n"),
            "success",
          );
        });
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
      usage: "[--convert | <url> [<path>]]",
      description:
        "say what converting this repository into the layout does; --convert does it; a url is cloned into one",
      complete: (done, word) =>
        done.length === 0 && word !== "" && "--convert".startsWith(word)
          ? [{ value: "--convert", label: "--convert" }]
          : [],
      run: async (rest, inv) => {
        const convert = rest.includes("--convert");
        const words = rest.filter((word) => word !== "--convert");
        if (
          words.length > 2 ||
          words.some((word) => word.startsWith("--")) ||
          (convert && words.length > 0)
        ) {
          throw new UsageError("usage: init [--convert | <url> [<path>]]");
        }
        const [url, target] = words;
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
        if (!convert) {
          ctx.ui.notify(describeConversion(inspection.report), "info");
          return;
        }
        // Inspected right before: what it converts is what is there now.
        await convertCheckout(inv, inspection.report);
      },
    },
  },
});

export const WORKTREE_USAGE = command.usage;

/** The words `/worktree` dispatches as verbs, `help` included; what `/worktree` and `/wt` hand the cmd-line highlighter. */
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
 * draft a Conventional Commit from the diff, commits with that, and shows
 * the message with how to change it. Staged
 * changes alone are committed when any exist; otherwise everything pending
 * is staged, so a plain `/commit` after editing commits the edits. A drafted
 * message is of the branch, the commit and the changes it was drafted from
 * (`pending`): where one of them is another by the time it is written, the
 * commit is refused and the message printed, so that it is not lost.
 */
export async function runCommitCommand(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
): Promise<void> {
  const staged = (await stagedFiles(pi, ctx.cwd)).length > 0;
  const before = await pending(pi, ctx.cwd, staged);
  let message = args.trim();
  let drafted = false;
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
    drafted = true;
    // What it was drafted from is what is committed, or nothing is.
    const now = await pending(pi, ctx.cwd, staged);
    const moved =
      now.branch !== before.branch
        ? `this checkout is on ${now.branch || "no branch"} now, not on ${before.branch || "no branch"}`
        : now.tip !== before.tip
          ? `${now.branch || "this checkout"} moved to another commit`
          : now.changes !== before.changes
            ? staged
              ? "what is staged changed"
              : "the pending changes are not the ones it was written for"
            : undefined;
    if (moved !== undefined)
      throw new Error(
        [
          `Not committed: ${moved} while the message was drafted. Nothing was staged or committed. /commit drafts one for what is there now.`,
          "The drafted message, to keep or to use with git commit:",
          message,
        ].join("\n"),
      );
  }
  let sha: string;
  try {
    ({ sha } = await commit(pi, ctx.cwd, message, { all: !staged }));
  } finally {
    // The commit moves a branch head the panels show.
    await refreshWorktrees(pi, ctx.cwd);
  }
  const [subject = "", ...body] = message.split("\n");
  const headline = `Committed ${sha.slice(0, 7)} (${staged ? "what was staged" : "every pending change"}): ${subject}`;
  // A message nobody read before it was used is shown whole, with how to change it.
  worktreeNotice(
    pi,
    drafted
      ? [headline, ...body, "To change the message: git commit --amend"].join(
          "\n",
        )
      : headline,
    "success",
  );
}
