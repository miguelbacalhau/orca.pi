import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureCapability,
  ensureDetail,
  github,
  hiddenThreadCount,
  pullRequestContext,
  pullRequestFor,
  refreshIndex,
  registerPullRequestContext,
  resolvePullRequest,
  unresolvedThreads,
} from "../../../src/core/github/api.ts";
import type { PullRequest } from "../../../src/core/github/types.ts";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import { worktrees } from "../../../src/core/worktree/api.ts";
import {
  detailPayload,
  prRow,
  readyRepo,
  resetGithubStore,
  stubExec,
} from "./fixture.ts";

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
  entries: [entry("/r/main", "main"), entry("/r/feature-x", "feature/x")],
};

/** A ready `gh` answering `pr list` with `rows` and everything else sensibly. */
function ghWith(rows: unknown[], over: Record<string, unknown> = {}) {
  return readyRepo((command, args) => {
    if (command === "gh" && args[0] === "pr" && args[1] === "list") {
      return { stdout: JSON.stringify(rows) };
    }
    if (command === "gh" && args[0] === "api") {
      return { stdout: detailPayload(over) };
    }
    if (command === "gh" && args[0] === "pr" && args[1] === "checks") {
      return { code: 1, stdout: "no checks reported" };
    }
    if (command === "git" && args[0] === "rev-list") return { stdout: "0" };
    return undefined;
  });
}

beforeEach(() => {
  resetGithubStore();
  worktrees.set(snapshot);
});

afterEach(() => {
  worktrees.set(undefined);
  vi.useRealTimers();
});

describe("ensureCapability", () => {
  it("probes once and remembers the answer, unavailable included", async () => {
    const exec = stubExec((command, args) =>
      command === "gh" && args[0] === "--version" ? { code: 127 } : {},
    );
    expect((await ensureCapability(exec, "/r/.bare")).kind).toBe("unavailable");
    expect((await ensureCapability(exec, "/r/.bare")).kind).toBe("unavailable");
    expect(exec.calls).toHaveLength(1);
  });
});

describe("refreshIndex", () => {
  it("honours the TTL and lets force through it", async () => {
    vi.useFakeTimers();
    const exec = ghWith([prRow()]);
    const listings = () =>
      exec.calls.filter((call) => call.args[1] === "list").length;

    await refreshIndex(exec, "/r/.bare");
    await refreshIndex(exec, "/r/.bare");
    expect(listings()).toBe(1);

    await refreshIndex(exec, "/r/.bare", { force: true });
    expect(listings()).toBe(2);

    vi.setSystemTime(Date.now() + 61000);
    await refreshIndex(exec, "/r/.bare");
    expect(listings()).toBe(3);
  });

  it("answers undefined rather than throwing when gh is unavailable", async () => {
    const exec = stubExec((command, args) =>
      command === "gh" && args[0] === "--version" ? { code: 127 } : {},
    );
    await expect(refreshIndex(exec, "/r/.bare")).resolves.toBeUndefined();
  });

  it("never lets a fork pull request into the index", async () => {
    const exec = ghWith([prRow({ isCrossRepository: true })]);
    expect(await refreshIndex(exec, "/r/.bare")).toEqual([]);
  });

  it("swallows a fetch failure, records why, and keeps the capability", async () => {
    const exec = readyRepo((command, args) =>
      command === "gh" && args[1] === "list"
        ? { code: 1, stderr: "gh: authentication token expired" }
        : undefined,
    );
    expect(await refreshIndex(exec, "/r/.bare")).toBeUndefined();
    expect(github.get().lastFailure).toMatch(/token expired/);
    // A bad minute is not a machine without gh: the feature must not switch
    // itself off for the rest of the session.
    expect(github.get().capability?.kind).toBe("ready");

    // And the very next call simply tries again.
    const healthy = ghWith([prRow()]);
    healthy.calls.length = 0;
    expect(await refreshIndex(healthy, "/r/.bare")).toHaveLength(1);
    expect(github.get().lastFailure).toBeUndefined();
  });

  it("treats a wrong-shaped payload as a failure, not an empty index", async () => {
    const exec = readyRepo((command, args) =>
      command === "gh" && args[1] === "list" ? { stdout: "{}" } : undefined,
    );
    expect(await refreshIndex(exec, "/r/.bare")).toBeUndefined();
    // Nothing was cached, so no later call can read it as "no pull requests".
    expect(github.get().index).toBeUndefined();
    expect(github.get().lastFailure).toMatch(/not a list of pull requests/);
  });
});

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
  it("finds the active worktree's pull request and counts nothing ahead", async () => {
    const exec = ghWith([prRow()]);
    expect(await resolvePullRequest(exec)).toEqual({
      kind: "pr",
      pr: expect.objectContaining({ number: 128 }),
      branch: "feature/x",
      localHead: "aaa111",
      ahead: 0,
      offBranch: false,
    });
    // The checkout is already on the pull request head, so no rev-list ran.
    expect(exec.calls.some((call) => call.args[0] === "rev-list")).toBe(false);
  });

  it("counts the commits the pull request has not seen", async () => {
    worktrees.set({
      ...snapshot,
      entries: [
        entry("/r/main", "main"),
        entry("/r/feature-x", "feature/x", "bbb222"),
      ],
    });
    const exec = readyRepo((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      if (command === "git" && args[0] === "rev-list") return { stdout: "2\n" };
      return undefined;
    });
    const resolution = await resolvePullRequest(exec);
    expect(resolution).toMatchObject({ kind: "pr", ahead: 2 });
    expect(exec.calls.at(-1)?.args).toEqual([
      "rev-list",
      "--count",
      "aaa111..HEAD",
    ]);
  });

  it("reports -1 when the pull request head is not a local object", async () => {
    worktrees.set({
      ...snapshot,
      entries: [entry("/r/feature-x", "feature/x", "bbb222")],
    });
    const exec = readyRepo((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      if (command === "git" && args[0] === "rev-list") {
        return { code: 128, stderr: "bad revision" };
      }
      return undefined;
    });
    expect(await resolvePullRequest(exec)).toMatchObject({ ahead: -1 });
  });

  it("has no pull request for a branch nobody opened one for", async () => {
    const exec = ghWith([prRow({ headRefName: "other" })]);
    expect(await resolvePullRequest(exec)).toEqual({
      kind: "none",
      branch: "feature/x",
    });
  });

  it("says why rather than falling back, for each unresolvable session", async () => {
    const exec = ghWith([prRow()]);

    worktrees.set(undefined);
    expect(await resolvePullRequest(exec)).toEqual({
      kind: "unknown",
      reason: "the session is not in a bare-repo worktree layout",
    });

    worktrees.set({ ...snapshot, active: undefined });
    expect(await resolvePullRequest(exec)).toMatchObject({
      kind: "unknown",
      reason: "the session is at the bare root, not in a worktree",
    });

    worktrees.set({
      ...snapshot,
      entries: [entry("/r/feature-x", undefined)],
    });
    expect(await resolvePullRequest(exec)).toMatchObject({
      kind: "unknown",
      reason: expect.stringContaining("detached HEAD"),
    });

    worktrees.set(snapshot);
    const noGh = stubExec((command, args) =>
      command === "gh" && args[0] === "--version" ? { code: 127 } : {},
    );
    expect(await resolvePullRequest(noGh)).toEqual({
      kind: "unknown",
      reason: "the gh CLI is not installed",
    });
  });

  it("reports a fetch failure as the reason, not as no pull request", async () => {
    const exec = readyRepo((command, args) =>
      command === "gh" && args[1] === "list"
        ? { code: 1, stderr: "could not connect to github.com" }
        : undefined,
    );
    expect(await resolvePullRequest(exec)).toEqual({
      kind: "unknown",
      reason: expect.stringContaining("could not connect"),
    });
  });

  it("asks by branch before concluding none from a capped index", async () => {
    // A hundred pull requests, none of them this branch's: the index is full,
    // so `none` would be a guess. Concluding it is what offers a duplicate.
    const others = Array.from({ length: 100 }, (_, i) =>
      prRow({ number: 200 + i, headRefName: `other/${i}` }),
    );
    const exec = readyRepo((command, args) => {
      if (command !== "gh" || args[1] !== "list") return undefined;
      return args.includes("--head")
        ? { stdout: JSON.stringify([prRow()]) }
        : { stdout: JSON.stringify(others) };
    });
    expect(await resolvePullRequest(exec)).toMatchObject({
      kind: "pr",
      pr: expect.objectContaining({ number: 128 }),
    });
    expect(exec.calls.some((call) => call.args.includes("--head"))).toBe(true);
  });

  it("still answers none when the targeted ask finds nothing either", async () => {
    const others = Array.from({ length: 100 }, (_, i) =>
      prRow({ number: 200 + i, headRefName: `other/${i}` }),
    );
    const exec = readyRepo((command, args) => {
      if (command !== "gh" || args[1] !== "list") return undefined;
      return args.includes("--head")
        ? { stdout: "[]" }
        : { stdout: JSON.stringify(others) };
    });
    expect(await resolvePullRequest(exec)).toEqual({
      kind: "none",
      branch: "feature/x",
    });
  });

  it("does not pay for the targeted ask when the index is not full", async () => {
    const exec = ghWith([prRow({ headRefName: "other" })]);
    expect(await resolvePullRequest(exec)).toMatchObject({ kind: "none" });
    expect(exec.calls.some((call) => call.args.includes("--head"))).toBe(false);
  });

  it("cannot check the push state of a pull request on another branch", async () => {
    const exec = ghWith([
      prRow(),
      prRow({ number: 200, headRefName: "other", headRefOid: "zzz999" }),
    ]);
    // #200's branch is not the one checked out here, so its push state is
    // unknown rather than clean — the write gate must trip, not pass.
    expect(await resolvePullRequest(exec, { number: 200 })).toMatchObject({
      kind: "pr",
      branch: "feature/x",
      offBranch: true,
      ahead: -1,
    });
    expect(await resolvePullRequest(exec, { number: 128 })).toMatchObject({
      offBranch: false,
      ahead: 0,
    });
  });

  it("takes an explicit number, and refuses one that is not open", async () => {
    const exec = ghWith([prRow()]);
    expect(await resolvePullRequest(exec, { number: 128 })).toMatchObject({
      kind: "pr",
    });
    expect(await resolvePullRequest(exec, { number: 999 })).toEqual({
      kind: "unknown",
      reason: "no open pull request #999",
    });
  });
});

describe("ensureDetail", () => {
  it("caches by number and refetches when the index head moved", async () => {
    const exec = ghWith([prRow()]);
    await refreshIndex(exec, "/r/.bare");
    const fetches = () =>
      exec.calls.filter((call) => call.args[0] === "api").length;

    await ensureDetail(exec, 128);
    await ensureDetail(exec, 128);
    expect(fetches()).toBe(1);

    await ensureDetail(exec, 128, { force: true });
    expect(fetches()).toBe(2);

    // A new head on the index makes the cached threads stale by construction.
    const moved = ghWith([prRow({ headRefOid: "ccc333" })]);
    await refreshIndex(moved, "/r/.bare", { force: true });
    await ensureDetail(exec, 128);
    expect(fetches()).toBe(3);
  });

  it("caches nothing when the pull request does not resolve", async () => {
    const exec = readyRepo((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      if (command === "gh" && args[0] === "api") {
        return {
          stdout: JSON.stringify({
            data: { repository: { pullRequest: null } },
          }),
        };
      }
      return { code: 1, stdout: "none" };
    });
    await refreshIndex(exec, "/r/.bare");
    expect(await ensureDetail(exec, 128)).toBeUndefined();
    expect(github.get().detail.has(128)).toBe(false);
    expect(github.get().pending.has(128)).toBe(false);
    expect(github.get().lastFailure).toMatch(/#128 did not resolve/);
  });

  it("swallows a fetch failure and leaves nothing pending", async () => {
    const exec = readyRepo((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      if (command === "gh" && args[0] === "api") {
        return { code: 1, stderr: "connection reset" };
      }
      return { code: 1, stdout: "none" };
    });
    await refreshIndex(exec, "/r/.bare");
    expect(await ensureDetail(exec, 128)).toBeUndefined();
    expect(github.get().pending.has(128)).toBe(false);
    expect(github.get().lastFailure).toMatch(/connection reset/);
  });

  it("lets only the newest of two concurrent fetches write the cache", async () => {
    let release: Array<() => void> = [];
    const bodies = [
      detailPayload({ headRefOid: "old111" }),
      detailPayload({ headRefOid: "new222" }),
    ];
    let call = 0;
    const exec = readyRepo((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      return { code: 1, stdout: "none" };
    });
    // Hand-rolled so the two graphql calls resolve out of order: the first
    // one issued settles last.
    const slow = {
      calls: exec.calls,
      exec: (command: string, args: string[], options?: unknown) => {
        if (command === "gh" && args[0] === "api") {
          const body = bodies[call++] ?? "";
          return new Promise<{
            stdout: string;
            stderr: string;
            code: number;
            killed: boolean;
          }>((resolve) => {
            release.push(() =>
              resolve({ stdout: body, stderr: "", code: 0, killed: false }),
            );
          });
        }
        return exec.exec(command, args, options as never);
      },
    };
    await refreshIndex(slow, "/r/.bare");

    const first = ensureDetail(slow, 128, { force: true });
    const second = ensureDetail(slow, 128, { force: true });
    // Settle the newer call first, then the older one.
    release[1]?.();
    await second;
    release[0]?.();
    await first;

    // The stale answer must not reinstate itself over its successor, and it
    // must not clear a spinner it no longer owns.
    expect(github.get().detail.get(128)?.headOid).toBe("new222");
    expect(github.get().pending.has(128)).toBe(false);
    release = [];
  });

  it("is undefined, and spawns nothing, when GitHub is unavailable", async () => {
    const exec = stubExec(() => ({}));
    expect(await ensureDetail(exec, 128)).toBeUndefined();
    expect(exec.calls).toEqual([]);
  });

  it("records the number as pending only while the fetch is in flight", async () => {
    const exec = ghWith([prRow()]);
    await refreshIndex(exec, "/r/.bare");
    const pending = ensureDetail(exec, 128);
    expect(github.get().pending.has(128)).toBe(true);
    await pending;
    expect(github.get().pending.has(128)).toBe(false);
  });
});

describe("unresolvedThreads", () => {
  it("drops resolved, outdated, and bot threads, and groups by path", async () => {
    const exec = ghWith([prRow()]);
    await refreshIndex(exec, "/r/.bare");
    const detail = await ensureDetail(exec, 128);
    if (detail === undefined) throw new Error("no detail");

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
    expect(hiddenThreadCount(resolved)).toBe(2);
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

describe("pull request context providers", () => {
  it("collects answers in registration order, skips silence and failures, and forgets the unregistered", async () => {
    const errors: string[] = [];
    const ctx =
      {} as import("@earendil-works/pi-coding-agent").ExtensionContext;
    const first = registerPullRequestContext(async () => ({
      label: "first",
      markdown: "one",
    }));
    const quiet = registerPullRequestContext(async () => undefined);
    const broken = registerPullRequestContext(async () => {
      throw new Error("down");
    });
    const second = registerPullRequestContext(async (_ctx, branch) => ({
      label: "second",
      markdown: branch,
    }));
    try {
      const found = await pullRequestContext(ctx, "feature/x", (error) =>
        errors.push(String(error)),
      );
      expect(found).toEqual([
        { label: "first", markdown: "one" },
        { label: "second", markdown: "feature/x" },
      ]);
      expect(errors).toEqual(["Error: down"]);
      first();
      expect(await pullRequestContext(ctx, "feature/x")).toEqual([
        { label: "second", markdown: "feature/x" },
      ]);
    } finally {
      first();
      quiet();
      broken();
      second();
    }
    expect(await pullRequestContext(ctx, "feature/x")).toEqual([]);
  });
});
