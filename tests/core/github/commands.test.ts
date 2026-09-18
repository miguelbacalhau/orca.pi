import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  refreshIndex,
  registerPullRequestContext,
} from "../../../core/github/api.ts";
import { parsePrArgs, runPrCommand } from "../../../core/github/commands.ts";
import type { WorktreeSnapshot } from "../../../core/worktree/api.ts";
import { worktrees } from "../../../core/worktree/api.ts";
import {
  detailPayload,
  prRow,
  readyRepo,
  resetGithubStore,
  stubExec,
} from "./fixture.ts";

/**
 * `/pr create` drafts through `core/subagents`, which spawns a real child
 * `pi`. The drafting is not what these tests are about, and no test may
 * spawn anything, so the one boundary is replaced with a fixed answer.
 */
const drafts = vi.hoisted(() => ({ prompts: [] as string[] }));
vi.mock("../../../core/subagents/api.ts", () => ({
  spawnAgent: (_ctx: unknown, _agent: unknown, opts: { prompt: string }) => {
    drafts.prompts.push(opts.prompt);
    return {
      wait: async () => ({
        status: "completed",
        value: { title: "feat: add auth", body: "why it changed" },
      }),
    };
  },
}));

describe("parsePrArgs", () => {
  it("parses every verb, with and without a number", () => {
    expect(parsePrArgs("show")).toEqual({ kind: "show", number: undefined });
    expect(parsePrArgs("#123")).toEqual({ kind: "show", number: 123 });
    expect(parsePrArgs("#123 show")).toEqual({ kind: "show", number: 123 });
    expect(parsePrArgs("123 web")).toEqual({ kind: "web", number: 123 });
    expect(parsePrArgs("comments")).toEqual({
      kind: "comments",
      number: undefined,
      all: false,
    });
    expect(parsePrArgs("#7 comments --all")).toEqual({
      kind: "comments",
      number: 7,
      all: true,
    });
    expect(parsePrArgs("checks")).toEqual({
      kind: "checks",
      number: undefined,
    });
    expect(parsePrArgs("refresh")).toEqual({
      kind: "refresh",
      number: undefined,
    });
    expect(parsePrArgs("ready")).toEqual({ kind: "ready", number: undefined });
    expect(parsePrArgs("create")).toEqual({
      kind: "create",
      ready: false,
      base: undefined,
    });
    expect(parsePrArgs("create --ready --base develop")).toEqual({
      kind: "create",
      ready: true,
      base: "develop",
    });
  });

  it("returns help rather than throwing, and says what was wrong", () => {
    expect(parsePrArgs("help")).toEqual({ kind: "help", error: undefined });
    // A bare line names nothing, so it explains rather than acts.
    expect(parsePrArgs("")).toEqual({ kind: "help", error: undefined });
    expect(parsePrArgs("  ")).toEqual({ kind: "help", error: undefined });
    expect(parsePrArgs("show now")).toMatchObject({ kind: "help" });
    expect(parsePrArgs("merge")).toEqual({
      kind: "help",
      error: 'unknown subcommand "merge"',
    });
    expect(parsePrArgs("checks now")).toMatchObject({ kind: "help" });
    expect(parsePrArgs("comments --bots")).toMatchObject({ kind: "help" });
    expect(parsePrArgs("create --base")).toEqual({
      kind: "help",
      error: "--base needs a ref",
    });
    expect(parsePrArgs("create --amend")).toEqual({
      kind: "help",
      error: 'unknown option "--amend"',
    });
    // A flag is a forgotten ref, not a branch called `--ready`.
    expect(parsePrArgs("create --base --ready")).toEqual({
      kind: "help",
      error: "--base needs a ref",
    });
    expect(parsePrArgs("create --base -x")).toEqual({
      kind: "help",
      error: "--base needs a ref",
    });
    expect(parsePrArgs("#12 create")).toMatchObject({ kind: "help" });
  });
});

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

/**
 * `runPrCommand` refreshes the worktree snapshot from git first, so the stub
 * answers the handful of plumbing calls `core/worktree` makes as well.
 */
function worktreeCalls(command: string, args: string[]) {
  if (command !== "git") return undefined;
  if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
    return { stdout: "/r/.bare\nfalse\n" };
  }
  if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
    return { stdout: "/r/feature-x" };
  }
  if (args[0] === "config") {
    // Everything but `core.bare` is an unset key, which git exits 1 for.
    return args.includes("core.bare") ? { stdout: "true" } : { code: 1 };
  }
  if (args[0] === "worktree") {
    return { stdout: porcelain(worktrees.get()?.entries ?? []) };
  }
  return undefined;
}

/** `git worktree list --porcelain` for the entries the store currently holds. */
function porcelain(
  entries: readonly {
    path: string;
    head: string;
    branch: string | undefined;
  }[],
): string {
  return entries
    .map((e) =>
      [
        `worktree ${e.path}`,
        `HEAD ${e.head}`,
        e.branch === undefined ? "detached" : `branch refs/heads/${e.branch}`,
        "",
      ].join("\n"),
    )
    .join("\n");
}

function fakeCtx() {
  const notify = vi.fn();
  const confirm = vi.fn(async (_title: string, _message: string) => true);
  const ctx = {
    cwd: "/r/feature-x",
    mode: "tui",
    ui: { notify, confirm },
  } as unknown as ExtensionCommandContext;
  return { ctx, notify, confirm };
}

/** Everything `runPrCommand` says, joined, so an assertion can read it. */
const said = (notify: ReturnType<typeof vi.fn>) =>
  notify.mock.calls.map((call) => String(call[0])).join("\n");

const unregisters: Array<() => void> = [];

beforeEach(() => {
  resetGithubStore();
  worktrees.set(snapshot);
  drafts.prompts.length = 0;
});

afterEach(() => {
  worktrees.set(undefined);
  for (const unregister of unregisters.splice(0)) unregister();
});

describe("runPrCommand", () => {
  const pi = (over: (command: string, args: string[]) => unknown) =>
    readyRepo((command, args) => {
      const answer = over(command, args);
      if (answer !== undefined) {
        return answer as { stdout?: string; code?: number };
      }
      return worktreeCalls(command, args);
    }) as unknown as ExtensionAPI & { calls: { args: string[] }[] };

  it("prints the usage on help and on a bad line", async () => {
    const { ctx, notify } = fakeCtx();
    await runPrCommand(
      pi(() => undefined),
      ctx,
      "help",
    );
    expect(said(notify)).toContain("/pr create");
    await runPrCommand(
      pi(() => undefined),
      ctx,
      "merge",
    );
    expect(notify.mock.calls.at(-1)?.[1]).toBe("error");
  });

  it("shows the pull request the active branch resolves to", async () => {
    const exec = pi((command, args) =>
      command === "gh" && args[1] === "list"
        ? { stdout: JSON.stringify([prRow()]) }
        : undefined,
    );
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "show");
    expect(said(notify)).toContain("#128 feat: add auth");
    expect(said(notify)).toContain("feature/x → main");
    expect(said(notify)).toContain("https://github.com/o/r/pull/128");
  });

  it("offers create when the branch has no pull request", async () => {
    const exec = pi((command, args) =>
      command === "gh" && args[1] === "list" ? { stdout: "[]" } : undefined,
    );
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "show");
    expect(said(notify)).toContain("No open pull request for feature/x");
  });

  it("says why it cannot resolve, and never guesses", async () => {
    worktrees.set({ ...snapshot, entries: [entry("/r/feature-x", undefined)] });
    const exec = pi(() => undefined);
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "show");
    expect(said(notify)).toContain("detached HEAD");
    expect(notify.mock.calls.at(-1)?.[1]).toBe("warning");
  });

  it("degrades to a reason, not an error, with no gh installed", async () => {
    const exec = stubExec((command, args) =>
      command === "gh" && args[0] === "--version"
        ? { code: 127 }
        : worktreeCalls(command, args),
    ) as unknown as ExtensionAPI;
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "show");
    expect(said(notify)).toContain("the gh CLI is not installed");
  });

  it("lists unresolved threads, with the bots and resolved ones counted", async () => {
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      if (command === "gh" && args[0] === "api") {
        return { stdout: detailPayload() };
      }
      if (command === "gh" && args[1] === "checks") {
        return { code: 1, stdout: "none" };
      }
      return undefined;
    });
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "comments");
    const text = said(notify);
    expect(text).toContain("src/auth.ts");
    expect(text).toContain("Handle the null case.");
    expect(text).not.toContain("src/bot.ts");
    expect(text).toContain("1 resolved or from bots");

    notify.mockClear();
    await runPrCommand(exec, ctx, "comments --all");
    expect(said(notify)).toContain("src/bot.ts");
  });

  it("refuses to publish a draft with commits GitHub has not seen", async () => {
    worktrees.set({
      ...snapshot,
      entries: [entry("/r/feature-x", "feature/x", "bbb222")],
    });
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow({ isDraft: true })]) };
      }
      if (command === "git" && args[0] === "rev-list") return { stdout: "3" };
      return undefined;
    });
    const { ctx, confirm } = fakeCtx();
    await expect(runPrCommand(exec, ctx, "ready")).rejects.toThrow(
      /3 local commits on feature\/x aren't pushed/,
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses to publish from a detached worktree, without asking", async () => {
    worktrees.set({ ...snapshot, entries: [entry("/r/feature-x", undefined)] });
    const exec = pi(() => undefined);
    const { ctx, notify, confirm } = fakeCtx();
    await runPrCommand(exec, ctx, "ready");
    expect(said(notify)).toContain("detached HEAD");
    expect(confirm).not.toHaveBeenCalled();
    expect(exec.calls.some((call) => call.args[1] === "ready")).toBe(false);
  });

  it("refuses to publish when GitHub is unavailable, without asking", async () => {
    const exec = stubExec((command, args) =>
      command === "gh" && args[0] === "--version"
        ? { code: 127 }
        : worktreeCalls(command, args),
    ) as unknown as ExtensionAPI & { calls: { args: string[] }[] };
    const { ctx, notify, confirm } = fakeCtx();
    await runPrCommand(exec, ctx, "ready");
    expect(said(notify)).toContain("the gh CLI is not installed");
    expect(confirm).not.toHaveBeenCalled();
    expect(exec.calls.some((call) => call.args[1] === "ready")).toBe(false);
  });

  it("names the pull request in the confirm before publishing it", async () => {
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow({ isDraft: true })]) };
      }
      if (command === "gh" && args[1] === "ready") return { stdout: "" };
      return undefined;
    });
    const { ctx, confirm, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "ready");
    expect(confirm).toHaveBeenCalledWith(
      "Mark ready for review",
      expect.stringContaining("#128 feat: add auth"),
    );
    expect(said(notify)).toContain("#128 is ready for review");
  });

  it("leaves a pull request that is already out of draft alone", async () => {
    const exec = pi((command, args) =>
      command === "gh" && args[1] === "list"
        ? { stdout: JSON.stringify([prRow()]) }
        : undefined,
    );
    const { ctx, confirm, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "ready");
    expect(confirm).not.toHaveBeenCalled();
    expect(said(notify)).toContain("already ready for review");
  });

  it("shows resolved threads only when --all asks for them", async () => {
    const withResolved = detailPayload({
      reviewThreads: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            id: "T_9",
            path: "src/done.ts",
            line: 7,
            isResolved: true,
            isOutdated: false,
            comments: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  author: { login: "carol", __typename: "User" },
                  body: "Already handled.",
                  createdAt: "2026-09-01T00:00:00Z",
                  url: "https://github.com/o/r/pull/128#discussion_r9",
                  diffHunk: "",
                },
              ],
            },
          },
        ],
      },
    });
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      if (command === "gh" && args[0] === "api")
        return { stdout: withResolved };
      if (command === "gh" && args[1] === "checks") {
        return { code: 1, stdout: "none" };
      }
      return undefined;
    });
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "comments");
    expect(said(notify)).not.toContain("src/done.ts");
    expect(said(notify)).toContain("1 resolved or from bots");

    notify.mockClear();
    await runPrCommand(exec, ctx, "comments --all");
    expect(said(notify)).toContain("src/done.ts");
    expect(said(notify)).toContain("Already handled.");
  });

  it("says when GitHub has more than the page it fetched", async () => {
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      if (command === "gh" && args[0] === "api") {
        return {
          stdout: detailPayload({
            reviews: { pageInfo: { hasNextPage: true }, nodes: [] },
          }),
        };
      }
      if (command === "gh" && args[1] === "checks") {
        return { code: 1, stdout: "none" };
      }
      return undefined;
    });
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "comments");
    expect(said(notify)).toContain("not the whole review");
  });

  it("refuses to publish a pull request that is not on this branch", async () => {
    const exec = pi((command, args) =>
      command === "gh" && args[1] === "list"
        ? {
            stdout: JSON.stringify([
              prRow(),
              prRow({
                number: 200,
                headRefName: "other",
                headRefOid: "zzz999",
                isDraft: true,
              }),
            ]),
          }
        : undefined,
    );
    const { ctx, confirm } = fakeCtx();
    await expect(runPrCommand(exec, ctx, "#200 ready")).rejects.toThrow(
      /#200 is on other, not this worktree's feature\/x/,
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(exec.calls.some((call) => call.args[1] === "ready")).toBe(false);
  });

  it("will not open a second pull request for a branch that has one", async () => {
    const exec = pi((command, args) =>
      command === "gh" && args[1] === "list"
        ? { stdout: JSON.stringify([prRow()]) }
        : undefined,
    );
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    expect(said(notify)).toContain("already has #128");
  });

  it("pushes nothing when the create confirm is declined", async () => {
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") return { stdout: "[]" };
      if (command === "gh" && args[0] === "repo") {
        return {
          stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }),
        };
      }
      if (command === "git" && args[0] === "rev-list") return { stdout: "4" };
      return undefined;
    });
    const { ctx, notify, confirm } = fakeCtx();
    confirm.mockResolvedValue(false);
    await runPrCommand(exec, ctx, "create");

    // Declining must leave the branch exactly as unpublished as it was.
    expect(exec.calls.some((call) => call.args[0] === "push")).toBe(false);
    expect(exec.calls.some((call) => call.args[1] === "create")).toBe(false);
    expect(said(notify)).toContain("Nothing pushed");
    // And the confirm must have said that agreeing would push.
    expect(String(confirm.mock.calls[0]?.[1])).toContain("pushes feature/x");
    expect(String(confirm.mock.calls[0]?.[1])).toContain("4 commits");
  });

  /** A repo with no pull request yet, so `create` reaches the drafter. */
  const creatable = () =>
    pi((command, args) => {
      if (command === "gh" && args[1] === "list") return { stdout: "[]" };
      if (command === "gh" && args[0] === "repo") {
        return {
          stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }),
        };
      }
      if (command === "git" && args[0] === "rev-list") return { stdout: "2" };
      return undefined;
    });

  it("prints the help for a bare /pr instead of acting", async () => {
    const exec = pi(() => undefined);
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "");
    expect(said(notify)).toContain("/pr create");
    expect(exec.calls.some((call) => call.args[1] === "list")).toBe(false);
  });

  it("drafts from the range alone when no provider has context", async () => {
    const { ctx, notify, confirm } = fakeCtx();
    confirm.mockResolvedValue(false);
    await runPrCommand(creatable(), ctx, "create");
    expect(drafts.prompts).toHaveLength(1);
    expect(drafts.prompts[0]).toContain("git diff main...HEAD");
    expect(drafts.prompts[0]).not.toContain("documents");
    expect(said(notify)).toContain("Drafting the pull request…");
  });

  it("hands the drafter every provider's context and says where it came from", async () => {
    const asked: string[] = [];
    unregisters.push(
      registerPullRequestContext(async (_ctx, branch) => {
        asked.push(branch);
        return { label: "Orca run report", markdown: "# Orca complete\n" };
      }),
      registerPullRequestContext(async () => undefined),
    );
    const { ctx, notify, confirm } = fakeCtx();
    confirm.mockResolvedValue(false);
    await runPrCommand(creatable(), ctx, "create");
    expect(asked).toEqual(["feature/x"]);
    const prompt = drafts.prompts[0] ?? "";
    expect(prompt).toContain("git log main..HEAD");
    expect(prompt).toContain("## Orca run report");
    expect(prompt).toContain("# Orca complete");
    expect(said(notify)).toContain("from Orca run report…");
  });

  it("keeps drafting when a context provider fails", async () => {
    unregisters.push(
      registerPullRequestContext(async () => {
        throw new Error("no orca storage");
      }),
    );
    const { ctx, notify, confirm } = fakeCtx();
    confirm.mockResolvedValue(false);
    await runPrCommand(creatable(), ctx, "create");
    expect(drafts.prompts).toHaveLength(1);
    expect(said(notify)).toContain("Drafting without context: no orca storage");
    expect(confirm).toHaveBeenCalled();
  });

  it("force-refreshes the index before deciding a branch has no pull request", async () => {
    const exec = pi((command, args) =>
      command === "gh" && args[1] === "list"
        ? { stdout: JSON.stringify([prRow()]) }
        : undefined,
    );
    const { ctx, notify } = fakeCtx();
    // A cached empty index from a moment ago must not be what `create` acts
    // on: that is how a duplicate gets opened.
    await refreshIndex(exec, "/r/.bare", { force: true });
    await runPrCommand(exec, ctx, "create");
    expect(said(notify)).toContain("already has #128");
  });
});
