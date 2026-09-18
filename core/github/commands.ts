import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { prDrafterAgent } from "../../agents/pr-drafter.ts";
import { spawnAgent } from "../subagents/api.ts";
import { refreshWorktrees } from "../worktree/api.ts";
import {
  checkGlyph,
  ensureDetail,
  github,
  hiddenThreadCount,
  type PullRequestContext,
  pullRequestContext,
  refreshIndex,
  resolvePullRequest,
  unresolvedThreads,
} from "./api.ts";
import {
  countAhead,
  createPullRequest,
  defaultBranch,
  markReady,
  openInBrowser,
  pushBranch,
} from "./gh.ts";
import type {
  PrResolution,
  PullRequest,
  PullRequestDetail,
  RepoRef,
} from "./types.ts";

/** How many lines of one comment body the notification shows. */
const BODY_LINES = 8;

/** What `/pr create` asks the drafting agent for. */
const pullRequestDraftSchema = Type.Object({
  /** One line, imperative, no trailing period — the pull request's title. */
  title: Type.String(),
  /** Markdown: what changed and why, then anything a reviewer must know. */
  body: Type.String(),
});

/**
 * The prompt for one drafting run over `base..HEAD` on `branch`. Any
 * context a provider supplied follows the range, each document under its
 * label, with the instruction that it describes intent and verified outcome
 * where the diff only shows what changed.
 */
function prDraftPrompt(
  base: string,
  branch: string,
  context: readonly PullRequestContext[] = [],
): string {
  const range =
    `Draft the pull request for branch ${branch}, which merges into ${base}. ` +
    `Its commits are \`git log ${base}..HEAD\` and its change is ` +
    `\`git diff ${base}...HEAD\`.`;
  if (context.length === 0) return range;
  const documents = context
    .map((c) => `## ${c.label}\n\n${c.markdown.trim()}`)
    .join("\n\n");
  return (
    `${range}\n\n` +
    "The following documents describe what this branch set out to do and " +
    "what was verified. Take the intent and the outcome from them, and use " +
    "the diff to check and complete the picture; say so where they " +
    `disagree.\n\n${documents}`
  );
}

/** The parsed form of `/pr <args>`. */
export type PrCommand =
  | { kind: "show"; number: number | undefined }
  | { kind: "comments"; number: number | undefined; all: boolean }
  | { kind: "checks"; number: number | undefined }
  | { kind: "web"; number: number | undefined }
  | { kind: "refresh"; number: number | undefined }
  | { kind: "create"; ready: boolean; base: string | undefined }
  | { kind: "ready"; number: number | undefined }
  | { kind: "help"; error: string | undefined };

export const PR_USAGE = [
  "/pr show                        the active worktree's pull request",
  "/pr comments [--all]            unresolved review threads (--all: resolved and bots too)",
  "/pr checks                      every check, with its link",
  "/pr web                         open it in the browser",
  "/pr refresh                     refetch the index and this pull request",
  "/pr create [--ready] [--base <ref>]  push, draft, and open one (draft unless --ready)",
  "/pr ready                       take it out of draft",
  "/pr #123 <verb>                 the same verbs against an explicit number",
  "/pr                             this help",
].join("\n");

/**
 * Splits `/pr` arguments into a command; never throws. Every verb takes an
 * optional leading `#123`, which is the escape hatch out of implicit
 * resolution — `create` is the exception, since there is nothing to name yet.
 * A bare `/pr` is the help, not a verb: nothing here acts without a verb or
 * a number naming what to act on, and `create` is the only line that opens
 * anything.
 */
export function parsePrArgs(args: string): PrCommand {
  const words = args
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "");
  const help = (error?: string): PrCommand => ({ kind: "help", error });

  let number: number | undefined;
  const leading = words[0] === undefined ? null : /^#?(\d+)$/.exec(words[0]);
  if (leading !== null) {
    number = Number.parseInt(leading[1] ?? "", 10);
    words.shift();
  }

  const [verb, ...rest] = words;
  switch (verb) {
    case undefined:
      // `/pr #123` names one explicitly, which is enough to show it; a bare
      // `/pr` names nothing and gets the help.
      return number === undefined ? help() : { kind: "show", number };
    case "show":
      return rest.length === 0
        ? { kind: "show", number }
        : help("show takes no arguments");
    case "comments": {
      if (rest.length === 0) return { kind: "comments", number, all: false };
      if (rest.length === 1 && rest[0] === "--all") {
        return { kind: "comments", number, all: true };
      }
      return help("usage: comments [--all]");
    }
    case "checks":
      return rest.length === 0
        ? { kind: "checks", number }
        : help("checks takes no arguments");
    case "web":
      return rest.length === 0
        ? { kind: "web", number }
        : help("web takes no arguments");
    case "refresh":
      return rest.length === 0
        ? { kind: "refresh", number }
        : help("refresh takes no arguments");
    case "ready":
      return rest.length === 0
        ? { kind: "ready", number }
        : help("ready takes no arguments");
    case "create": {
      if (number !== undefined) {
        return help("create opens a new pull request, so it takes no number");
      }
      let ready = false;
      let base: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const word = rest[i];
        if (word === "--ready") {
          ready = true;
        } else if (word === "--base") {
          const value = rest[i + 1];
          // `--base --ready` means somebody forgot the ref, not that the
          // branch is called `--ready`.
          if (value === undefined || value.startsWith("-")) {
            return help("--base needs a ref");
          }
          base = value;
          i++;
        } else {
          return help(`unknown option "${word}"`);
        }
      }
      return { kind: "create", ready, base };
    }
    case "help":
      return help();
    default:
      return help(`unknown subcommand "${verb}"`);
  }
}

/**
 * Why this pull request's push state does not clear the write gate, or an
 * empty string when it does. Every branch of this is a refusal a reader can
 * act on: fetch, push, or run the verb from the worktree that owns it.
 */
function aheadNote(resolution: Extract<PrResolution, { kind: "pr" }>): string {
  const { pr, branch, ahead, offBranch } = resolution;
  if (offBranch) {
    return `#${pr.number} is on ${pr.branch}, not this worktree's ${branch}, so its push state cannot be checked here`;
  }
  if (ahead === 0) return "";
  return ahead < 0
    ? `the pull request head is not a local object on ${branch}; fetch first`
    : `${ahead} local commit${ahead === 1 ? "" : "s"} on ${branch} aren't pushed`;
}

/** The one-line identity every acting confirm names its target with. */
function headline(pr: PullRequest): string {
  const parts = [
    `#${pr.number} ${pr.title}`,
    `${pr.branch} → ${pr.base}`,
    ...(pr.isDraft ? ["draft"] : []),
    `checks ${checkGlyph(pr.checks)}`.trimEnd(),
    ...(pr.reviewDecision === undefined ? [] : [pr.reviewDecision]),
  ];
  return parts.join("  ·  ");
}

/** A comment body, indented under its thread and capped. */
function quote(body: string): string[] {
  const lines = body.trim().split("\n");
  const shown = lines.slice(0, BODY_LINES).map((line) => `    ${line}`);
  return lines.length > BODY_LINES
    ? [...shown, `    … ${lines.length - BODY_LINES} more lines`]
    : shown;
}

/** `/pr comments` in full: threads by file, then reviews, then what was elided. */
function describeComments(detail: PullRequestDetail, all: boolean): string {
  const groups = unresolvedThreads(detail, {
    includeBots: all,
    includeResolved: all,
  });
  const lines: string[] = [];
  for (const group of groups) {
    lines.push("", group.path);
    for (const thread of group.threads) {
      const first = thread.comments[0];
      lines.push(
        `  :${thread.line ?? "?"}  ${first?.author ?? "ghost"}`,
        ...quote(first?.body ?? ""),
      );
      for (const reply of thread.comments.slice(1)) {
        lines.push(`  ↳ ${reply.author}`, ...quote(reply.body));
      }
    }
  }
  if (groups.length === 0) {
    lines.push("", "No unresolved review threads.");
  }

  const reviews = all
    ? detail.reviews
    : detail.reviews.filter((review) => !review.isBot);
  if (reviews.length > 0) {
    lines.push("", "Reviews");
    for (const review of reviews) {
      lines.push(`  ${review.author}  ${review.state}`);
      if (review.body.trim() !== "") lines.push(...quote(review.body));
    }
  }

  const hidden = all ? 0 : hiddenThreadCount(detail);
  if (hidden > 0) {
    lines.push(
      "",
      `${hidden} resolved or from bots (/pr comments --all shows them)`,
    );
  }
  if (detail.truncated) {
    lines.push(
      "",
      "GitHub has more threads or replies than one page; this is not the whole review.",
    );
  }
  return lines.join("\n");
}

/** `/pr checks`: one row per run, with whatever link it carries. */
function describeChecks(detail: PullRequestDetail): string {
  if (detail.checks.length === 0) return "No checks have reported.";
  return detail.checks
    .map(
      (check) =>
        `  ${checkGlyph(check.state)} ${check.name}${check.url === undefined ? "" : `  ${check.url}`}`,
    )
    .join("\n");
}

/** The resolution as a pull request, or a throw naming why there is none. */
function requirePr(
  resolution: PrResolution,
): Extract<PrResolution, { kind: "pr" }> {
  if (resolution.kind === "pr") return resolution;
  throw new Error(
    resolution.kind === "none"
      ? `no open pull request for ${resolution.branch}; /pr create opens one`
      : resolution.reason,
  );
}

/** The repository behind the session, or a throw naming why there is none. */
function requireRepo(): RepoRef {
  const capability = github.get().capability;
  if (capability?.kind !== "ready") {
    throw new Error(
      capability === undefined
        ? "GitHub has not been probed yet"
        : capability.reason,
    );
  }
  return capability.repo;
}

/**
 * `/pr`: everything this session knows about the active worktree's pull
 * request. Every verb resolves from that worktree's branch rather than from
 * a stored pointer or a panel cursor, so exactly one pull request can ever
 * be meant; `#123` names another explicitly. Writes revalidate first and
 * refuse while local commits are unpushed, because a review that has not
 * seen your last commit is not a review of your branch.
 */
export async function runPrCommand(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
): Promise<void> {
  const command = parsePrArgs(args);
  if (command.kind === "help") {
    ctx.ui.notify(
      command.error === undefined ? PR_USAGE : `${command.error}\n${PR_USAGE}`,
      command.error === undefined ? "info" : "error",
    );
    return;
  }

  // The `worktrees` store is what resolution reads, and `/pr` may be the
  // first thing a session runs after a checkout changed underneath it.
  const layout = await refreshWorktrees(pi, ctx.cwd);

  if (command.kind === "create") {
    await runCreate(pi, ctx, layout?.commonDir, command.base, command.ready);
    return;
  }

  const resolution = await resolvePullRequest(pi, { number: command.number });
  if (resolution.kind === "unknown") {
    ctx.ui.notify(`/pr: ${resolution.reason}`, "warning");
    return;
  }

  switch (command.kind) {
    case "show": {
      if (resolution.kind === "none") {
        ctx.ui.notify(
          `No open pull request for ${resolution.branch}. /pr create opens one.`,
          "info",
        );
        return;
      }
      const note = aheadNote(resolution);
      ctx.ui.notify(
        [headline(resolution.pr), resolution.pr.url, note]
          .filter((line) => line !== "")
          .join("\n"),
        note === "" ? "info" : "warning",
      );
      return;
    }
    case "comments": {
      const { pr } = requirePr(resolution);
      const detail = await ensureDetail(pi, pr.number);
      if (detail === undefined) {
        ctx.ui.notify(`/pr: ${requireRepo().slug} is unreachable`, "warning");
        return;
      }
      ctx.ui.notify(
        `${headline(pr)}\n${describeComments(detail, command.all)}`,
        "info",
      );
      return;
    }
    case "checks": {
      const { pr } = requirePr(resolution);
      const detail = await ensureDetail(pi, pr.number);
      if (detail === undefined) {
        ctx.ui.notify(`/pr: ${requireRepo().slug} is unreachable`, "warning");
        return;
      }
      ctx.ui.notify(`${headline(pr)}\n${describeChecks(detail)}`, "info");
      return;
    }
    case "web": {
      const { pr } = requirePr(resolution);
      await openInBrowser(pi, requireRepo(), pr.number);
      ctx.ui.notify(`Opened #${pr.number} in the browser`, "info");
      return;
    }
    case "refresh": {
      if (layout !== undefined) {
        await refreshIndex(pi, layout.commonDir, { force: true });
      }
      const fresh = await resolvePullRequest(pi, { number: command.number });
      if (fresh.kind !== "pr") {
        ctx.ui.notify(
          fresh.kind === "none"
            ? `No open pull request for ${fresh.branch}`
            : `/pr: ${fresh.reason}`,
          "info",
        );
        return;
      }
      await ensureDetail(pi, fresh.pr.number, { force: true });
      ctx.ui.notify(`Refreshed ${headline(fresh.pr)}`, "info");
      return;
    }
    case "ready":
      await runReady(pi, ctx, layout?.commonDir, command.number);
      return;
  }
}

/**
 * `/pr ready`: revalidates the one pull request before acting, refuses while
 * the branch has commits GitHub has not seen, and names what it resolved to
 * in the confirm rather than asking about "the current PR".
 */
async function runReady(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  commonDir: string | undefined,
  number: number | undefined,
): Promise<void> {
  if (commonDir !== undefined) {
    await refreshIndex(pi, commonDir, { force: true });
  }
  const resolution = requirePr(await resolvePullRequest(pi, { number }));
  const note = aheadNote(resolution);
  if (note !== "") {
    throw new Error(`/pr ready refused: ${note}`);
  }
  const { pr } = resolution;
  if (!pr.isDraft) {
    ctx.ui.notify(`#${pr.number} is already ready for review`, "info");
    return;
  }
  const go = await ctx.ui.confirm(
    "Mark ready for review",
    `Ready ${headline(pr)}?`,
  );
  if (!go) {
    ctx.ui.notify(`#${pr.number} left as a draft`, "info");
    return;
  }
  await markReady(pi, requireRepo(), pr.number);
  if (commonDir !== undefined) {
    await refreshIndex(pi, commonDir, { force: true });
  }
  ctx.ui.notify(`#${pr.number} is ready for review`, "info");
}

/**
 * `/pr create`: drafts a title and body with `pr-drafter`, confirms base,
 * branch, commit count, and title — saying that confirming will push — and
 * only then pushes and opens the pull request. It opens a draft unless
 * `--ready`, which is the safer default for a pull request nobody has read
 * yet.
 *
 * The order matters more than it looks. Pushing first would mean that
 * declining the confirm still published the branch, which is not what
 * "cancel" means to anyone; and the commit count is the same either side of
 * a push, so nothing is gained by doing it early. The index is force-
 * refreshed first for the same class of reason: a stale `none` is what
 * would send `gh pr create` at a branch that already has a pull request.
 */
async function runCreate(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  commonDir: string | undefined,
  requestedBase: string | undefined,
  ready: boolean,
): Promise<void> {
  if (commonDir !== undefined) {
    await refreshIndex(pi, commonDir, { force: true });
  }
  const resolution = await resolvePullRequest(pi);
  if (resolution.kind === "unknown") {
    ctx.ui.notify(`/pr create: ${resolution.reason}`, "warning");
    return;
  }
  if (resolution.kind === "pr") {
    ctx.ui.notify(
      `${resolution.branch} already has ${headline(resolution.pr)}`,
      "info",
    );
    return;
  }

  const repo = requireRepo();
  const branch = resolution.branch;
  const base = requestedBase ?? (await defaultBranch(pi, repo));

  // Commits on HEAD that the base does not have — the same number before and
  // after the push, so it is counted while nothing has been published yet.
  // `origin/<base>` is the honest comparison; a layout that has never
  // fetched the base falls back to whatever `base` names locally.
  let commits = await countAhead(pi, ctx.cwd, `origin/${base}`);
  if (commits < 0) commits = await countAhead(pi, ctx.cwd, base);

  const context = await pullRequestContext(ctx, branch, (error) => {
    ctx.ui.notify(
      `Drafting without context: ${error instanceof Error ? error.message : String(error)}`,
      "warning",
    );
  });
  ctx.ui.notify(
    context.length === 0
      ? "Drafting the pull request…"
      : `Drafting the pull request from ${context.map((c) => c.label).join(", ")}…`,
    "info",
  );
  const handle = spawnAgent(ctx, prDrafterAgent, {
    prompt: prDraftPrompt(base, branch, context),
    outputSchema: pullRequestDraftSchema,
  });
  const result = await handle.wait();
  if (result.status !== "completed") {
    throw new Error(
      `pr-drafter ${result.status}${result.errorMessage === undefined ? "" : `: ${result.errorMessage}`}`,
    );
  }
  const title = result.value.title.trim();
  const body = result.value.body.trim();

  const go = await ctx.ui.confirm(
    ready ? "Open pull request" : "Open draft pull request",
    [
      `${branch} → ${base} in ${repo.slug}`,
      `${commits < 0 ? "?" : commits} commit${commits === 1 ? "" : "s"}`,
      "",
      title,
      "",
      `This pushes ${branch} to origin and opens the pull request.`,
    ].join("\n"),
  );
  if (!go) {
    ctx.ui.notify(`Nothing pushed, no pull request opened`, "info");
    return;
  }

  ctx.ui.notify(`Pushing ${branch} to origin…`, "info");
  await pushBranch(pi, ctx.cwd, branch);
  const url = await createPullRequest(pi, repo, {
    head: branch,
    base,
    title,
    body,
    draft: !ready,
  });
  if (commonDir !== undefined) {
    await refreshIndex(pi, commonDir, { force: true });
  }
  ctx.ui.notify(`Opened ${ready ? "" : "draft "}${url}`, "info");
}
