import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { worktrees } from "../../session/worktrees/api.ts";
import type { Exec } from "../execution/api.ts";
import { defineStore } from "../state/api.ts";
import { resolveWorktree } from "../worktree/api.ts";
import {
  countAhead,
  fetchDetail,
  findPullRequestForBranch,
  INDEX_LIMIT,
  listChecks,
  listOpenPullRequests,
  probe,
} from "./gh.ts";
import type {
  Capability,
  CheckRollup,
  PrResolution,
  PullRequest,
  PullRequestDetail,
  ReviewThread,
} from "./types.ts";

export {
  /**
   * Commits a checkout has that a pull request head does not, and `-1` when
   * that head is not a local object. Exported because the panel joins every
   * worktree to the index at once, where `resolvePullRequest` answers for
   * one; the join itself stays outside this module.
   */
  countAhead,
} from "./gh.ts";
export type {
  Capability,
  CheckRollup,
  CheckRun,
  PrResolution,
  PullRequest,
  PullRequestDetail,
  RepoRef,
  ReviewSummary,
  ReviewThread,
  ThreadComment,
} from "./types.ts";

/** How long an index stays fresh; a `force` refresh ignores it. */
const INDEX_TTL_MS = 60000;

/**
 * Everything this module caches, and nothing it owns. GitHub is the source
 * of truth for every field here: the store exists so a panel can render the
 * last answer instead of blocking on a new one, and every entry carries the
 * timestamp or head that says when it stopped being true. There is no
 * "current pull request" pointer — that is derived from the active worktree
 * on every call, which is why a switch can never leave a stale one behind.
 */
interface GithubState {
  /** Undefined until something probed; a `Capability` is a memoized answer. */
  capability: Capability | undefined;
  index: { prs: PullRequest[]; fetchedAt: number } | undefined;
  detail: ReadonlyMap<number, PullRequestDetail>;
  /** Numbers with a detail fetch in flight, so a panel can show a spinner. */
  pending: ReadonlySet<number>;
  /**
   * Why the last fetch failed, when one did. Deliberately *not* a
   * `Capability`: an expired token, a dropped connection, or a timeout is a
   * bad minute, not a machine without `gh`, and demoting the capability
   * would switch the feature off for the rest of the session. This is
   * cleared by the next success, so every call retries on its own.
   */
  lastFailure: string | undefined;
}

export const github = defineStore<GithubState>({
  capability: undefined,
  index: undefined,
  detail: new Map(),
  pending: new Set(),
  lastFailure: undefined,
});

/** Replaces `lastFailure`, leaving every other field alone. */
function recordFailure(reason: string | undefined): void {
  const state = github.get();
  if (state.lastFailure === reason) return;
  github.set({ ...state, lastFailure: reason });
}

/** The message an error carries, for a reason a human can act on. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Probes `gh` once per session and memoizes the answer. An `unavailable`
 * capability is cached too: a machine without `gh` must not pay a spawn per
 * keystroke to be told so again.
 */
export async function ensureCapability(
  exec: Exec,
  commonDir: string,
): Promise<Capability> {
  const cached = github.get().capability;
  if (cached !== undefined) return cached;
  const capability = await probe(exec, commonDir);
  github.set({ ...github.get(), capability });
  return capability;
}

/**
 * The open pull requests of the layout's `origin`, refetched when the cached
 * index is older than a minute or `force` says so. Undefined — never a throw
 * — when GitHub is unavailable *or* when the fetch itself failed: a slash
 * command that blew up mid-render because a token expired would be worse
 * than one that says it could not look. The reason lands in `lastFailure`,
 * and the capability is left alone so the next call simply tries again.
 */
export async function refreshIndex(
  exec: Exec,
  commonDir: string,
  opts: { force?: boolean } = {},
): Promise<PullRequest[] | undefined> {
  const capability = await ensureCapability(exec, commonDir);
  if (capability.kind !== "ready") return undefined;
  const cached = github.get().index;
  if (
    opts.force !== true &&
    cached !== undefined &&
    Date.now() - cached.fetchedAt < INDEX_TTL_MS
  ) {
    return cached.prs;
  }
  try {
    const prs = await listOpenPullRequests(exec, capability.repo);
    github.set({
      ...github.get(),
      index: { prs, fetchedAt: Date.now() },
      lastFailure: undefined,
    });
    return prs;
  } catch (error) {
    recordFailure(reasonOf(error));
    return undefined;
  }
}

/**
 * The open pull request whose head is `branch`. A branch carrying several —
 * which GitHub permits across bases — resolves to the most recently updated
 * one, so the answer is stable rather than list-order.
 */
export function pullRequestFor(
  prs: readonly PullRequest[],
  branch: string,
): PullRequest | undefined {
  let best: PullRequest | undefined;
  for (const pr of prs) {
    if (pr.branch !== branch) continue;
    if (best === undefined || pr.updatedAt > best.updatedAt) best = pr;
  }
  return best;
}

/**
 * What `/pr` acts on: the active worktree's branch, joined to the index by
 * name. `opts.ref` names another worktree and `opts.number` an explicit
 * pull request, but neither is ever required — the whole point of implicit
 * resolution is that exactly one answer exists, so an unresolvable session
 * reports why rather than falling back to a cursor or a guess.
 *
 * `ahead` is measured in the resolved worktree, so it is meaningful only
 * when the pull request's head is the branch checked out there; an
 * explicitly numbered pull request on some other branch reports `0`, since
 * no local commit of yours can be missing from it.
 */
export async function resolvePullRequest(
  exec: Exec,
  opts: { ref?: string; number?: number } = {},
): Promise<PrResolution> {
  const snapshot = worktrees.get();
  if (snapshot === undefined) {
    return {
      kind: "unknown",
      reason: "the session is not in a bare-repo worktree layout",
    };
  }
  const target =
    opts.ref === undefined
      ? snapshot.entries.find((entry) => entry.path === snapshot.active)
      : resolveWorktree(snapshot, opts.ref);
  if (target === undefined) {
    return {
      kind: "unknown",
      reason:
        opts.ref === undefined
          ? "the session is at the bare root, not in a worktree"
          : `unknown worktree "${opts.ref}"`,
    };
  }
  if (target.branch === undefined) {
    return {
      kind: "unknown",
      reason: `${target.name} is on a detached HEAD, so no branch names a pull request`,
    };
  }
  const branch = target.branch;

  const prs = await refreshIndex(exec, snapshot.commonDir);
  if (prs === undefined)
    return { kind: "unknown", reason: unavailableReason() };

  let pr =
    opts.number === undefined
      ? pullRequestFor(prs, branch)
      : prs.find((candidate) => candidate.number === opts.number);

  // A full index is not a complete one. Concluding `none` from a capped page
  // is the one wrong answer that costs something: it is what offers to open
  // a pull request the branch already has.
  if (
    pr === undefined &&
    opts.number === undefined &&
    prs.length >= INDEX_LIMIT
  ) {
    const capability = github.get().capability;
    if (capability?.kind === "ready") {
      try {
        pr = await findPullRequestForBranch(exec, capability.repo, branch);
      } catch (error) {
        recordFailure(reasonOf(error));
        return { kind: "unknown", reason: unavailableReason() };
      }
    }
  }

  if (pr === undefined) {
    return opts.number === undefined
      ? { kind: "none", branch }
      : { kind: "unknown", reason: `no open pull request #${opts.number}` };
  }

  // An explicitly numbered pull request on some other branch cannot have its
  // push state measured from this checkout at all, so it reports as unknown
  // rather than as nothing-to-push. `offBranch` is what lets a write refuse
  // with that reason instead of silently skipping the gate.
  const offBranch = pr.branch !== branch;
  // The common case is a checkout sitting on the very commit the pull
  // request points at, and that costs no process at all.
  const ahead = offBranch
    ? -1
    : target.head === pr.headOid
      ? 0
      : await countAhead(exec, target.path, pr.headOid);
  return {
    kind: "pr",
    pr,
    branch,
    localHead: target.head,
    ahead,
    offBranch,
  };
}

/** Why there is no index: an unavailable `gh`, or the last fetch's failure. */
function unavailableReason(): string {
  const state = github.get();
  if (state.capability?.kind === "unavailable") return state.capability.reason;
  return state.lastFailure ?? "GitHub is unavailable";
}

/** Monotonic ticket, so a late detail response cannot outrank a newer one. */
let detailSequence = 0;
const detailGenerations = new Map<number, number>();

/** Replaces the pending set, so a subscriber sees the change. */
function setPending(number: number, active: boolean): void {
  const state = github.get();
  const pending = new Set(state.pending);
  if (active) {
    pending.add(number);
  } else {
    pending.delete(number);
  }
  github.set({ ...state, pending });
}

/**
 * One pull request's threads, reviews, conversation, and checks, cached by
 * number. A cached entry whose head differs from the index's is stale by
 * construction — new commits move every line a thread hangs off — so it is
 * refetched. Undefined when GitHub is unavailable.
 *
 * `opts.signal` aborts the fetch: the panel warms the highlighted row and
 * cancels the previous warm, so holding a movement key costs one call.
 */
export async function ensureDetail(
  exec: Exec,
  number: number,
  opts: { signal?: AbortSignal; force?: boolean } = {},
): Promise<PullRequestDetail | undefined> {
  const state = github.get();
  const capability = state.capability;
  if (capability?.kind !== "ready") return undefined;
  const indexed = state.index?.prs.find(
    (candidate) => candidate.number === number,
  );
  const cached = state.detail.get(number);
  if (
    opts.force !== true &&
    cached !== undefined &&
    (indexed === undefined || indexed.headOid === cached.headOid)
  ) {
    return cached;
  }

  // Two fetches for the same pull request can be in flight at once — a
  // panel warming a row while a command refreshes it. Only the newest may
  // write the cache or clear the spinner; an older answer that lands second
  // would otherwise reinstate the very state its successor replaced.
  const generation = ++detailSequence;
  detailGenerations.set(number, generation);
  const current = () => detailGenerations.get(number) === generation;

  setPending(number, true);
  try {
    const [fetched, checks] = await Promise.all([
      fetchDetail(exec, capability.repo, number, opts.signal),
      // A checks failure is not a detail failure: the threads are the point,
      // and `gh pr checks` fails on a pull request that has no checks at all.
      listChecks(exec, capability.repo, number, opts.signal).catch(() => []),
    ]);
    if (fetched === undefined) {
      if (current()) recordFailure(`pull request #${number} did not resolve`);
      return undefined;
    }
    const detail = { ...fetched, checks };
    if (current()) {
      const now = github.get();
      github.set({
        ...now,
        detail: new Map(now.detail).set(number, detail),
        lastFailure: undefined,
      });
    }
    return detail;
  } catch (error) {
    if (current()) recordFailure(reasonOf(error));
    return undefined;
  } finally {
    if (current()) setPending(number, false);
  }
}

/** Review threads for one file, in line order. */
export interface ThreadGroup {
  path: string;
  threads: ReviewThread[];
}

/**
 * The threads worth answering: unresolved, not outdated, and — unless the
 * options say otherwise — not opened by a bot, grouped by file and ordered
 * by path then line. This is the shape an addressing agent consumes as much
 * as the shape the panel draws, so it stays a pure function over a fetched
 * detail, and its *default* stays the agent-facing view: the work still
 * outstanding, with nobody's automated nitpick in it.
 *
 * `includeResolved` keeps resolved and outdated threads, and `includeBots`
 * keeps bot-opened ones. A reader asking to see everything needs both:
 * hiding resolved threads behind a switch that only unhid bots is what
 * makes a "show me all of it" key look broken.
 */
export function unresolvedThreads(
  detail: PullRequestDetail,
  opts: { includeBots?: boolean; includeResolved?: boolean } = {},
): ThreadGroup[] {
  const groups = new Map<string, ReviewThread[]>();
  for (const thread of detail.threads) {
    if (
      opts.includeResolved !== true &&
      (thread.isResolved || thread.isOutdated)
    ) {
      continue;
    }
    if (opts.includeBots !== true && thread.comments[0]?.isBot === true) {
      continue;
    }
    const existing = groups.get(thread.path);
    if (existing === undefined) {
      groups.set(thread.path, [thread]);
    } else {
      existing.push(thread);
    }
  }
  return [...groups.entries()]
    .map(([path, threads]) => ({
      path,
      threads: [...threads].sort(
        (a, b) =>
          (a.line ?? Number.MAX_SAFE_INTEGER) -
          (b.line ?? Number.MAX_SAFE_INTEGER),
      ),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * How many threads a default `unresolvedThreads` view leaves out, so a
 * surface can say what it is not showing rather than implying there is
 * nothing more.
 */
export function hiddenThreadCount(detail: PullRequestDetail): number {
  return detail.threads.filter(
    (thread) =>
      thread.isResolved ||
      thread.isOutdated ||
      thread.comments[0]?.isBot === true,
  ).length;
}

/**
 * The one-character verdict both `/pr` and the git panel draw for a rollup.
 * `none` is a space rather than a mark: a pull request with no checks
 * configured should read as quiet, not as a third state to decode.
 */
export function checkGlyph(checks: CheckRollup): string {
  switch (checks) {
    case "passing":
      return "\u2713";
    case "failing":
      return "\u2717";
    case "pending":
      return "\u25cf";
    case "none":
      return " ";
  }
}

/**
 * Extra material `/pr create` hands the drafting agent alongside the range:
 * a labelled markdown document, such as a workflow's report on the branch.
 */
export interface PullRequestContext {
  /** Where the document came from, in one short phrase. */
  label: string;
  /** The document itself, as markdown. */
  markdown: string;
}

/**
 * Answers `/pr create` with context for the branch about to be published,
 * or `undefined` when the provider has nothing for it. It is called with
 * the command's context, whose session history is where a workflow keeps
 * its selection, so a provider can find what the session currently points
 * at without this module knowing what that is.
 */
export type PullRequestContextProvider = (
  ctx: ExtensionContext,
  branch: string,
) => Promise<PullRequestContext | undefined>;

const providers = new Set<PullRequestContextProvider>();

/**
 * Registers a provider for `/pr create`; returns its unregistration. This
 * is how a workflow that knows more about a branch than git does — Orca and
 * its run report — reaches the drafter without `core/github` importing the
 * workflow: the dependency points from `workflows/` into `core/`, never
 * back. Providers live at module scope, so a session replacement, which
 * re-imports every module, starts from none and the workflow re-registers
 * when it is wired again.
 */
export function registerPullRequestContext(
  provider: PullRequestContextProvider,
): () => void {
  providers.add(provider);
  return () => {
    providers.delete(provider);
  };
}

/**
 * Every provider's answer for `branch`, in registration order, skipping
 * the ones with nothing to say. A provider that throws is reported through
 * `onError` and skipped too: context is an aid to the draft, and a broken
 * source of it must not stop a pull request from opening.
 */
export async function pullRequestContext(
  ctx: ExtensionContext,
  branch: string,
  onError: (error: unknown) => void = () => {},
): Promise<PullRequestContext[]> {
  const found: PullRequestContext[] = [];
  for (const provider of providers) {
    try {
      const context = await provider(ctx, branch);
      if (context !== undefined) found.push(context);
    } catch (error) {
      onError(error);
    }
  }
  return found;
}
