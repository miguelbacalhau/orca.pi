import { describe, expect, it } from "vitest";
import {
  createPullRequest,
  fetchDetail,
  foldCheckRollup,
  listChecks,
  listOpenPullRequests,
  parseRemoteUrl,
  probe,
  pullRequestsOn,
  pushBranch,
  pushDestinations,
  remoteHead,
  resolveRepo,
} from "../../../src/core/github/gh.ts";
import type { RepoRef } from "../../../src/core/github/types.ts";
import { withoutCredentials } from "../../../src/core/notice/api.ts";
import { detailPayload, prRow, readyRepo, stubExec } from "./fixture.ts";

const repo: RepoRef = {
  host: "github.com",
  owner: "o",
  name: "r",
  slug: "o/r",
};

describe("foldCheckRollup", () => {
  it("passes successes, skips, and neutrals, and calls an empty rollup none", () => {
    expect(foldCheckRollup([])).toBe("none");
    expect(
      foldCheckRollup([
        { status: "COMPLETED", conclusion: "SUCCESS" },
        { status: "COMPLETED", conclusion: "SKIPPED" },
        { status: "COMPLETED", conclusion: "NEUTRAL" },
        { state: "SUCCESS" },
      ]),
    ).toBe("passing");
  });

  it("reads a StatusContext by its state and a CheckRun by its conclusion", () => {
    expect(foldCheckRollup([{ state: "FAILURE" }])).toBe("failing");
    expect(
      foldCheckRollup([{ status: "COMPLETED", conclusion: "FAILURE" }]),
    ).toBe("failing");
    // Every failing and pending state must be recognized in both shapes.
    for (const state of [
      "FAILURE",
      "ERROR",
      "TIMED_OUT",
      "CANCELLED",
      "ACTION_REQUIRED",
      "STARTUP_FAILURE",
      "STALE",
    ]) {
      expect(foldCheckRollup([{ state }])).toBe("failing");
      expect(
        foldCheckRollup([{ status: "COMPLETED", conclusion: state }]),
      ).toBe("failing");
    }
    for (const state of [
      "PENDING",
      "QUEUED",
      "IN_PROGRESS",
      "EXPECTED",
      "WAITING",
      "REQUESTED",
    ]) {
      expect(foldCheckRollup([{ state }])).toBe("pending");
      expect(foldCheckRollup([{ status: state }])).toBe("pending");
    }
    // In a mixed rollup a failure outranks anything running, and anything
    // running holds back the successes.
    expect(
      foldCheckRollup([
        { status: "COMPLETED", conclusion: "SUCCESS" },
        { status: "COMPLETED", conclusion: "TIMED_OUT" },
        { status: "IN_PROGRESS" },
      ]),
    ).toBe("failing");
    expect(
      foldCheckRollup([
        { status: "COMPLETED", conclusion: "SUCCESS" },
        { status: "QUEUED" },
      ]),
    ).toBe("pending");
  });

  it("never folds a missing or unknown verdict to a pass", () => {
    // A COMPLETED run that reported no conclusion has not passed.
    expect(foldCheckRollup([{ status: "COMPLETED" }])).toBe("pending");
    expect(foldCheckRollup([{ status: "COMPLETED", conclusion: "" }])).toBe(
      "pending",
    );
    // Nor has a state this code has never heard of.
    expect(foldCheckRollup([{ state: "SOMETHING_NEW" }])).toBe("pending");
    expect(foldCheckRollup([{}])).toBe("pending");
    // And one such node holds the whole rollup back.
    expect(
      foldCheckRollup([
        { status: "COMPLETED", conclusion: "SUCCESS" },
        { status: "COMPLETED" },
      ]),
    ).toBe("pending");
    // A failure still outranks it.
    expect(
      foldCheckRollup([{ status: "COMPLETED" }, { state: "FAILURE" }]),
    ).toBe("failing");
  });
});

describe("parseRemoteUrl", () => {
  it("parses every spelling git accepts, qualifying the slug off github.com", () => {
    const github = { host: "github.com", owner: "o", name: "r", slug: "o/r" };
    const corp = {
      host: "ghe.corp",
      owner: "team",
      name: "tool",
      slug: "ghe.corp/team/tool",
    };
    for (const [url, expected] of [
      ["git@github.com:o/r.git", github],
      ["git@github.com:o/r", github],
      ["https://github.com/o/r.git", github],
      ["ssh://git@github.com/o/r", github],
      ["  https://github.com/o/r  ", github],
      ["git@ghe.corp:team/tool.git", corp],
      // An SSH port is stripped from the host and the slug.
      ["ssh://git@github.com:22/o/r.git", github],
      ["ssh://git@ghe.corp:2222/team/tool", corp],
    ] as const) {
      expect(parseRemoteUrl(url), url).toEqual(expected);
    }
  });

  it("refuses anything that is not an owner and a name", () => {
    for (const url of ["", "   ", "/srv/git/r.git", "https://github.com/o"]) {
      expect(parseRemoteUrl(url)).toBeUndefined();
    }
  });
});

describe("resolveRepo and probe", () => {
  it("reads origin from the bare repo's shared config, offline", async () => {
    const exec = stubExec((command, args) =>
      command === "git" && args[0] === "config"
        ? { stdout: "git@github.com:o/r.git\n" }
        : undefined,
    );
    expect(await resolveRepo(exec, "/r/.bare")).toEqual(repo);
    expect(exec.calls[0]?.args).toEqual([
      "config",
      "--file",
      "/r/.bare/config",
      "--get",
      "remote.origin.url",
    ]);
  });

  it("names what is missing rather than failing", async () => {
    const noGh = stubExec((command, args) =>
      command === "gh" && args[0] === "--version" ? { code: 127 } : {},
    );
    expect(await probe(noGh, "/r/.bare")).toEqual({
      kind: "unavailable",
      reason: "the gh CLI is not installed",
    });

    const noRemote = stubExec((command, args) => {
      if (command === "gh" && args[0] === "--version") return { stdout: "2" };
      return command === "git" ? { code: 1 } : {};
    });
    expect(await probe(noRemote, "/r/.bare")).toEqual({
      kind: "unavailable",
      reason: "no GitHub origin remote for this repository",
    });

    const noAuth = stubExec((command, args) => {
      if (command === "gh" && args[0] === "--version") return { stdout: "2" };
      if (command === "git") return { stdout: "git@github.com:o/r.git" };
      return { code: 1 };
    });
    expect(await probe(noAuth, "/r/.bare")).toEqual({
      kind: "unavailable",
      reason: "gh is not authenticated for github.com",
    });
  });

  it("carries the host into the auth check", async () => {
    const exec = readyRepo(() => undefined, "git@ghe.corp:team/tool.git");
    const capability = await probe(exec, "/r/.bare");
    expect(capability).toEqual({
      kind: "ready",
      repo: {
        host: "ghe.corp",
        owner: "team",
        name: "tool",
        slug: "ghe.corp/team/tool",
      },
    });
    expect(exec.calls.at(-1)?.args).toEqual([
      "auth",
      "status",
      "--hostname",
      "ghe.corp",
    ]);
  });
});

describe("listOpenPullRequests", () => {
  const listing = (rows: unknown[]) =>
    stubExec((command, args) =>
      command === "gh" && args[0] === "pr" && args[1] === "list"
        ? { stdout: JSON.stringify(rows) }
        : undefined,
    );

  it("maps a row, folding the rollup and lowering the review decision", async () => {
    const exec = listing([prRow()]);
    expect(await listOpenPullRequests(exec, repo)).toEqual([
      {
        number: 128,
        title: "feat: add auth",
        url: "https://github.com/o/r/pull/128",
        branch: "feature/x",
        base: "main",
        headOid: "aaa111",
        isDraft: false,
        reviewDecision: "approved",
        checks: "passing",
        author: "alice",
        updatedAt: "2026-09-01T00:00:00Z",
      },
    ]);
    expect(exec.calls[0]?.args).toContain("--repo");
    expect(exec.calls[0]?.args).toContain("o/r");
    // A missing review decision is no decision.
    const undecided = listing([prRow({ reviewDecision: "" })]);
    expect(
      (await listOpenPullRequests(undecided, repo))[0]?.reviewDecision,
    ).toBeUndefined();
  });

  it("drops fork pull requests, whose head branch is somebody else's", async () => {
    const exec = listing([
      prRow({ number: 1, isCrossRepository: true }),
      prRow({ number: 2 }),
    ]);
    const prs = await listOpenPullRequests(exec, repo);
    expect(prs.map((pr) => pr.number)).toEqual([2]);
  });

  it("refuses a payload that is not a list rather than reading it as empty", async () => {
    // An empty index is what makes `/git pr create` offer to open one, so a
    // wrong-shaped body must never be able to impersonate it.
    for (const body of ["{}", '{"message":"Bad credentials"}', "null", '"x"']) {
      const exec = stubExec(() => ({ stdout: body }));
      await expect(listOpenPullRequests(exec, repo)).rejects.toThrow(
        /not a list of pull requests/,
      );
    }
    // A real empty list stays a real empty list.
    expect(await listOpenPullRequests(listing([]), repo)).toEqual([]);
  });
});

describe("pullRequestsOn", () => {
  it("asks for one branch by name, and for enough to see that it has several", async () => {
    const exec = stubExec(() => ({
      stdout: JSON.stringify([prRow(), prRow({ number: 131 })]),
    }));
    const prs = await pullRequestsOn(exec, repo, "feature/x");
    expect(prs.map((pr) => pr.number)).toEqual([128, 131]);
    const args = exec.calls[0]?.args ?? [];
    expect(args).toContain("--head");
    expect(args).toContain("feature/x");
    expect(Number(args.slice(args.indexOf("--limit"))[1])).toBeGreaterThan(1);
  });
});

describe("fetchDetail", () => {
  const exec = stubExec((command, args) =>
    command === "gh" && args[0] === "api"
      ? { stdout: detailPayload() }
      : undefined,
  );

  it("maps threads, bots, a null author, and a thread with no line", async () => {
    const detail = await fetchDetail(exec, repo, 128);
    if (detail === undefined) throw new Error("no detail");
    expect(detail.headOid).toBe("aaa111");
    expect(detail.threads).toHaveLength(2);
    expect(detail.threads[0]?.line).toBe(42);
    expect(detail.threads[0]?.comments[0]?.isBot).toBe(false);
    expect(detail.threads[0]?.diffHunk).toContain("@@ -1,3 +1,4 @@");
    expect(detail.threads[1]?.line).toBeUndefined();
    expect(detail.threads[1]?.comments[0]?.isBot).toBe(true);
    // A deleted author is `ghost`, never a crash.
    expect(detail.reviews[0]).toMatchObject({
      author: "ghost",
      isBot: false,
      state: "changes-requested",
    });
    expect(detail.checks).toEqual([]);
    // The owner, name, and number travel as GraphQL variables.
    const args = exec.calls.at(-1)?.args ?? [];
    expect(args).toContain("owner=o");
    expect(args).toContain("name=r");
    expect(args).toContain("number=128");
    expect(args).toContain("--hostname");
  });

  it("is undefined when the pull request does not resolve", async () => {
    // A deleted or unreadable pull request must not read as one with no
    // discussion: those are very different claims.
    for (const body of [
      JSON.stringify({ data: { repository: { pullRequest: null } } }),
      JSON.stringify({ data: { repository: null } }),
      JSON.stringify({ data: {}, errors: [{ message: "NOT_FOUND" }] }),
      "{}",
    ]) {
      const missing = stubExec(() => ({ stdout: body }));
      expect(await fetchDetail(missing, repo, 128)).toBeUndefined();
    }
  });

  it("carries whether GitHub had more than the one page fetched", async () => {
    expect((await fetchDetail(exec, repo, 128))?.truncated).toBe(false);
    for (const over of [
      { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } },
      { reviews: { pageInfo: { hasNextPage: true }, nodes: [] } },
      { comments: { pageInfo: { hasNextPage: true }, nodes: [] } },
    ]) {
      const paged = stubExec(() => ({ stdout: detailPayload(over) }));
      expect((await fetchDetail(paged, repo, 128))?.truncated).toBe(true);
    }
    // A thread whose own replies are paginated counts too.
    const deepPaged = stubExec(() => ({
      stdout: detailPayload({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              id: "T_1",
              path: "a.ts",
              line: 1,
              isResolved: false,
              isOutdated: false,
              comments: { pageInfo: { hasNextPage: true }, nodes: [] },
            },
          ],
        },
      }),
    }));
    expect((await fetchDetail(deepPaged, repo, 128))?.truncated).toBe(true);
  });
});

describe("listChecks", () => {
  it("trusts a parseable body even when gh exits non-zero", async () => {
    const exec = stubExec(() => ({
      code: 8,
      stdout: JSON.stringify([
        { name: "build", state: "SUCCESS", link: "https://ci/1" },
        { name: "test", state: "FAILURE", link: "" },
        { name: "lint", state: "SKIPPED", link: "https://ci/3" },
      ]),
    }));
    expect(await listChecks(exec, repo, 128)).toEqual([
      { name: "build", state: "passing", url: "https://ci/1" },
      { name: "test", state: "failing", url: undefined },
      { name: "lint", state: "none", url: "https://ci/3" },
    ]);
  });

  it("reads an unparseable body as no checks", async () => {
    const exec = stubExec(() => ({ code: 1, stdout: "no checks reported" }));
    expect(await listChecks(exec, repo, 128)).toEqual([]);
  });
});

describe("the writing calls", () => {
  it("creates a draft and returns the URL gh printed", async () => {
    const exec = stubExec(() => ({
      stdout: "Creating draft pull request\nhttps://github.com/o/r/pull/129\n",
    }));
    const url = await createPullRequest(exec, repo, {
      head: "feature/x",
      base: "main",
      title: "feat: x",
      body: "why",
      draft: true,
    });
    expect(url).toBe("https://github.com/o/r/pull/129");
    expect(exec.calls[0]?.args).toContain("--draft");
  });

  it("pushes the named commit and no other, and names the command and its stderr when that fails", async () => {
    const ok = stubExec(() => ({}));
    await pushBranch(ok, "/r/feature-x", "feature/x", "abc123", {
      track: true,
    });
    // By name: no address is in an argument, and git resolves it once.
    expect(ok.calls.map((call) => call.args)).toEqual([
      ["push", "origin", "abc123:refs/heads/feature/x"],
      ["branch", "--set-upstream-to=origin/feature/x", "feature/x"],
    ]);
    // What git prints of an address never leaves with its password.
    const exec = stubExec(() => ({
      code: 1,
      stderr:
        "remote: denied\nfatal: unable to access 'https://bot:ghp_secret@github.com/o/r.git/': 403",
    }));
    const failure = await pushBranch(
      exec,
      "/r/feature-x",
      "feature/x",
      "abc123",
    ).catch((error: Error) => error.message);
    expect(failure).toBe(
      "git push origin abc123:refs/heads/feature/x failed (exit 1): remote: denied\nfatal: unable to access 'https://github.com/o/r.git/': 403",
    );
    expect(exec.calls).toHaveLength(1);
    expect(
      withoutCredentials(
        "to https://x-access-token:abc@ghe.example/o/r and ssh://git@host/o/r, git@github.com:o/r.git",
      ),
    ).toBe(
      "to https://ghe.example/o/r and ssh://host/o/r, git@github.com:o/r.git",
    );
  });

  it("reads where a push to origin goes from git, each time, and what GitHub has for a branch", async () => {
    const exec = stubExec((command, args) =>
      command === "git"
        ? { stdout: "git@github.com:o/r.git\n/tmp/elsewhere\n" }
        : args[0] === "api"
          ? { stdout: "abc123\n" }
          : undefined,
    );
    expect(
      (await pushDestinations(exec, "/r/feature-x")).map((to) => to?.slug),
    ).toEqual(["o/r", undefined]);
    expect(exec.calls[0]?.args).toEqual([
      "remote",
      "get-url",
      "--push",
      "--all",
      "origin",
    ]);
    expect(
      await remoteHead(
        exec,
        { host: "github.com", owner: "o", name: "r", slug: "o/r" },
        "feature/x",
      ),
    ).toBe("abc123");
    expect(exec.calls[1]?.args).toEqual([
      "api",
      "repos/o/r/git/ref/heads/feature/x",
      "--jq",
      ".object.sha",
    ]);
  });
});
