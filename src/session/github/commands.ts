import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { prDrafterAgent } from "../../agents/pr-drafter.ts";
import { askedNow } from "../../core/answers/api.ts";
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
  pullRequestHead,
  pushBranch,
  pushDestinations,
  type RepoRef,
  remoteHead,
  unresolvedThreads,
} from "../../core/github/api.ts";
import { errorMessage, withoutCredentials } from "../../core/notice/api.ts";
import { spawnAgent } from "../../core/subagents/api.ts";
import type { WorktreeSnapshot } from "../../core/worktree/api.ts";
import {
  defaultChoice,
  ensureLogRoot,
  spawnChoice,
  spawnOptions,
  TRANSCRIPT_HINT,
} from "../agents/api.ts";
import { refreshWorktrees } from "../worktrees/api.ts";
import {
  isRefusal,
  type PullRequestContext,
  pullRequestContext,
} from "./context.ts";
import { checkGlyph, hiddenThreadCount } from "./display.ts";
import {
  beginDraft,
  draftBody,
  findDraft,
  intact,
  leftPublic,
  normalized,
  type PullRequestDraft,
  postDraft,
  settleDraft,
  waitingDraft,
} from "./draft.ts";
import { githubNotice } from "./notice.ts";
import {
  currentPullRequest,
  ensureDetail,
  freshPullRequest,
  freshRepository,
  github,
  refreshIndex,
} from "./store.ts";

/** How many lines of one comment body the notification shows. */
const BODY_LINES = 8;

/** What `/git pr create` asks the drafting agent for. */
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
 * One `/git pr` invocation: the session plus the number that came before the
 * verb. Every verb but `create` takes an optional leading `#123`, which is
 * the escape hatch out of implicit resolution; it is peeled off before
 * dispatch, because the verb table knows nothing about numbers.
 */
export interface PrInvocation {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  /** The `#123` (or `123`) before the verb, when one was given. */
  number: number | undefined;
  /** The call's, when a tool runs the verb: once it stops, no draft is made. */
  signal?: AbortSignal;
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

/** `/git pr comments` in full: threads by file, then reviews, then what was elided. */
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
      `${hidden} resolved or from bots (/git pr comments --all shows them)`,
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

/** `/git pr checks`: one row per run, with whatever link it carries. */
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
      ? `no open pull request for ${resolution.branch}; /git pr create drafts one`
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
 * or undefined after saying why nothing could be resolved. `/git pr` may be the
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
      `/git pr: ${resolution.kind === "unknown" ? resolution.reason : "this is not a git repository Orca can read"}`,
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
    inv.ctx.ui.notify(
      `/git pr: ${requireRepo().slug} is unreachable`,
      "warning",
    );
  }
  return detail;
}

/**
 * `/git pr`: everything this session knows about the active worktree's pull
 * request. Every verb resolves from that worktree's branch rather than from
 * a stored pointer or a panel cursor, so exactly one pull request can ever
 * be meant; `#123` names another explicitly. Writes revalidate first and
 * refuse while local commits are unpushed, because a review that has not
 * seen your last commit is not a review of your branch. Nothing here acts
 * without a verb or a number naming what to act on, and `create` is the
 * only verb that opens anything.
 */
const command = defineCommand<PrInvocation>({
  name: "git pr",
  description: "Show, refresh, create, and publish the branch's pull request",
  help: (text, inv, error) => {
    inv.ctx.ui.notify(text, error === undefined ? "info" : "error");
  },
  notes: [["#123 <verb>", "the same verbs against an explicit number"]],
  verbs: {
    show: noArgs({
      usage: "",
      description: "the active worktree's pull request",
      run: async (_rest, inv) => {
        const at = await locate(inv);
        if (at === undefined) return;
        const { resolution } = at;
        if (resolution.kind === "none") {
          inv.ctx.ui.notify(
            `No open pull request for ${resolution.branch}. /git pr create drafts one.`,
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
      run: async (_rest, inv) => {
        // The repository too: origin may be another one than it was.
        const snapshot = await refreshWorktrees(inv.pi, inv.ctx.cwd);
        if (snapshot !== undefined)
          await freshRepository(inv.pi, snapshot.commonDir);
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
      description:
        "draft one and ask in the chat before anything is pushed or opened (a draft unless --ready)",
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
        await runCreate(inv.pi, inv.ctx, snapshot, base, ready, inv.signal);
      },
    },
    ready: noArgs({
      usage: "",
      description:
        "take it out of draft, once final acceptance passed where an objective owns the branch",
      run: async (_rest, inv) => {
        const snapshot = await refreshWorktrees(inv.pi, inv.ctx.cwd);
        await runReady(inv.pi, inv.ctx, snapshot, inv.number, inv.signal);
      },
    }),
  },
});

/** What pi's command list says about `/git pr`. */
export const PR_DESCRIPTION = command.description;

/** The words `/git pr` dispatches as verbs, `help` included, for the cmd-line highlighter. */
export const PR_VERBS = command.verbs;

export const PR_USAGE = command.usage;

/** Whether `word` is the number before `/git pr`'s verb (`#123 show`): the test of `leadingNumber`, without its shift. */
export const prLeadingArgument = (word: string): boolean =>
  /^#?\d+$/.test(word);

/**
 * Runs `/git pr <args>`. The leading number comes before the verb, where the
 * verb table would take it for an unknown verb, so it is peeled off here
 * and carried on the invocation; a number with no verb shows that pull
 * request, and a bare `/git pr` is the help.
 */
export async function runPrCommand(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  args: string,
  signal?: AbortSignal,
): Promise<void> {
  const list = words(args);
  const number = leadingNumber(list);
  const inv: PrInvocation = {
    pi,
    ctx,
    number,
    ...(signal ? { signal } : {}),
  };
  if (list.length === 0 && number !== undefined) {
    await command.handler("show", inv);
    return;
  }
  await command.handler(list.join(" "), inv);
}

/**
 * Argument completion for `/git pr`. A leading number followed by a space is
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

type Delivery = NonNullable<PullRequestContext["delivery"]>;

/**
 * What the workflow that owns `branch` says of its delivery, or a throw
 * when it refuses the branch. A pull request that is to be ready needs a
 * final acceptance that passed for this commit: where one is due it runs
 * here, said before it starts, and without a pass it is refused. A draft
 * runs none, and says that it is unverified.
 */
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
  if (ready && delivery?.verify) {
    ctx.ui.notify(
      `Running final acceptance of ${branch} first: a pull request is marked ready only once it passed for this commit (it is ${delivery.verdict} now). If it fails, the build may add a fix phase.`,
      "info",
    );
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
        "The objective changed while its final acceptance ran. /obj status says where it stands.",
      );
  }
  if (ready && delivery && delivery.verdict !== "verified")
    throw new Error(
      `Not marked ready: final acceptance has not passed for the tip of ${branch} (${delivery.verdict}). /obj status says why.`,
    );
  return delivery;
}

/** Throws unless the delivery of `branch` is still what `shown` said: the same tip, the same verdict. */
async function recheck(
  ctx: ExtensionContext,
  branch: string,
  shown: Pick<Delivery, "tip" | "verdict">,
) {
  const answers = await pullRequestContext(ctx, branch, (error) => {
    throw error;
  });
  if (
    answers.some(isRefusal) ||
    !answers.some(
      (a) =>
        !isRefusal(a) &&
        a.delivery?.tip === shown.tip &&
        a.delivery.verdict === shown.verdict,
    )
  )
    throw new Error(
      `The objective on ${branch} changed since this was looked at, so nothing was published. /obj status says where it stands.`,
    );
}

/**
 * `/git pr ready`: looks the repository and the one pull request up afresh
 * (`freshPullRequest`) and refuses while the branch has commits GitHub has
 * not seen. It asks nothing: where a workflow owns the branch it marks the
 * pull request ready only when its final acceptance passed for the very
 * commit the pull request points at, running it first where it is due.
 * Right before it marks, GitHub is asked which commit the pull request is
 * at, with or without such a workflow. What it did names the pull request
 * and what it merges into.
 */
async function runReady(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  snapshot: WorktreeSnapshot | undefined,
  number: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const fresh = await freshPullRequest(pi, snapshot, { number });
  if (fresh.kind === "unknown") {
    ctx.ui.notify(`/git pr ready: ${fresh.reason}`, "warning");
    return;
  }
  const { repo } = fresh;
  const resolution = requirePr(fresh.resolution);
  const note = aheadNote(resolution);
  if (note !== "") {
    throw new Error(`/git pr ready refused: ${note}`);
  }
  const { pr } = resolution;
  const named = `#${pr.number} (${pr.branch} into ${pr.base})`;
  if (!pr.isDraft) {
    ctx.ui.notify(`${named} is already ready for review`, "info");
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
  // Right before it is published: the objective as it was verified, and
  // the pull request on GitHub at that very commit, or at the checkout's.
  if (delivery) await recheck(ctx, pr.branch, delivery);
  const expected = delivery?.tip ?? resolution.localHead;
  const there = await pullRequestHead(pi, repo, pr.number);
  if (there !== expected)
    throw new Error(
      delivery
        ? `Not marked ready: ${named} on GitHub does not point at the verified commit ${expected.slice(0, 7)}. Push it first.`
        : `Not marked ready: ${named} on GitHub is at ${there.slice(0, 7)}, and this checkout at ${expected.slice(0, 7)}. Push or fetch first.`,
    );
  // A tool's call that was stopped marks nothing.
  signal?.throwIfAborted();
  await markReady(pi, repo, pr.number);
  if (snapshot) await refreshIndex(pi, snapshot.commonDir, { force: true });
  githubNotice(
    pi,
    delivery
      ? `${named} is ready for review: final acceptance passed for ${delivery.tip.slice(0, 7)}`
      : `${named} is ready for review`,
    "success",
  );
}

/** The commit the checkout at `cwd` is on. */
async function headOf(pi: ExtensionAPI, cwd: string): Promise<string> {
  const result = await pi.exec("git", ["rev-parse", "HEAD"], { cwd });
  if (result.code !== 0)
    throw new Error(`git cannot read HEAD: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/**
 * `/git pr create`: drafts a title and body with `pr-drafter` and puts the
 * draft in the chat as a question that waits (`postDraft`). It pushes
 * nothing and opens nothing: a reply the user sent with that draft before
 * them does (`answerDraft`). It drafts a draft pull request unless
 * `--ready`, which is the safer default for one nobody has read yet. A
 * context provider that refuses the branch (a workflow whose work on it is
 * unfinished) stops it before the drafter runs.
 *
 * The repository and its pull requests are looked up afresh first
 * (`freshPullRequest`): a stale `none` is what would draft for a branch
 * that already has a pull request, or for a repository origin has left.
 */
async function runCreate(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  snapshot: WorktreeSnapshot | undefined,
  requestedBase: string | undefined,
  ready: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const fresh = await freshPullRequest(pi, snapshot);
  if (fresh.kind === "unknown") {
    ctx.ui.notify(`/git pr create: ${fresh.reason}`, "warning");
    return;
  }
  const { repo, resolution } = fresh;
  if (resolution.kind === "pr") {
    ctx.ui.notify(
      `${resolution.branch} already has ${headline(resolution.pr)}`,
      "info",
    );
    return;
  }

  const branch = resolution.branch;
  const base = requestedBase ?? (await defaultBranch(pi, repo));

  // Commits on HEAD that the base does not have — the same number before and
  // after the push, so it is counted while nothing has been published yet.
  // `origin/<base>` is the honest comparison; a layout that has never
  // fetched the base falls back to whatever `base` names locally.
  let commits = await countAhead(pi, ctx.cwd, `origin/${base}`);
  if (commits < 0) commits = await countAhead(pi, ctx.cwd, base);

  const answers = await pullRequestContext(ctx, branch, (error) => {
    // Ready for review needs to know that no objective owns the branch
    // unverified: without an answer there is none to go by.
    if (ready)
      throw new Error(
        `Not drafted: it could not be told whether an objective owns ${branch} (${errorMessage(error)}), and a pull request is ready for review only once that is known. /git pr create without --ready drafts a draft.`,
      );
    ctx.ui.notify(
      `Drafting without what an objective may say of ${branch} (${errorMessage(error)}). It is asked again before anything is opened.`,
      "warning",
    );
  });
  const refusals = answers.filter(isRefusal);
  if (refusals.length > 0) {
    ctx.ui.notify(
      `/git pr create refused: ${refusals.map((r) => r.refusal).join("; ")}`,
      "warning",
    );
    return;
  }
  const delivery = await deliveryFor(ctx, branch, ready, answers);
  const context = answers.filter(
    (answer): answer is PullRequestContext => !isRefusal(answer),
  );
  // What the draft is of: the commit that is there before the drafter reads it.
  const head = delivery?.tip ?? (await headOf(pi, ctx.cwd));
  ctx.ui.notify(
    context.length === 0
      ? "Drafting the pull request…"
      : `Drafting the pull request from ${context.map((c) => c.label).join(", ")}…`,
    "info",
  );
  // Filled by the agents wiring's `session_start`, or here on first use
  // when this module is loaded without it.
  await ensureLogRoot(pi, ctx.cwd);
  const choice = spawnChoice(await defaultChoice(pi, ctx));
  // A tool's call that was stopped launches no drafter, ends one that runs
  // and posts no draft.
  signal?.throwIfAborted();
  const handle = spawnAgent(spawnOptions(ctx), prDrafterAgent, {
    // The drafter belongs to no stage: it runs on the default row.
    ...choice,
    prompt: prDraftPrompt(base, branch, context),
    reportsFailure: true,
    outputSchema: pullRequestDraftSchema,
  });
  const stop = () => handle.kill();
  signal?.addEventListener("abort", stop, { once: true });
  const result = await handle
    .wait()
    .finally(() => signal?.removeEventListener("abort", stop));
  signal?.throwIfAborted();
  if (result.status !== "completed") {
    throw new Error(
      `The pull request could not be drafted: its agent ${result.status === "aborted" ? "was stopped" : "failed"}${result.errorMessage === undefined ? "" : ` (${result.errorMessage})`}. Nothing was pushed or opened.\n${TRANSCRIPT_HINT}`,
    );
  }
  postDraft(pi, {
    cwd: ctx.cwd,
    repo: repo.slug,
    branch,
    base,
    head,
    commits,
    ready,
    title: result.value.title,
    body: result.value.body,
    ...(delivery
      ? {
          delivery: {
            tip: delivery.tip,
            verdict: delivery.verdict,
            ...(delivery.objective ? { objective: delivery.objective } : {}),
            ...(delivery.verify ? { verifiable: true as const } : {}),
          },
        }
      : {}),
  });
}

/** What the user's reply to a draft comes to, as the model passes it on. */
export const DRAFT_REPLIES = ["open", "change", "decline"] as const;
export type DraftReply = (typeof DRAFT_REPLIES)[number];

/** What came of a reply: for the model, and in other words for the user's row. */
export interface DraftOutcome {
  model: string;
  user: string;
  level: "info" | "success" | "warning" | "error";
  /** A notice in the chat says it already: the row has nothing to add. */
  told?: boolean;
}

const refused = (model: string, user: string): DraftOutcome => ({
  model,
  user,
  level: "warning",
});

/**
 * Acts on the user's reply to the draft that waits, and on nothing else:
 * only while they are behind the run (`behind`), and only when the message
 * the model answers was sent with that very draft in the chat before them
 * (`saw`). `open` pushes the commit the draft was shown for and opens what
 * it showed, after every check a publication had before: the branch still
 * has no pull request, it has not moved, and its delivery is what was
 * shown. `change` asks anew with another title or text, which opens
 * nothing. `decline` drops the draft.
 *
 * `signal` is the run's: stopped before the reply is used up, nothing
 * happens and the draft still waits; stopped later, nothing further is
 * begun, and what did happen is said from a look at GitHub.
 */
export async function answerDraft(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  reply: DraftReply,
  change: { title?: string; body?: string },
  behind: boolean,
  saw: { question: string } | undefined,
  signal?: AbortSignal,
): Promise<DraftOutcome> {
  if (!behind)
    return refused(
      "Nothing opened: a pull request is opened only on the user's own reply, and this turn did not come from them. Do not try again now. Say in a line what waits, and wait for their message.",
      "Nothing opened: only a reply of yours opens a pull request, and this turn was not started by one.",
    );
  const draft = waitingDraft();
  if (!draft)
    return refused(
      "Nothing opened: no pull request draft waits in this chat. When the user asked for a pull request, git_pr with create drafts one.",
      "Nothing opened: no pull request draft waits here. /git pr create drafts one.",
    );
  if (saw?.question !== draft.id) {
    // A question that was put in the chat later takes every reply: saying
    // it again changes nothing until that one is settled or this one is last.
    const now = askedNow();
    if (now !== draft.id)
      return refused(
        "Nothing opened, and nothing changed: another question was put in the chat after this draft, and the user's replies go to that one now. Do not call this again for that message. Tell the user to answer or decline the later question first, or, when they would have this one first, draft it again with git_pr, which puts it last.",
        "Nothing opened: another question came into the chat after this draft and takes your replies now. Answer or decline that one first, or run /git pr create, which drafts again and puts the draft last.",
      );
    return refused(
      "Nothing opened, and nothing changed: the draft waits in the chat, and the message this turn answers was not sent with it before the user. It came before the draft, or with another question in the chat. Do not call this again for that message. Ask the user to reply now that the draft is before them.",
      "Nothing opened: that message was sent before this draft was on screen. Reply again now that it is, and it is opened.",
    );
  }
  // What is public of it already, or may be, wherever the draft's end is told.
  const left = leftPublic(draft);
  /** A run that was stopped uses no reply up: nothing is published, changed or dropped. */
  const stopped = (): DraftOutcome =>
    refused(
      "Nothing was done with the draft: the run was stopped first. The draft still waits.",
      "Nothing was done with the draft: you stopped the run first. It still waits: reply again.",
    );
  if (signal?.aborted) return stopped();
  if (reply === "decline") {
    settleDraft(
      pi,
      draft.id,
      `Pull request draft for ${draft.branch} dropped. ${left ?? "Nothing was pushed or opened"}; /git pr create drafts a new one.`,
      "quiet",
    );
    return {
      model: `The draft was dropped. ${left ?? "Nothing was pushed or opened"}.`,
      user: "",
      level: "info",
      told: true,
    };
  }
  if (reply === "change") {
    const title = change.title && normalized(change.title);
    const body = change.body && normalized(change.body);
    if (!title && !body)
      return refused(
        "Nothing changed: `change` needs the new `title`, the new `body`, or both, whole, as the user asked for them.",
        "Nothing changed: the new title or text was not passed on. Say again what to change.",
      );
    const { id: _id, ...rest } = draft;
    postDraft(pi, {
      ...rest,
      ...(title ? { title } : {}),
      ...(body ? { body } : {}),
    });
    return {
      model:
        "The changed draft is in the chat as a new question, and nothing was opened. Stop here: the user replies to it once they have read it.",
      user: "",
      level: "info",
      told: true,
    };
  }
  // From here on it opens: every check of a publication, right before it,
  // each looked up afresh, and none taken for passed that did not answer.
  /**
   * The draft is over, for `because`. `seen` says that GitHub was just
   * looked at and `because` is what it has: the earlier account of what is
   * public (`left`) is then no longer said beside it.
   */
  const stale = (because: string, seen = false): DraftOutcome => {
    // A run that was stopped drops no draft.
    if (signal?.aborted) return stopped();
    const why = withoutCredentials(because);
    const public_ = seen ? "" : ` ${left}.`;
    settleDraft(
      pi,
      draft.id,
      left
        ? `Pull request not opened: ${why}. Nothing more was pushed.${public_} /git pr create drafts it again.`
        : `Pull request not opened, and nothing pushed: ${why}. /git pr create drafts it again.`,
      "warning",
    );
    return {
      model: `Nothing opened${left ? `, and nothing more pushed${seen ? "" : `. ${left}`}` : " and nothing pushed"}: ${why}. The draft is dropped: once the user asks for a new one, git_pr drafts it.`,
      user: "",
      level: "warning",
      told: true,
    };
  };
  /** A check that could not be made: nothing is published, and the draft waits. */
  const unsure = (because: string): DraftOutcome => {
    const why = withoutCredentials(because);
    return refused(
      `Nothing opened${left ? "" : " and nothing pushed"}: ${why}. The draft still waits; do not call this again for the same message.`,
      `Nothing opened${left ? "" : ", and nothing pushed"}: ${why}. The draft still waits: reply again once that is settled.`,
    );
  };
  if (!intact(draft))
    return stale("the draft is not the one that was shown any more");
  if (ctx.cwd !== draft.cwd)
    return stale(`this session is no longer in ${draft.cwd}`);
  const snapshot = await refreshWorktrees(pi, ctx.cwd);
  if (snapshot?.commonDir === undefined)
    return unsure("git does not say which repository this is");
  // The repository as it is now, and a list GitHub gave just now: only
  // that says that the branch has no pull request.
  const fresh = await freshPullRequest(pi, snapshot);
  if (fresh.kind === "unknown")
    return unsure(
      `GitHub did not say whether ${draft.branch} has a pull request (${fresh.reason.replace(/\.$/, "")})`,
    );
  const { repo, resolution } = fresh;
  if (repo.slug !== draft.repo)
    return stale(`the repository is ${repo.slug} now, not ${draft.repo}`);
  if (resolution.kind === "pr")
    return stale(
      `${resolution.branch} already has #${resolution.pr.number} ${resolution.pr.title}`,
      true,
    );
  if (resolution.branch !== draft.branch)
    return stale(
      `the checkout is on ${resolution.branch} now, not on ${draft.branch}`,
    );
  const head = await headOf(pi, ctx.cwd);
  if (head !== draft.head)
    return stale(
      `${draft.branch} moved from ${draft.head.slice(0, 7)} to ${head.slice(0, 7)} since the draft was shown`,
    );
  // Whose branch it is, and how it is verified: asked again of every
  // workflow, also for a draft that was made when none answered.
  let answers: Awaited<ReturnType<typeof pullRequestContext>>;
  try {
    answers = await pullRequestContext(ctx, draft.branch, (error) => {
      throw error;
    });
  } catch (error) {
    return unsure(
      `it could not be told whether an objective owns ${draft.branch} (${errorMessage(error)})`,
    );
  }
  const refusal = answers.find(isRefusal);
  if (refusal) return stale(refusal.refusal.replace(/\.$/, ""));
  const now = answers.find(
    (a): a is PullRequestContext => !isRefusal(a) && !!a.delivery,
  )?.delivery;
  if (
    now?.tip !== draft.delivery?.tip ||
    now?.verdict !== draft.delivery?.verdict
  )
    return stale(
      `the objective on ${draft.branch} is not as the draft showed it (${now ? `final acceptance: ${now.verdict}` : "none owns the branch now"}). /obj status says where it stands`,
    );
  // Last of all, with nothing asked of the network after it: where a push
  // to origin lands now, whatever the session remembers of it.
  let destinations: Awaited<ReturnType<typeof pushDestinations>>;
  try {
    destinations = await pushDestinations(pi, ctx.cwd);
  } catch (error) {
    return unsure(
      `git does not say where origin pushes to (${errorMessage(error)})`,
    );
  }
  const elsewhere = destinations.find((to) => to?.slug !== draft.repo);
  if (
    destinations.length === 0 ||
    elsewhere !== undefined ||
    destinations.includes(undefined)
  )
    return stale(
      `origin pushes to ${elsewhere?.slug ?? "a place that is no repository on GitHub"} now, not to ${draft.repo}`,
    );
  if (signal?.aborted) return stopped();
  // The reply is used up here, whatever comes of the publication, and the
  // chat says that it began before anything leaves this machine.
  publishing.add(draft.id);
  try {
    beginDraft(
      pi,
      draft.id,
      `Pushing ${draft.head.slice(0, 7)} to ${draft.branch} on origin, and opening the pull request…`,
    );
    try {
      // The commit that was shown and no other, whatever the branch holds
      // by now.
      await pushBranch(pi, ctx.cwd, draft.branch, draft.head, {
        track: !draft.delivery,
        signal,
      });
      const there = await remoteHead(pi, repo, draft.branch);
      if (there !== draft.head)
        throw new Error(
          `GitHub has ${there?.slice(0, 7) ?? "no commit"} for ${draft.branch}, not the ${draft.head.slice(0, 7)} of the draft`,
        );
      if (signal?.aborted)
        throw new Error(
          "the run was stopped before the pull request was opened",
        );
      const url = await createPullRequest(pi, repo, {
        head: draft.branch,
        base: draft.base,
        title: draft.title,
        body: draftBody(draft),
        draft: !draft.ready,
      });
      const number = /\/pull\/(\d+)/.exec(url)?.[1];
      settleDraft(
        pi,
        draft.id,
        // Where it is shows once the row is opened.
        `Opened ${number ? `#${number}` : "the pull request"} · ${draft.title}${draft.ready ? "" : " · draft"}\n${url}`,
        "success",
      );
      await refreshIndex(pi, snapshot.commonDir, { force: true });
      return {
        model: `Opened ${draft.ready ? "the pull request" : "the draft pull request"} ${url}, as the draft showed it.`,
        user: "",
        level: "success",
        told: true,
      };
    } catch (error) {
      // Said as what it is until GitHub was looked at: a call that failed.
      const said = await afterCut(
        pi,
        ctx,
        draft,
        `The publication did not go through: ${errorMessage(error).replace(/\.$/, "")}`,
      );
      return {
        model: `${said} This reply is used up, so stop here.`,
        user: "",
        level: "error",
        told: true,
      };
    }
  } finally {
    publishing.delete(draft.id);
  }
}

/** The drafts whose publication, or the look after it, runs in this process now. */
const publishing = new Set<string>();

/**
 * Says what came of a publication of `draft` that did not end as one that
 * opened (`cut`, without its period, which claims nothing of GitHub), by
 * looking there: nothing of what a failed command printed says what it
 * left. What GitHub does not say is said as not known, never as nothing,
 * the push apart from the opening. Unless a pull request is open by now,
 * the draft is asked again as a new question that says what is public, or
 * may be. Returns what was said.
 */
async function afterCut(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  draft: PullRequestDraft,
  cut: string,
): Promise<string> {
  const why = withoutCredentials(cut);
  const snapshot = await refreshWorktrees(pi, draft.cwd).catch(() => undefined);
  const fresh = await freshPullRequest(pi, snapshot).catch(
    (): Awaited<ReturnType<typeof freshPullRequest>> => ({
      kind: "unknown",
      reason: "",
    }),
  );
  // Only of the very repository and branch the draft was for.
  const known =
    fresh.kind === "fresh" &&
    fresh.repo.slug === draft.repo &&
    fresh.resolution.branch === draft.branch
      ? fresh
      : undefined;
  if (known?.resolution.kind === "pr") {
    const { pr } = known.resolution;
    const said = `${why}. GitHub has the pull request open all the same: #${pr.number} ${pr.url}`;
    settleDraft(pi, draft.id, said, "warning");
    return `${said}.`;
  }
  let there: string | undefined | "unknown" = "unknown";
  if (known)
    there = await remoteHead(pi, known.repo, draft.branch).catch(
      () => "unknown" as const,
    );
  const pushed =
    there === draft.head ? true : there === "unknown" ? "unknown" : undefined;
  const next: PullRequestDraft = (() => {
    const { pushed: _pushed, opened: _opened, ...rest } = draft;
    return {
      ...rest,
      ...(pushed ? { pushed } : {}),
      ...(known ? {} : { opened: "unknown" as const }),
    };
  })();
  const public_ =
    leftPublic(next) ??
    (there === undefined
      ? `GitHub has no ${draft.branch}: nothing was pushed, and no pull request is open`
      : `GitHub has ${String(there).slice(0, 7)} for ${draft.branch}, not the ${draft.head.slice(0, 7)} of the draft, and no pull request is open`);
  const said = `${why}. ${public_}. The draft is asked again below: a new reply tries again.`;
  settleDraft(pi, draft.id, said, "error");
  // A new question, which says what is public by now: the old reply opens nothing more.
  if (ctx.cwd === draft.cwd) {
    const { id: _id, ...rest } = next;
    postDraft(pi, rest);
  }
  return said;
}

/**
 * Has the draft that waited in the chat of `ctx` wait again (`findDraft`): as a
 * session begins, and after the chat lost entries. One whose publication a
 * session that ended had begun is looked at on GitHub first (`afterCut`),
 * beside whatever the session does: nobody waits for it.
 */
export function restoreDraft(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const cut = findDraft(ctx);
  if (!cut || publishing.has(cut.id)) return;
  publishing.add(cut.id);
  void afterCut(
    pi,
    ctx,
    cut,
    `The publication of the pull request for ${cut.branch} was cut off before its end`,
  )
    // A session that ended meanwhile says nothing: its successor looks again.
    .catch(() => {})
    .finally(() => publishing.delete(cut.id));
}
