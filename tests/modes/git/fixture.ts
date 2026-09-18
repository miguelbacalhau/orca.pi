/**
 * Fixed pull requests for the git panel tests. Not a test file: vitest does
 * not collect it; tsc and Biome check it like any `.ts`.
 */

import type {
  PullRequest,
  PullRequestDetail,
  ReviewThread,
} from "../../../src/core/github/api.ts";
import type { PullRequestIndex } from "../../../src/modes/git/mode.ts";

export const pullRequest: PullRequest = {
  number: 128,
  title: "feat: add auth",
  url: "https://github.com/o/r/pull/128",
  branch: "feature/x",
  base: "main",
  headOid: "abc",
  isDraft: false,
  reviewDecision: "approved",
  checks: "passing",
  author: "alice",
  updatedAt: "2026-09-01T00:00:00Z",
};

/** `feature/x` carrying #128, `ahead` commits past its head. */
export const index = (
  ahead = 0,
  over: Partial<PullRequest> = {},
): PullRequestIndex => ({
  prs: [{ ...pullRequest, ...over }],
  ahead: new Map([[pullRequest.number, ahead]]),
});

export const thread = (over: Partial<ReviewThread> = {}): ReviewThread => ({
  id: "T_1",
  path: "src/auth.ts",
  line: 42,
  isResolved: false,
  isOutdated: false,
  diffHunk: "@@ -40,6 +40,9 @@ function auth(\n+  const token = read();",
  comments: [
    {
      author: "bob",
      isBot: false,
      body: "Handle the null case here.",
      createdAt: "2026-09-01T00:00:00Z",
      url: "https://github.com/o/r/pull/128#discussion_r1",
    },
  ],
  ...over,
});

export const detail = (
  over: Partial<PullRequestDetail> = {},
): PullRequestDetail => ({
  number: 128,
  headOid: "abc",
  threads: [thread()],
  reviews: [
    {
      author: "bob",
      isBot: false,
      state: "changes-requested" as const,
      body: "One thing.",
      url: "https://github.com/o/r/pull/128#pullrequestreview-1",
    },
  ],
  conversation: [],
  checks: [],
  truncated: false,
  fetchedAt: 0,
  ...over,
});
