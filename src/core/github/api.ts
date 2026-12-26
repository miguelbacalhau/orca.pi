/**
 * GitHub through `gh`, as a library: probing the capability, the open pull
 * requests of the layout's `origin`, one pull request's review detail, the
 * writes `/git pr` makes, and the pure joins between pull requests and a
 * worktree snapshot. Every function takes what it reads as an argument —
 * an `Exec`, a snapshot, an index — and nothing here caches, registers with
 * pi, or reads a session. The session's cache of these answers, `/git pr`, and
 * the provider registry `/git pr create` drafts from live in `session/github`.
 */
import type { Exec } from "../execution/api.ts";
import {
  resolveWorktree,
  type WorktreeEntry,
  type WorktreeSnapshot,
} from "../worktree/api.ts";
import { countAhead, INDEX_LIMIT, pullRequestsOn } from "./gh.ts";
import type {
  PrResolution,
  PullRequest,
  PullRequestDetail,
  RepoRef,
  ReviewThread,
} from "./types.ts";

export {
  countAhead,
  createPullRequest,
  defaultBranch,
  fetchDetail,
  INDEX_LIMIT,
  listChecks,
  listOpenPullRequests,
  markReady,
  openInBrowser,
  probe,
  pullRequestHead,
  pullRequestsOn,
  pushBranch,
  pushDestinations,
  remoteHead,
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

/** An index of open pull requests and the repository it was fetched from. */
export interface PullRequestIndex {
  prs: readonly PullRequest[];
  repo: RepoRef;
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

/** The worktree a pull request is resolved from, or why there is none. */
export type PullRequestTarget =
  | { kind: "target"; commonDir: string; entry: WorktreeEntry; branch: string }
  | { kind: "unknown"; reason: string };

/**
 * The checkout `/git pr` acts on: the active worktree, or the one `ref` names,
 * and the branch it is on. Each way a session can fail to have one — no
 * layout, the bare root, an unknown ref, a detached HEAD — says why.
 */
export function pullRequestTarget(
  snapshot: WorktreeSnapshot | undefined,
  ref?: string,
): PullRequestTarget {
  if (snapshot === undefined) {
    return {
      kind: "unknown",
      reason: "the session is not in a bare-repo worktree layout",
    };
  }
  const entry =
    ref === undefined
      ? [...snapshot.entries, ...snapshot.scratch].find(
          (candidate) => candidate.path === snapshot.active,
        )
      : resolveWorktree(snapshot, ref);
  if (entry === undefined) {
    return {
      kind: "unknown",
      reason:
        ref === undefined
          ? "the session is at the bare root, not in a worktree"
          : `unknown worktree "${ref}"`,
    };
  }
  if (entry.branch === undefined) {
    return {
      kind: "unknown",
      reason: `${entry.name} is on a detached HEAD, so no branch names a pull request`,
    };
  }
  return {
    kind: "target",
    commonDir: snapshot.commonDir,
    entry,
    branch: entry.branch,
  };
}

/**
 * What `/git pr` acts on: the target worktree's branch (`pullRequestTarget`),
 * joined to `index` by name. `opts.ref` names another worktree and
 * `opts.number` an explicit pull request, but neither is ever required —
 * the whole point of implicit resolution is that exactly one answer exists,
 * so an unresolvable session reports why rather than falling back to a
 * cursor or a guess.
 *
 * `ahead` is measured in the resolved worktree, so it is meaningful only
 * when the pull request's head is the branch checked out there; an
 * explicitly numbered pull request on some other branch reports `-1` with
 * `offBranch`, since its push state cannot be measured from this checkout.
 *
 * Throws when the targeted ask a capped index needs fails: the caller knows
 * whether that is a failure to record.
 */
export async function resolvePullRequest(
  exec: Exec,
  snapshot: WorktreeSnapshot | undefined,
  index: PullRequestIndex,
  opts: { ref?: string; number?: number } = {},
): Promise<PrResolution> {
  const target = pullRequestTarget(snapshot, opts.ref);
  if (target.kind === "unknown") return target;
  const { entry, branch } = target;
  const { prs } = index;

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
    pr = pullRequestFor(await pullRequestsOn(exec, index.repo, branch), branch);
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
    : entry.head === pr.headOid
      ? 0
      : await countAhead(exec, entry.path, pr.headOid);
  return {
    kind: "pr",
    pr,
    branch,
    localHead: entry.head,
    ahead,
    offBranch,
  };
}

/**
 * Every checkout of `snapshot` joined to its pull request by branch name,
 * as the commits each checkout has that its pull request's head does not:
 * by pull request number, `0` when they agree and `-1` when the head is not
 * a local object. Checkouts with no pull request are left out.
 */
export async function aheadOfPullRequests(
  exec: Exec,
  snapshot: WorktreeSnapshot,
  prs: readonly PullRequest[],
): Promise<Map<number, number>> {
  const ahead = new Map<number, number>();
  await Promise.all(
    snapshot.entries.map(async (entry) => {
      if (entry.branch === undefined) return;
      const pr = pullRequestFor(prs, entry.branch);
      if (pr === undefined) return;
      // The common case needs no process at all: the checkout is on the very
      // commit the pull request points at.
      ahead.set(
        pr.number,
        entry.head === pr.headOid
          ? 0
          : await countAhead(exec, entry.path, pr.headOid),
      );
    }),
  );
  return ahead;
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
