import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Whatever runs `gh` and `git` for this module. `pi.exec` satisfies it
 * structurally, so production code hands over the `ExtensionAPI` itself and
 * tests hand over a stub answering with recorded payloads; the module never
 * spawns a process of its own. Declared here rather than imported from
 * `core/worktree`: the two aliases are structurally identical, and no
 * consumer of this module should drag in another one for a type alias.
 */
export type Exec = Pick<ExtensionAPI, "exec">;

/** Identity of the GitHub repository behind the layout's `origin`. */
export interface RepoRef {
  /** `github.com`, or a GitHub Enterprise host. */
  host: string;
  owner: string;
  name: string;
  /** What `--repo` takes: `owner/name`, or `host/owner/name` off github.com. */
  slug: string;
}

/** A set of checks folded to one verdict; `none` means nothing ran. */
export type CheckRollup = "passing" | "failing" | "pending" | "none";

/** One open pull request, as the index carries it. */
export interface PullRequest {
  number: number;
  title: string;
  url: string;
  /** `headRefName` — the join key between a pull request and a worktree. */
  branch: string;
  /** `baseRefName`: what it merges into, so a confirm can name the target. */
  base: string;
  headOid: string;
  isDraft: boolean;
  reviewDecision:
    | "approved"
    | "changes-requested"
    | "review-required"
    | undefined;
  checks: CheckRollup;
  author: string;
  updatedAt: string;
}

/**
 * What the active worktree's branch resolves to. Three-valued on purpose:
 * `none` is the state `/pr create` acts on, and `unknown` is a reason to
 * show rather than a state to act on — never a cue to fall back to some
 * other pull request.
 */
export type PrResolution =
  | {
      kind: "pr";
      pr: PullRequest;
      /** The worktree's branch, which is how the pull request was found. */
      branch: string;
      /** The worktree's `HEAD`, as `git worktree list` reports it. */
      localHead: string;
      /**
       * Local commits the pull request head does not have, `0` when the two
       * agree and `-1` when the push state cannot be established from this
       * checkout at all — the head is not a local object, or the pull
       * request is not on this worktree's branch. Anything but `0` gates a
       * write.
       */
      ahead: number;
      /**
       * Whether the pull request's head is a branch other than this
       * worktree's, which only an explicit `#123` can produce. The gate
       * cannot be evaluated here, so it refuses with that as its reason
       * rather than passing by default.
       */
      offBranch: boolean;
    }
  | { kind: "none"; branch: string }
  | { kind: "unknown"; reason: string };

/** One comment, in a review thread or in the pull request conversation. */
export interface ThreadComment {
  author: string;
  isBot: boolean;
  body: string;
  createdAt: string;
  url: string;
}

/** One review thread: a file, a line, and the conversation hanging off it. */
export interface ReviewThread {
  /** GraphQL node id, carried so a future `resolveReviewThread` drops in. */
  id: string;
  path: string;
  /** Undefined once the diff moved under the thread. */
  line: number | undefined;
  isResolved: boolean;
  isOutdated: boolean;
  /** The hunk the thread hangs off, taken from its first comment. */
  diffHunk: string;
  comments: ThreadComment[];
}

/** One submitted review, without its inline comments. */
export interface ReviewSummary {
  author: string;
  isBot: boolean;
  state:
    | "approved"
    | "changes-requested"
    | "commented"
    | "dismissed"
    | "pending";
  body: string;
  url: string;
}

/** One check, as the checks pane lists it. */
export interface CheckRun {
  name: string;
  state: CheckRollup;
  url: string | undefined;
}

/** Everything a pull request's own pane draws, fetched per number. */
export interface PullRequestDetail {
  number: number;
  /** The head at fetch time: a different one in the index invalidates this. */
  headOid: string;
  threads: ReviewThread[];
  reviews: ReviewSummary[];
  /** Issue comments — the pull request conversation, with no file or line. */
  conversation: ThreadComment[];
  checks: CheckRun[];
  /**
   * Whether GitHub had more threads, replies, reviews, or comments than the
   * one page each that was fetched. A view that elides must say so; a view
   * that quietly stops at a hundred threads is telling the reader the
   * review is finished when it is not.
   */
  truncated: boolean;
  fetchedAt: number;
}

/**
 * Whether this session can talk to GitHub at all. `unavailable` is an
 * ordinary answer, not a failure: no `gh`, no auth, no `origin`, or a remote
 * that is not GitHub each land here, and every surface degrades to what it
 * would show without this module.
 */
export type Capability =
  | { kind: "ready"; repo: RepoRef }
  | { kind: "unavailable"; reason: string };
