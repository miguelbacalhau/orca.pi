import type { Exec } from "../../core/execution/api.ts";
import {
  type Capability,
  fetchDetail,
  listChecks,
  listOpenPullRequests,
  type PrResolution,
  type PullRequest,
  type PullRequestDetail,
  probe,
  pullRequestsOn,
  pullRequestTarget,
  type RepoRef,
  resolvePullRequest,
} from "../../core/github/api.ts";
import { defineStore, readonly } from "../../core/state/api.ts";
import type { WorktreeSnapshot } from "../../core/worktree/api.ts";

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
export interface GithubState {
  /** Undefined until something probed; a `Capability` is a memoized answer. */
  capability: Capability | undefined;
  index: { prs: PullRequest[]; fetchedAt: number } | undefined;
  detail: ReadonlyMap<number, PullRequestDetail>;
  /**
   * Why the last fetch failed, when one did. Deliberately *not* a
   * `Capability`: an expired token, a dropped connection, or a timeout is a
   * bad minute, not a machine without `gh`, and demoting the capability
   * would switch the feature off for the rest of the session. This is
   * cleared by the next success, so every call retries on its own.
   */
  lastFailure: string | undefined;
}

/** The state as a fresh session has it. */
export function initialGithubState(): GithubState {
  return {
    capability: undefined,
    index: undefined,
    detail: new Map(),
    lastFailure: undefined,
  };
}

/**
 * The writable store behind `github`. Only this module writes it; its own
 * tests reset it directly.
 */
export const store = defineStore<GithubState>(initialGithubState());

/**
 * The session's cache of GitHub answers, read-only. Nothing fills it in
 * `session_start`: the probe and the first fetch are lazy, because every
 * session replacement re-imports this module and a `gh` round trip per
 * switch is the wrong trade for a surface that may never be opened.
 */
export const github = readonly(store);

/** Replaces `lastFailure`, leaving every other field alone. */
function recordFailure(reason: string | undefined): void {
  const state = store.get();
  if (state.lastFailure === reason) return;
  store.set({ ...state, lastFailure: reason });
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
  const cached = store.get().capability;
  if (cached !== undefined) return cached;
  const capability = await probe(exec, commonDir);
  store.set({ ...store.get(), capability });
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
  const cached = store.get().index;
  if (
    opts.force !== true &&
    cached !== undefined &&
    Date.now() - cached.fetchedAt < INDEX_TTL_MS
  ) {
    return cached.prs;
  }
  try {
    const prs = await listOpenPullRequests(exec, capability.repo);
    store.set({
      ...store.get(),
      index: { prs, fetchedAt: Date.now() },
      lastFailure: undefined,
    });
    return prs;
  } catch (error) {
    recordFailure(reasonOf(error));
    return undefined;
  }
}

/** Why there is no index: an unavailable `gh`, or the last fetch's failure. */
function unavailableReason(): string {
  const state = store.get();
  if (state.capability?.kind === "unavailable") return state.capability.reason;
  return state.lastFailure ?? "GitHub is unavailable";
}

/**
 * The pull request `snapshot`'s active worktree (or `opts.ref`) is on,
 * resolved against the cached index (`resolvePullRequest`), fetched first
 * when stale. Never a throw: an unresolvable session, an unavailable `gh`,
 * and a failed fetch all come back as `unknown` with the reason, and a
 * failure is recorded like any other.
 */
export async function currentPullRequest(
  exec: Exec,
  snapshot: WorktreeSnapshot | undefined,
  opts: { ref?: string; number?: number } = {},
): Promise<PrResolution> {
  const target = pullRequestTarget(snapshot, opts.ref);
  if (target.kind === "unknown") return target;
  const prs = await refreshIndex(exec, target.commonDir);
  const capability = store.get().capability;
  if (prs === undefined || capability?.kind !== "ready")
    return { kind: "unknown", reason: unavailableReason() };
  try {
    return await resolvePullRequest(
      exec,
      snapshot,
      { prs, repo: capability.repo },
      opts,
    );
  } catch (error) {
    recordFailure(reasonOf(error));
    return { kind: "unknown", reason: unavailableReason() };
  }
}

/** What `freshPullRequest` found: the repository as it is now, and the pull request. */
export type Fresh =
  | {
      kind: "fresh";
      repo: RepoRef;
      resolution: Exclude<PrResolution, { kind: "unknown" }>;
    }
  | { kind: "unknown"; reason: string };

/**
 * The repository behind `commonDir` as it is now, probed again: nothing a
 * session remembers says where origin points by now. What was cached of
 * another repository is dropped with it.
 */
export async function freshRepository(
  exec: Exec,
  commonDir: string,
): Promise<Capability> {
  const capability = await probe(exec, commonDir);
  const state = store.get();
  const was = state.capability;
  const same =
    was?.kind === "ready" &&
    capability.kind === "ready" &&
    was.repo.slug === capability.repo.slug;
  store.set(
    same ? { ...state, capability } : { ...initialGithubState(), capability },
  );
  return capability;
}

/**
 * The one look before anything is drafted, published or marked ready: the
 * repository probed again (`freshRepository`), a list GitHub gave just now,
 * and the pull request of the worktree's branch, asked for by that name, or
 * the one `number` names. Whatever does not answer is `unknown`, and so is
 * a branch with several open pull requests when none was named: which one
 * is meant is not ours to choose.
 */
export async function freshPullRequest(
  exec: Exec,
  snapshot: WorktreeSnapshot | undefined,
  opts: { number?: number } = {},
): Promise<Fresh> {
  const target = pullRequestTarget(snapshot);
  if (target.kind === "unknown") return target;
  const capability = await freshRepository(exec, target.commonDir);
  if (capability.kind !== "ready")
    return { kind: "unknown", reason: capability.reason };
  const { repo } = capability;
  try {
    const prs = await listOpenPullRequests(exec, repo);
    store.set({
      ...store.get(),
      index: { prs, fetchedAt: Date.now() },
      lastFailure: undefined,
    });
    // Asked for the branch by name, whatever the list holds: that is one
    // page, on which one of two pull requests of a branch may be missing.
    // Both answers together: either may lack one that the other has.
    const mine = await pullRequestsOn(exec, repo, target.branch);
    const all = [
      ...mine,
      ...prs.filter((pr) => !mine.some((own) => own.number === pr.number)),
    ];
    const several = all.filter((pr) => pr.branch === target.branch);
    if (opts.number === undefined && several.length > 1)
      return {
        kind: "unknown",
        reason: `${target.branch} has ${several.length} open pull requests (${several.map((pr) => `#${pr.number} into ${pr.base}`).join(", ")}). Name the one that is meant, as in /git pr ${several[0]?.number} ready`,
      };
    const resolution = await resolvePullRequest(
      exec,
      snapshot,
      { prs: all, repo },
      opts,
    );
    return resolution.kind === "unknown"
      ? resolution
      : { kind: "fresh", repo, resolution };
  } catch (error) {
    recordFailure(reasonOf(error));
    return {
      kind: "unknown",
      reason: reasonOf(error),
    };
  }
}

/** Monotonic ticket, so a late detail response cannot outrank a newer one. */
let detailSequence = 0;
const detailGenerations = new Map<number, number>();

/**
 * One pull request's threads, reviews, conversation, and checks, cached by
 * number. A cached entry whose head differs from the index's is stale by
 * construction — new commits move every line a thread hangs off — so it is
 * refetched. Probes the capability first when nothing has; undefined when
 * GitHub is unavailable.
 *
 * `opts.signal` aborts the fetch: the panel warms the highlighted row and
 * cancels the previous warm, so holding a movement key costs one call.
 */
export async function ensureDetail(
  exec: Exec,
  commonDir: string,
  number: number,
  opts: { signal?: AbortSignal; force?: boolean } = {},
): Promise<PullRequestDetail | undefined> {
  // A known capability is read without a turn of the event loop, so two
  // calls made back to back issue their fetches in call order.
  const capability =
    store.get().capability ?? (await ensureCapability(exec, commonDir));
  if (capability.kind !== "ready") return undefined;
  const state = store.get();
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
  // write the cache; an older answer that lands second would otherwise
  // reinstate the very state its successor replaced.
  const generation = ++detailSequence;
  detailGenerations.set(number, generation);
  const current = () => detailGenerations.get(number) === generation;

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
      const now = store.get();
      store.set({
        ...now,
        detail: new Map(now.detail).set(number, detail),
        lastFailure: undefined,
      });
    }
    return detail;
  } catch (error) {
    if (current()) recordFailure(reasonOf(error));
    return undefined;
  }
}
