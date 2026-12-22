import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { prDrafterAgent } from "../../agents/pr-drafter.ts";
import {
  defineCommand,
  noArgs,
  UsageError,
  words,
} from "../../core/command/api.ts";
import {
  countAhead,
  createPullRequest,
  defaultBranch,
  markReady,
  openInBrowser,
  type PrResolution,
  type PullRequest,
  type PullRequestDetail,
  pushBranch,
  type RepoRef,
  unresolvedThreads,
} from "../../core/github/api.ts";
import { confirm } from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { spawnAgent } from "../../core/subagents/api.ts";
import type { WorktreeSnapshot } from "../../core/worktree/api.ts";
import {
  defaultChoice,
  ensureLogRoot,
  spawnChoice,
  spawnOptions,
  TRANSCRIPT_HINT,
} from "../agents/api.ts";
import { runChange } from "../discuss/api.ts";
import { refreshWorktrees } from "../worktrees/api.ts";
import {
  isRefusal,
  type PullRequestContext,
  pullRequestContext,
} from "./context.ts";
import { checkGlyph, hiddenThreadCount } from "./display.ts";
import { githubNotice } from "./notice.ts";
import {
  currentPullRequest,
  ensureDetail,
  github,
  refreshIndex,
} from "./store.ts";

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

/**
 * One `/pr` invocation: the session plus the number that came before the
 * verb. Every verb but `create` takes an optional leading `#123`, which is
 * the escape hatch out of implicit resolution; it is peeled off before
 * dispatch, because the verb table knows nothing about numbers.
 */
export interface PrInvocation {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  /** The `#123` (or `123`) before the verb, when one was given. */
  number: number | undefined;
}

/** The leading `#123` or `123`, shifted off `list` when it is there. */
export function leadingNumber(list: string[]): number | undefined {
  const match = list[0] === undefined ? null : /^#?(\d+)$/.exec(list[0]);
  if (match === null) return undefined;
  list.shift();
  return Number.parseInt(match[1] ?? "", 10);
}

/** `comments [--all]`; anything else is a usage error. */
export function commentsOptions(rest: string[]): { all: boolean } {
  if (rest.length === 0) return { all: false };
  if (rest.length === 1 && rest[0] === "--all") return { all: true };
  throw new UsageError("usage: comments [--all]");
}

/** `create [--ready] [--base <ref>]`; an unknown option or a missing ref is a usage error. */
export function createOptions(rest: string[]): {
  ready: boolean;
  base: string | undefined;
} {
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
        throw new UsageError("--base needs a ref");
      }
      base = value;
      i++;
    } else {
      throw new UsageError(`unknown option "${word}"`);
    }
  }
  return { ready, base };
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

/** The candidates among `options` for the partial `word`, as completion items. */
function flags(options: string[], word: string): AutocompleteItem[] {
  return options
    .filter((option) => option.startsWith(word))
    .map((option) => ({ value: option, label: option }));
}

/**
 * The worktree snapshot and the pull request this invocation resolves to,
 * or undefined after saying why nothing could be resolved. `/pr` may be the
 * first thing a session runs after a checkout changed underneath it, so the
 * snapshot resolution reads is refreshed from git first.
 */
async function locate(inv: PrInvocation): Promise<
  | {
      snapshot: WorktreeSnapshot;
      resolution: Exclude<PrResolution, { kind: "unknown" }>;
    }
  | undefined
> {
  const snapshot = await refreshWorktrees(inv.pi, inv.ctx.cwd);
  const resolution = await currentPullRequest(inv.pi, snapshot, {
    number: inv.number,
  });
  if (resolution.kind === "unknown" || snapshot === undefined) {
    inv.ctx.ui.notify(
      `/pr: ${resolution.kind === "unknown" ? resolution.reason : "no snapshot"}`,
      "warning",
    );
    return undefined;
  }
  return { snapshot, resolution };
}

/** The pull request's detail, or undefined after saying the repository is unreachable. */
async function detailOf(
  inv: PrInvocation,
  snapshot: WorktreeSnapshot,
  pr: PullRequest,
): Promise<PullRequestDetail | undefined> {
  const detail = await ensureDetail(inv.pi, snapshot.commonDir, pr.number);
  if (detail === undefined) {
    inv.ctx.ui.notify(`/pr: ${requireRepo().slug} is unreachable`, "warning");
  }
  return detail;
}

/**
 * `/pr`: everything this session knows about the active worktree's pull
 * request. Every verb resolves from that worktree's branch rather than from
 * a stored pointer or a panel cursor, so exactly one pull request can ever
 * be meant; `#123` names another explicitly. Writes revalidate first and
 * refuse while local commits are unpushed, because a review that has not
 * seen your last commit is not a review of your branch. Nothing here acts
 * without a verb or a number naming what to act on, and `create` is the
 * only verb that opens anything.
 */
const command = defineCommand<PrInvocation>({
  name: "pr",
  description: "Show, refresh, create, and publish the branch's pull request",
  help: (text, inv, error) => {
    inv.ctx.ui.notify(text, error === undefined ? "info" : "error");
  },
  guard: runChange,
  notes: [["#123 <verb>", "the same verbs against an explicit number"]],
  verbs: {
    show: noArgs({
      usage: "",
      description: "the active worktree's pull request",
      changes: false,
      run: async (_rest, inv) => {
        const at = await locate(inv);
        if (at === undefined) return;
        const { resolution } = at;
        if (resolution.kind === "none") {
          inv.ctx.ui.notify(
            `No open pull request for ${resolution.branch}. /pr create opens one.`,
            "info",
          );
          return;
        }
        const note = aheadNote(resolution);
        inv.ctx.ui.notify(
          [headline(resolution.pr), resolution.pr.url, note]
            .filter((line) => line !== "")
            .join("\n"),
          note === "" ? "info" : "warning",
        );
      },
    }),
    comments: {
      usage: "[--all]",
      description: "unresolved review threads (--all: resolved and bots too)",
      changes: false,
      complete: (done, word) =>
        done.length === 0 ? flags(["--all"], word) : [],
      run: async (rest, inv) => {
        const { all } = commentsOptions(rest);
        const at = await locate(inv);
        if (at === undefined) return;
        const { pr } = requirePr(at.resolution);
        const detail = await detailOf(inv, at.snapshot, pr);
        if (detail === undefined) return;
        inv.ctx.ui.notify(
          `${headline(pr)}\n${describeComments(detail, all)}`,
          "info",
        );
      },
    },
    checks: noArgs({
      usage: "",
      description: "every check, with its link",
      changes: false,
      run: async (_rest, inv) => {
        const at = await locate(inv);
        if (at === undefined) return;
        const { pr } = requirePr(at.resolution);
        const detail = await detailOf(inv, at.snapshot, pr);
        if (detail === undefined) return;
        inv.ctx.ui.notify(`${headline(pr)}\n${describeChecks(detail)}`, "info");
      },
    }),
    web: noArgs({
      usage: "",
      description: "open it in the browser",
      changes: false,
      run: async (_rest, inv) => {
        const at = await locate(inv);
        if (at === undefined) return;
        const { pr } = requirePr(at.resolution);
        await openInBrowser(inv.pi, requireRepo(), pr.number);
        inv.ctx.ui.notify(`Opened #${pr.number} in the browser`, "info");
      },
    }),
    refresh: noArgs({
      usage: "",
      description: "refetch the index and this pull request",
      changes: false,
      run: async (_rest, inv) => {
        const at = await locate(inv);
        if (at === undefined) return;
        await refreshIndex(inv.pi, at.snapshot.commonDir, { force: true });
        const fresh = await currentPullRequest(inv.pi, at.snapshot, {
          number: inv.number,
        });
        if (fresh.kind !== "pr") {
          inv.ctx.ui.notify(
            fresh.kind === "none"
              ? `No open pull request for ${fresh.branch}`
              : fresh.reason,
            "info",
          );
          return;
        }
        inv.ctx.ui.notify(`Refreshed ${headline(fresh.pr)}`, "info");
      },
    }),
    create: {
      usage: "[--ready] [--base <ref>]",
      description: "push, draft, and open one (draft unless --ready)",
      changes: true,
      complete: (done, word) =>
        done.at(-1) === "--base"
          ? []
          : flags(
              ["--ready", "--base"].filter((flag) => !done.includes(flag)),
              word,
            ),
      run: async (rest, inv) => {
        if (inv.number !== undefined) {
          throw new UsageError(
            "opens a new pull request, so it takes no number",
          );
        }
        const { ready, base } = createOptions(rest);
        const snapshot = await refreshWorktrees(inv.pi, inv.ctx.cwd);
        await runCreate(inv.pi, inv.ctx, snapshot, base, ready);
      },
    },
    ready: noArgs({
      usage: "",
      description: "take it out of draft",
      changes: true,
      run: async (_rest, inv) => {
        const at = await locate(inv);
        if (at === undefined) return;
        await runReady(inv.pi, inv.ctx, at.snapshot, inv.number);
      },
    }),
  },
});

/** What pi's command list says about `/pr`. */
export const PR_DESCRIPTION = command.description;

/** The words `/pr` dispatches as verbs, `help` included; what `:pr` hands the cmd-line highlighter. */
export const PR_VERBS = command.verbs;

/**
 * Runs `/pr <args>`. The leading number comes before the verb, where the
 * verb table would take it for an unknown verb, so it is peeled off here
 * and carried on the invocation; a number with no verb shows that pull
 * request, and a bare `/pr` is the help.
 */
export async function runPrCommand(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
): Promise<void> {
  const list = words(args);
  const number = leadingNumber(list);
  const inv: PrInvocation = { pi, ctx, number };
  if (list.length === 0 && number !== undefined) {
    await command.handler("show", inv);
    return;
  }
  await command.handler(list.join(" "), inv);
}

/**
 * Argument completion for `/pr`. A leading number followed by a space is
 * stripped before the verb table is asked and put back on every value, so
 * the whole argument string pi replaces still carries it; a number still
 * being typed gets nothing.
 */
export async function prArgumentCompletions(
  prefix: string,
): Promise<AutocompleteItem[]> {
  if (/^\s*#?\d+$/.test(prefix)) return [];
  const match = /^\s*(#?\d+)\s+([\s\S]*)$/.exec(prefix);
  if (match === null) return command.getArgumentCompletions(prefix);
  const number = match[1] ?? "";
  const items = await command.getArgumentCompletions(match[2] ?? "");
  return items.map((item) => ({ ...item, value: `${number} ${item.value}` }));
}

/**
 * `/pr ready`: revalidates the one pull request before acting, refuses while
 * the branch has commits GitHub has not seen, and names what it resolved to
 * in the confirm rather than asking about "the current PR".
 */
type Delivery = NonNullable<PullRequestContext["delivery"]>;
async function deliveryFor(
  ctx: ExtensionCommandContext,
  branch: string,
  ready: boolean,
  answers: Awaited<ReturnType<typeof pullRequestContext>>,
): Promise<Delivery | undefined> {
  const refusal = answers.find(isRefusal);
  if (refusal) throw new Error(refusal.refusal);
  let delivery = answers.find(
    (a): a is PullRequestContext => !isRefusal(a) && !!a.delivery,
  )?.delivery;
  if (
    delivery?.verify &&
    (await confirm(
      ctx,
      "Run final acceptance first?",
      `${branch} · ${delivery.tip} · ${delivery.verdict}`,
      { objective: delivery.objective },
    ))
  ) {
    await delivery.verify();
    answers.splice(
      0,
      answers.length,
      ...(await pullRequestContext(ctx, branch, (error) => {
        throw error;
      })),
    );
    const failure = answers.find(isRefusal);
    if (failure) throw new Error(failure.refusal);
    delivery = answers.find(
      (a): a is PullRequestContext => !isRefusal(a) && !!a.delivery,
    )?.delivery;
    if (!delivery)
      throw new Error(
        "Objective changed during acceptance. Review /obj status.",
      );
  }
  if (ready && delivery && delivery.verdict !== "verified")
    throw new Error(
      `Ready publication needs a current pass. ${branch} is ${delivery.verdict}. Check /obj status.`,
    );
  return delivery;
}
async function recheck(
  ctx: ExtensionCommandContext,
  branch: string,
  preview: Delivery,
) {
  const answers = await pullRequestContext(ctx, branch, (error) => {
    throw error;
  });
  if (
    answers.some(isRefusal) ||
    !answers.some(
      (a) =>
        !isRefusal(a) &&
        a.delivery?.tip === preview.tip &&
        a.delivery.verdict === preview.verdict,
    )
  )
    throw new Error(
      "Objective changed since preview. Review the current tip before publishing.",
    );
}

async function runReady(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  snapshot: WorktreeSnapshot,
  number: number | undefined,
): Promise<void> {
  await refreshIndex(pi, snapshot.commonDir, { force: true });
  const resolution = requirePr(
    await currentPullRequest(pi, snapshot, { number }),
  );
  const note = aheadNote(resolution);
  if (note !== "") {
    throw new Error(`/pr ready refused: ${note}`);
  }
  const { pr } = resolution;
  if (!pr.isDraft) {
    ctx.ui.notify(`#${pr.number} is already ready for review`, "info");
    return;
  }
  const delivery = await deliveryFor(
    ctx,
    pr.branch,
    true,
    await pullRequestContext(ctx, pr.branch, (error) => {
      throw error;
    }),
  );
  let preview = `Ready ${headline(pr)}?`;
  const readRemote = async () => {
    const result = await pi.exec(
      "gh",
      [
        "pr",
        "view",
        String(pr.number),
        "--repo",
        requireRepo().slug,
        "--json",
        "title,body,headRefOid",
      ],
      { cwd: ctx.cwd },
    );
    if (result.code !== 0) throw new Error(result.stderr);
    const remote = JSON.parse(result.stdout);
    if (remote.headRefOid !== delivery?.tip)
      throw new Error("The PR does not point at the verified commit.");
    return [
      remote.title,
      remote.body,
      delivery?.verdict,
      remote.headRefOid,
    ].join("\n");
  };
  if (delivery) preview = await readRemote();
  const go = await confirm(ctx, "Mark ready for review", preview, {
    objective: delivery?.objective,
  });
  if (!go) {
    ctx.ui.notify(`#${pr.number} left as a draft`, "info");
    return;
  }
  if (delivery) {
    await recheck(ctx, pr.branch, delivery);
    if ((await readRemote()) !== preview)
      throw new Error("PR changed since confirmation.");
  }
  await markReady(pi, requireRepo(), pr.number);
  await refreshIndex(pi, snapshot.commonDir, { force: true });
  githubNotice(pi, `#${pr.number} is ready for review`, "success");
}

/**
 * `/pr create`: drafts a title and body with `pr-drafter`, confirms base,
 * branch, commit count, and title — saying that confirming will push — and
 * only then pushes and opens the pull request. It opens a draft unless
 * `--ready`, which is the safer default for a pull request nobody has read
 * yet. A context provider that refuses the branch (a workflow whose work on
 * it is unfinished) stops it before the drafter runs.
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
  snapshot: WorktreeSnapshot | undefined,
  requestedBase: string | undefined,
  ready: boolean,
): Promise<void> {
  const commonDir = snapshot?.commonDir;
  if (commonDir !== undefined) {
    await refreshIndex(pi, commonDir, { force: true });
  }
  const resolution = await currentPullRequest(pi, snapshot);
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

  const answers = await pullRequestContext(ctx, branch, (error) => {
    ctx.ui.notify(
      `Drafting without context: ${errorMessage(error)}`,
      "warning",
    );
  });
  const refusals = answers.filter(isRefusal);
  if (refusals.length > 0) {
    ctx.ui.notify(
      `/pr create refused: ${refusals.map((r) => r.refusal).join("; ")}`,
      "warning",
    );
    return;
  }
  const delivery = await deliveryFor(ctx, branch, ready, answers);
  const context = answers.filter(
    (answer): answer is PullRequestContext => !isRefusal(answer),
  );
  ctx.ui.notify(
    context.length === 0
      ? "Drafting the pull request…"
      : `Drafting the pull request from ${context.map((c) => c.label).join(", ")}…`,
    "info",
  );
  // Filled by the agents wiring's `session_start`, or here on first use
  // when this module is loaded without it.
  await ensureLogRoot(pi, ctx.cwd);
  const handle = spawnAgent(spawnOptions(ctx), prDrafterAgent, {
    // The drafter belongs to no stage: it runs on the default row.
    ...spawnChoice(await defaultChoice(pi, ctx)),
    prompt: prDraftPrompt(base, branch, context),
    reportsFailure: true,
    outputSchema: pullRequestDraftSchema,
  });
  const result = await handle.wait();
  if (result.status !== "completed") {
    throw new Error(
      `pr-drafter ${result.status}${result.errorMessage === undefined ? "" : `: ${result.errorMessage}`}\n${TRANSCRIPT_HINT}`,
    );
  }
  const title = result.value.title.trim();
  const body = [
    result.value.body.trim(),
    ...(delivery
      ? [`Verification: ${delivery.verdict} at ${delivery.tip}`]
      : []),
  ].join("\n\n");

  const go = await confirm(
    ctx,
    ready ? "Open pull request" : "Open draft pull request",
    [
      `${branch} → ${base} in ${repo.slug}`,
      `${commits < 0 ? "?" : commits} commit${commits === 1 ? "" : "s"}`,
      "",
      title,
      body,
      "",
      `This pushes ${branch} to origin and opens the pull request.`,
    ].join("\n"),
    { objective: delivery?.objective },
  );
  if (!go) {
    ctx.ui.notify(`Nothing pushed, no pull request opened`, "info");
    return;
  }

  ctx.ui.notify(`Pushing ${branch} to origin…`, "info");
  if (delivery) await recheck(ctx, branch, delivery);
  await pushBranch(pi, ctx.cwd, branch, delivery?.tip);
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
  githubNotice(pi, `Opened ${ready ? "" : "draft "}${url}`, "success");
}
