import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import { refreshLogRoot } from "../../../src/session/agents/api.ts";
import {
  createOptions,
  leadingNumber,
  prArgumentCompletions,
  runPrCommand,
} from "../../../src/session/github/commands.ts";
import { registerPullRequestContext } from "../../../src/session/github/context.ts";
import { refreshIndex } from "../../../src/session/github/store.ts";
import {
  detailPayload,
  prRow,
  readyRepo,
  stubExec,
} from "../../core/github/fixture.ts";
import { resetGithubStore } from "./fixture.ts";

/**
 * `/pr create` drafts through `core/subagents`, which spawns a real child
 * `pi`. The drafting is not what these tests are about, and no test may
 * spawn anything, so the one boundary is replaced with a fixed answer.
 */
const drafts = vi.hoisted(() => ({
  prompts: [] as string[],
  options: [] as Array<Record<string, unknown>>,
}));
vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  spawnAgent: (_parent: unknown, _agent: unknown, opts: { prompt: string }) => {
    drafts.prompts.push(opts.prompt);
    drafts.options.push(opts);
    return {
      wait: async () => ({
        status: "completed",
        value: { title: "feat: add auth", body: "why it changed" },
      }),
    };
  },
}));

describe("the argument parsers", () => {
  it("peels a leading number off, with or without the hash", () => {
    const plain = ["show"];
    expect(leadingNumber(plain)).toBeUndefined();
    expect(plain).toEqual(["show"]);
    const hashed = ["#123", "web"];
    expect(leadingNumber(hashed)).toBe(123);
    expect(hashed).toEqual(["web"]);
    const bare = ["123"];
    expect(leadingNumber(bare)).toBe(123);
    expect(bare).toEqual([]);
    expect(leadingNumber([])).toBeUndefined();
    expect(leadingNumber(["#x"])).toBeUndefined();
  });

  it("parses create's options and says what was wrong", () => {
    expect(createOptions([])).toEqual({ ready: false, base: undefined });
    expect(createOptions(["--ready", "--base", "develop"])).toEqual({
      ready: true,
      base: "develop",
    });
    expect(() => createOptions(["--base"])).toThrow("--base needs a ref");
    expect(() => createOptions(["--amend"])).toThrow(
      'unknown option "--amend"',
    );
    // A flag is a forgotten ref, not a branch called `--ready`.
    expect(() => createOptions(["--base", "--ready"])).toThrow(
      "--base needs a ref",
    );
    expect(() => createOptions(["--base", "-x"])).toThrow("--base needs a ref");
  });
});

describe("prArgumentCompletions", () => {
  const values = async (prefix: string) =>
    (await prArgumentCompletions(prefix)).map((item) => item.value);

  it("offers the verbs, carries a leading number through, and waits for a whole number", async () => {
    expect(await values("")).toEqual([
      "show",
      "comments",
      "checks",
      "web",
      "refresh",
      "create",
      "ready",
      "help",
    ]);
    expect(await values("co")).toEqual(["comments"]);
    expect(await values("#123 co")).toEqual(["#123 comments"]);
    expect(await values("123 ")).toContain("123 web");
    expect(
      (await prArgumentCompletions("#123 co")).map((item) => item.label),
    ).toEqual(["comments"]);
    // Nothing for a number still being typed.
    expect(await values("#12")).toEqual([]);
    expect(await values("12")).toEqual([]);
    expect(await values("#")).toEqual([]);
  });

  it("offers the flags a verb still accepts", async () => {
    expect(await values("comments -")).toEqual(["comments --all"]);
    expect(await values("comments --all ")).toEqual([]);
    expect(await values("create --")).toEqual([
      "create --ready",
      "create --base",
    ]);
    expect(await values("create --ready --")).toEqual([
      "create --ready --base",
    ]);
    expect(await values("create --base ")).toEqual([]);
    expect(await values("#123 create --")).toEqual([
      "#123 create --ready",
      "#123 create --base",
    ]);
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
  scratch: [],
  entries: [entry("/r/main", "main"), entry("/r/feature-x", "feature/x")],
};

/** The layout the stubbed `git worktree list` reports; tests replace it. */
let layout: WorktreeSnapshot = snapshot;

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
    return { stdout: porcelain(layout.entries) };
  }
  return undefined;
}

/** `git worktree list --porcelain` for `entries`. */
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

beforeEach(async () => {
  resetGithubStore();
  // The session resolves its log root in `session_start`; the drafter's
  // spawn is mocked, so nothing is created where this one points.
  await refreshLogRoot(
    {
      exec: async () => ({
        stdout: "",
        stderr: "",
        code: 128,
        killed: false,
        truncated: false,
      }),
    },
    "/r/feature",
  );
  layout = snapshot;
  drafts.prompts.length = 0;
  drafts.options.length = 0;
});

afterEach(() => {
  for (const unregister of unregisters.splice(0)) unregister();
});

describe("runPrCommand", () => {
  const pi = (over: (command: string, args: string[]) => unknown) =>
    Object.assign(
      readyRepo((command, args) => {
        const answer = over(command, args);
        if (answer !== undefined) {
          return answer as { stdout?: string; code?: number };
        }
        return worktreeCalls(command, args);
      }),
      { appendEntry: vi.fn() },
    ) as unknown as ExtensionAPI & {
      calls: { args: string[] }[];
      appendEntry: ReturnType<typeof vi.fn>;
    };

  it("prints the usage on help, on a bare /pr, and on a bad line", async () => {
    const { ctx, notify } = fakeCtx();
    const exec = pi(() => undefined);
    await runPrCommand(exec, ctx, "help");
    expect(said(notify)).toContain("/pr create");
    notify.mockClear();
    // A bare /pr is the help, not an action.
    await runPrCommand(exec, ctx, "");
    expect(said(notify)).toContain("/pr create");
    expect(exec.calls.some((call) => call.args[1] === "list")).toBe(false);
    await runPrCommand(
      pi(() => undefined),
      ctx,
      "merge",
    );
    expect(notify.mock.calls.at(-1)?.[1]).toBe("error");
    expect(String(notify.mock.calls.at(-1)?.[0])).toMatch(
      /^Unknown verb "merge"\. Verbs: show, /,
    );
  });

  it("rejects bad arguments under the verb's name before touching git", async () => {
    const exec = pi(() => undefined);
    const { ctx, notify } = fakeCtx();
    const lines = [
      ["show now", "show: takes no arguments"],
      ["#123 checks now", "checks: takes no arguments"],
      ["#7 comments --bots", "comments: usage: comments [--all]"],
      ["create --base", "create: --base needs a ref"],
      ["create --amend", 'create: unknown option "--amend"'],
      ["#12 create", "create: opens a new pull request, so it takes no number"],
    ];
    for (const [line, error] of lines) {
      await runPrCommand(exec, ctx, line);
      const [first, row, ...more] = String(notify.mock.calls.at(-1)?.[0]).split(
        "\n",
      );
      expect(first, line).toBe(error);
      // Only the failing verb's own usage row follows.
      expect(row, line).toMatch(new RegExp(`^/pr ${error.split(":")[0]}\\b`));
      expect(more, line).toEqual([]);
      expect(notify.mock.calls.at(-1)?.[1], line).toBe("error");
    }
    expect(exec.calls).toEqual([]);
  });

  it("shows an explicitly numbered pull request, verb or no verb", async () => {
    const exec = pi((command, args) =>
      command === "gh" && args[1] === "list"
        ? { stdout: JSON.stringify([prRow()]) }
        : undefined,
    );
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "#128");
    expect(said(notify)).toContain("#128 feat: add auth");
    await runPrCommand(exec, ctx, "128 show");
    expect(notify).toHaveBeenCalledTimes(2);
    await runPrCommand(exec, ctx, "#9");
    expect(notify.mock.calls.at(-1)).toEqual([
      "/pr: no open pull request #9",
      "warning",
    ]);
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

  it("degrades to a reason with no gh installed, and publishes nothing", async () => {
    const exec = stubExec((command, args) =>
      command === "gh" && args[0] === "--version"
        ? { code: 127 }
        : worktreeCalls(command, args),
    ) as unknown as ExtensionAPI & { calls: { args: string[] }[] };
    const { ctx, notify, confirm } = fakeCtx();
    await runPrCommand(exec, ctx, "show");
    expect(said(notify)).toContain("the gh CLI is not installed");
    notify.mockClear();
    await runPrCommand(exec, ctx, "ready");
    expect(said(notify)).toContain("the gh CLI is not installed");
    expect(confirm).not.toHaveBeenCalled();
    expect(exec.calls.some((call) => call.args[1] === "ready")).toBe(false);
  });

  it("lists unresolved threads, and resolved and bot ones only with --all", async () => {
    // The fixture's live and bot threads, plus one already resolved.
    const payload = JSON.parse(detailPayload());
    payload.data.repository.pullRequest.reviewThreads.nodes.push({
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
    });
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow()]) };
      }
      if (command === "gh" && args[0] === "api") {
        return { stdout: JSON.stringify(payload) };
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
    expect(text).not.toContain("src/done.ts");
    expect(text).toContain("2 resolved or from bots");

    notify.mockClear();
    await runPrCommand(exec, ctx, "comments --all");
    expect(said(notify)).toContain("src/bot.ts");
    expect(said(notify)).toContain("src/done.ts");
    expect(said(notify)).toContain("Already handled.");
  });

  it("refuses to publish a draft with commits GitHub has not seen", async () => {
    layout = {
      ...snapshot,
      entries: [entry("/r/feature-x", "feature/x", "bbb222")],
    };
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
    layout = { ...snapshot, entries: [entry("/r/feature-x", undefined)] };
    const exec = pi(() => undefined);
    const { ctx, notify, confirm } = fakeCtx();
    await runPrCommand(exec, ctx, "ready");
    expect(said(notify)).toContain("detached HEAD");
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
    const { ctx, confirm } = fakeCtx();
    await runPrCommand(exec, ctx, "ready");
    expect(confirm).toHaveBeenCalledWith(
      "Mark ready for review",
      expect.stringContaining("#128 feat: add auth"),
      { signal: expect.any(AbortSignal) },
    );
    expect(exec.appendEntry).toHaveBeenLastCalledWith("github:notice", {
      level: "success",
      text: "#128 is ready for review",
    });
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

  it("will not open a second pull request, even over a cached empty index", async () => {
    // The index is cached empty; GitHub has had #128 opened since. Acting on
    // the cache is how a duplicate gets opened, so create must refetch.
    let listed: unknown[] = [];
    const exec = pi((command, args) =>
      command === "gh" && args[1] === "list"
        ? { stdout: JSON.stringify(listed) }
        : undefined,
    );
    expect(await refreshIndex(exec, "/r/.bare")).toEqual([]);
    listed = [prRow()];
    const { ctx, notify, confirm } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    expect(said(notify)).toContain("already has #128");
    expect(confirm).not.toHaveBeenCalled();
    expect(drafts.prompts).toEqual([]);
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

  it("refuses a moved objective tip after the ready create preview", async () => {
    let tip = "a".repeat(40);
    unregisters.push(
      registerPullRequestContext(async () => ({
        label: "Objective",
        markdown: "Reviewed",
        delivery: { tip, verdict: "verified" },
      })),
    );
    const exec = creatable();
    const { ctx, confirm } = fakeCtx();
    confirm.mockImplementation(async () => {
      tip = "b".repeat(40);
      return true;
    });
    await expect(runPrCommand(exec, ctx, "create --ready")).rejects.toThrow(
      /changed since preview/,
    );
    expect(String(confirm.mock.calls[0]?.[1])).toContain("a".repeat(40));
    expect(exec.calls.some((c) => c.args[0] === "push")).toBe(false);
  });

  it.each(["ready", "create --ready"])(
    "blocks %s without a current objective pass",
    async (action) => {
      unregisters.push(
        registerPullRequestContext(async () => ({
          label: "Objective",
          markdown: "Reviewed",
          delivery: {
            tip: "a".repeat(40),
            verdict:
              "unverified — P3 (aaaaaaa) final acceptance failed: R2 unmet",
          },
        })),
      );
      const exec =
        action === "ready"
          ? pi((command, args) =>
              command === "gh" && args[1] === "list"
                ? { stdout: JSON.stringify([prRow({ isDraft: true })]) }
                : undefined,
            )
          : creatable();
      const { ctx, confirm } = fakeCtx();
      await expect(runPrCommand(exec, ctx, action)).rejects.toThrow(
        /current pass/,
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(
        exec.calls.some((c) => c.args[0] === "push" || c.args[1] === "ready"),
      ).toBe(false);
    },
  );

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
    // The drafter runs on the default row: with nothing stored, pi, and
    // the session's own model and thinking level, which this one lacks.
    expect(drafts.options[0]).toMatchObject({ harness: "pi" });
    expect(drafts.options[0]).not.toHaveProperty("model");
    expect(drafts.options[0]).not.toHaveProperty("thinking");
    expect(prompt).toContain("git log main..HEAD");
    expect(prompt).toContain("## Orca run report");
    expect(prompt).toContain("# Orca complete");
    expect(said(notify)).toContain("from Orca run report…");
  });

  it("stops before drafting when a provider refuses the branch", async () => {
    unregisters.push(
      registerPullRequestContext(async () => ({
        label: "Orca run report",
        markdown: "# Orca complete\n",
      })),
      registerPullRequestContext(async () => ({
        refusal: "P2 is pending",
      })),
    );
    const { ctx, notify, confirm } = fakeCtx();
    const exec = creatable();
    await runPrCommand(exec, ctx, "create");
    expect(drafts.prompts).toHaveLength(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(exec.calls.some((call) => call.args[0] === "push")).toBe(false);
    expect(said(notify)).toContain("/pr create refused: P2 is pending");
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
});
