import { describe, expect, it } from "vitest";
import {
  aheadOfPullRequests,
  fetchDetail,
  listOpenPullRequests,
  type PullRequest,
  type PullRequestDetail,
  pullRequestFor,
  type RepoRef,
  resolvePullRequest,
  unresolvedThreads,
} from "../../../src/core/github/api.ts";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import { detailPayload, prRow, readyRepo, stubExec } from "./fixture.ts";

const entry = (p: string, branch: string | undefined, head = "aaa111") => ({
  path: p,
  name: p.slice(p.lastIndexOf("/") + 1),
  head,
  branch,
  locked: false,
  lockedReason: undefined,
});

const snapshot: WorktreeSnapshot = {
  root: "/r",
  commonDir: "/r/.bare",
  active: "/r/feature-x",
  default: "/r/main",
  scratch: [],
  entries: [entry("/r/main", "main"), entry("/r/feature-x", "feature/x")],
};

const repo: RepoRef = {
  host: "github.com",
  owner: "o",
  name: "r",
  slug: "o/r",
};

/** The pull request `prRow` describes, as the index carries it. */
async function indexed(
  over: Record<string, unknown> = {},
): Promise<PullRequest> {
  const exec = readyRepo((command, args) =>
    command === "gh" && args[1] === "list"
      ? { stdout: JSON.stringify([prRow(over)]) }
      : undefined,
  );
  const [pr] = await listOpenPullRequests(exec, repo);
  if (pr === undefined) throw new Error("no pull request");
  return pr;
}

/** The detail `detailPayload` describes, with no checks. */
async function fetched(): Promise<PullRequestDetail> {
  const exec = stubExec((command, args) =>
    command === "gh" && args[0] === "api"
      ? { stdout: detailPayload() }
      : undefined,
  );
  const detail = await fetchDetail(exec, repo, 128);
  if (detail === undefined) throw new Error("no detail");
  return { ...detail, checks: [] };
}

describe("pullRequestFor", () => {
  const at = (number: number, updatedAt: string): PullRequest => ({
    number,
    title: "t",
    url: "u",
    branch: "feature/x",
    base: "main",
    headOid: "a",
    isDraft: false,
    reviewDecision: undefined,
    checks: "none",
    author: "a",
    updatedAt,
  });

  it("prefers the most recently updated when a branch carries several", () => {
    const prs = [at(1, "2026-01-01T00:00:00Z"), at(2, "2026-06-01T00:00:00Z")];
    expect(pullRequestFor(prs, "feature/x")?.number).toBe(2);
    expect(pullRequestFor(prs, "main")).toBeUndefined();
  });
});

describe("resolvePullRequest", () => {
  it("joins the target worktree to the index it is given", async () => {
    const pr = await indexed();
    const exec = stubExec(() => undefined);
    expect(
      await resolvePullRequest(exec, snapshot, { prs: [pr], repo }),
    ).toEqual({
      kind: "pr",
      pr,
      branch: "feature/x",
      localHead: "aaa111",
      ahead: 0,
      offBranch: false,
    });
    expect(
      await resolvePullRequest(
        exec,
        snapshot,
        { prs: [pr], repo },
        {
          ref: "main",
        },
      ),
    ).toEqual({ kind: "none", branch: "main" });
    expect(
      await resolvePullRequest(exec, undefined, { prs: [pr], repo }),
    ).toMatchObject({ kind: "unknown" });
    // A session inside one of Orca's temporary checkouts is on no branch.
    const kept = entry("/r/orca..research-snapshot-1", undefined);
    expect(
      await resolvePullRequest(
        exec,
        { ...snapshot, active: kept.path, scratch: [kept] },
        { prs: [pr], repo },
      ),
    ).toMatchObject({
      kind: "unknown",
      reason: expect.stringContaining("is on a detached HEAD"),
    });
    // Everything it needed was an argument: nothing was run.
    expect(exec.calls).toEqual([]);
  });
});

describe("aheadOfPullRequests", () => {
  it("joins the index to the checkouts and counts ahead only where heads differ", async () => {
    const layout: WorktreeSnapshot = {
      ...snapshot,
      entries: [
        entry("/r/main", "main", "m0"),
        entry("/r/feature-x", "feature/x", "aaa111"),
        entry("/r/feature-y", "feature/y", "ccc333"),
        entry("/r/detached", undefined, "ddd444"),
      ],
    };
    const prs = [
      await indexed(),
      await indexed({
        number: 129,
        url: "https://github.com/o/r/pull/129",
        headRefName: "feature/y",
        headRefOid: "bbb222",
      }),
    ];
    const exec = stubExec((command, args) =>
      command === "git" && args[0] === "rev-list"
        ? { stdout: "2\n" }
        : undefined,
    );
    const ahead = await aheadOfPullRequests(exec, layout, prs);
    expect([...ahead.entries()]).toEqual(
      expect.arrayContaining([
        [128, 0],
        [129, 2],
      ]),
    );
    expect(ahead.size).toBe(2);
    // One rev-list, from the one checkout whose head is not the pull
    // request's, and it runs in that checkout.
    expect(exec.calls).toHaveLength(1);
    expect(exec.calls[0]?.cwd).toBe("/r/feature-y");
    expect(exec.calls[0]?.args).toContain("bbb222..HEAD");
  });
});

describe("unresolvedThreads", () => {
  it("drops resolved, outdated, and bot threads, and groups by path", async () => {
    const detail = await fetched();

    expect(unresolvedThreads(detail).map((group) => group.path)).toEqual([
      "src/auth.ts",
    ]);
    expect(
      unresolvedThreads(detail, { includeBots: true }).map(
        (group) => group.path,
      ),
    ).toEqual(["src/auth.ts", "src/bot.ts"]);

    const resolved = {
      ...detail,
      threads: detail.threads.map((thread) => ({
        ...thread,
        isResolved: true,
      })),
    };
    expect(unresolvedThreads(resolved)).toEqual([]);
    // `includeResolved` is what a "show me everything" surface needs; a
    // switch that only unhid bots would leave these permanently invisible.
    expect(
      unresolvedThreads(resolved, { includeResolved: true, includeBots: true }),
    ).toHaveLength(2);
    expect(unresolvedThreads(resolved, { includeResolved: true })).toHaveLength(
      1,
    );
  });

  it("orders a file's threads by line, with an unanchored one last", () => {
    const base = {
      id: "t",
      path: "a.ts",
      isResolved: false,
      isOutdated: false,
      diffHunk: "",
      comments: [],
    };
    const groups = unresolvedThreads({
      number: 1,
      headOid: "a",
      threads: [
        { ...base, id: "t3", line: undefined },
        { ...base, id: "t2", line: 20 },
        { ...base, id: "t1", line: 5 },
      ],
      reviews: [],
      conversation: [],
      checks: [],
      truncated: false,
      fetchedAt: 0,
    });
    expect(groups[0]?.threads.map((thread) => thread.id)).toEqual([
      "t1",
      "t2",
      "t3",
    ]);
  });
});
