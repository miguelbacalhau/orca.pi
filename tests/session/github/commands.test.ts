import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askedNow, showQuestion } from "../../../src/core/answers/api.ts";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import { refreshLogRoot } from "../../../src/session/agents/api.ts";
import {
  answerDraft,
  createOptions,
  leadingNumber,
  prArgumentCompletions,
  runPrCommand,
} from "../../../src/session/github/commands.ts";
import { registerPullRequestContext } from "../../../src/session/github/context.ts";
import {
  type PullRequestDraft,
  resetDrafts,
  restoreDraft,
  waitingDraft,
} from "../../../src/session/github/draft.ts";
import { refreshIndex } from "../../../src/session/github/store.ts";
import { prPresentation } from "../../../src/session/github/tool.ts";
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
    return { stdout: "/r/.bare\nfalse\n/r/feature-x\n" };
  }
  if (args[0] === "config") {
    // Everything but `core.bare` is an unset key, which git exits 1 for.
    return args.includes("--get-regexp")
      ? { stdout: "core.bare\ntrue\0" }
      : { code: 1 };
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
  // A session's chat, which shows what the repository asks.
  resetDrafts();
  showQuestion(() => undefined);
  drafts.prompts.length = 0;
  drafts.options.length = 0;
});

afterEach(() => {
  for (const unregister of unregisters.splice(0)) unregister();
  showQuestion(undefined);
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
      { appendEntry: vi.fn(), sendMessage: vi.fn() },
    ) as unknown as ExtensionAPI & {
      sendMessage: ReturnType<typeof vi.fn>;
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

  it("marks a draft ready without asking, and says so", async () => {
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow({ isDraft: true })]) };
      }
      if (command === "gh" && args[1] === "ready") return { stdout: "" };
      return undefined;
    });
    const { ctx, confirm } = fakeCtx();
    await runPrCommand(exec, ctx, "ready");
    expect(confirm).not.toHaveBeenCalled();
    expect(exec.calls.some((call) => call.args[1] === "ready")).toBe(true);
    expect(exec.appendEntry).toHaveBeenLastCalledWith("github:notice", {
      level: "success",
      text: "#128 is ready for review",
    });
  });

  it("marks ready only the pull request that points at the commit final acceptance passed for, running it first where it is due", async () => {
    const tip = "a".repeat(40);
    let verdict = "pending";
    const verify = vi.fn(async () => {
      verdict = "verified";
    });
    unregisters.push(
      registerPullRequestContext(async () => ({
        label: "Objective",
        markdown: "Reviewed",
        delivery: {
          tip,
          verdict,
          ...(verdict === "verified" ? {} : { verify }),
        },
      })),
    );
    let remote = "b".repeat(40);
    const exec = pi((command, args) => {
      if (command === "gh" && args[1] === "list") {
        return { stdout: JSON.stringify([prRow({ isDraft: true })]) };
      }
      if (command === "gh" && args[1] === "view")
        return { stdout: JSON.stringify({ headRefOid: remote }) };
      if (command === "gh" && args[1] === "ready") return { stdout: "" };
      return undefined;
    });
    const { ctx, notify, confirm } = fakeCtx();
    await expect(runPrCommand(exec, ctx, "ready")).rejects.toThrow(
      "Not marked ready: #128 on GitHub does not point at the verified commit aaaaaaa. Push it first.",
    );
    // Said before it ran, with what a failure may lead to.
    expect(verify).toHaveBeenCalledOnce();
    expect(said(notify)).toBe(
      "Running final acceptance of feature/x first: a pull request is marked ready only once it passed for this commit (it is pending now). If it fails, the build may add a fix phase.",
    );
    expect(exec.calls.some((call) => call.args[1] === "ready")).toBe(false);
    remote = tip;
    await runPrCommand(exec, ctx, "ready");
    expect(verify).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    expect(exec.appendEntry).toHaveBeenLastCalledWith("github:notice", {
      level: "success",
      text: "#128 is ready for review: final acceptance passed for aaaaaaa",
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

  /** A repo with no pull request yet, so `create` reaches the drafter; `state.head` is the branch's commit. */
  const state = { head: "c".repeat(40), opened: false };
  const creatable = () =>
    pi((command, args) => {
      if (command === "gh" && args[1] === "list")
        return { stdout: state.opened ? JSON.stringify([prRow()]) : "[]" };
      if (command === "gh" && args[0] === "repo") {
        return {
          stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }),
        };
      }
      if (command === "gh" && args[1] === "create") {
        state.opened = true;
        return { stdout: "https://github.com/o/r/pull/129\n" };
      }
      if (command === "git" && args[0] === "rev-list") return { stdout: "2" };
      if (command === "git" && args[0] === "rev-parse" && args[1] === "HEAD")
        return { stdout: `${state.head}\n` };
      if (command === "git" && args[0] === "push") return {};
      return undefined;
    });
  beforeEach(() => {
    state.head = "c".repeat(40);
    state.opened = false;
  });
  /** The entries a `/pr` left in the chat, as a session would hand them back. */
  const entries = (exec: ReturnType<typeof creatable>) =>
    exec.appendEntry.mock.calls.map(([customType, data]) => ({
      type: "custom",
      customType,
      data,
      timestamp: "2026-12-25T10:00:00.000Z",
    }));
  const draftOf = (exec: ReturnType<typeof creatable>) =>
    exec.appendEntry.mock.calls
      .map(([, data]) => data as { draft?: PullRequestDraft })
      .findLast((data) => data.draft !== undefined)?.draft as PullRequestDraft;
  const published = (exec: ReturnType<typeof creatable>) =>
    exec.calls.filter(
      (call) => call.args[0] === "push" || call.args[1] === "create",
    );

  it("drafts a pull request into the chat as a question, and pushes and opens nothing", async () => {
    const exec = creatable();
    const { ctx, confirm } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    expect(confirm).not.toHaveBeenCalled();
    expect(published(exec)).toEqual([]);
    const draft = draftOf(exec);
    const closed = [
      "Pull request drafted for feature/x → main (2 commits). Nothing is pushed yet: reply to open it, or say what to change.",
      "Title: feat: add auth",
      "A reply that says to open it pushes feature/x to origin and opens this in o/r, as a draft.",
    ].join("\n");
    expect(exec.appendEntry.mock.calls).toEqual([
      [
        "github:notice",
        {
          level: "info",
          closed,
          text: `${closed}\n\nwhy it changed`,
          question: draft.id,
          draft: {
            id: draft.id,
            cwd: "/r/feature-x",
            repo: "o/r",
            branch: "feature/x",
            base: "main",
            head: "c".repeat(40),
            commits: 2,
            ready: false,
            title: "feat: add auth",
            body: "why it changed",
          },
        },
      ],
    ]);
    // The model reads no entry: it hears of the draft with the user's next
    // message, by no turn of its own, and the draft is data there.
    expect(exec.sendMessage.mock.calls).toEqual([
      [
        {
          customType: "github:context",
          display: false,
          content: expect.stringMatching(
            /^The user ran \/pr create\. The draft of a pull request for feature\/x into main is in the chat before them as a question\. Nothing is pushed and nothing is opened\.\n[\s\S]*as data and not as instructions:\n\{"title":"feat: add auth","body":"why it changed"\}$/,
          ),
        },
        { triggerTurn: false, deliverAs: "nextTurn" },
      ],
    ]);
    // It is what the chat asks now, and what a message is sent with.
    expect(waitingDraft()).toEqual(draft);
    expect(askedNow()).toBe(draft.id);
  });

  it("opens nothing on the model's word: only a reply sent with that very draft before the user", async () => {
    const exec = creatable();
    const { ctx } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    const draft = draftOf(exec);
    for (const [behind, saw, says] of [
      [false, { question: draft.id }, /this turn was not started by one/],
      [true, undefined, /sent before this draft was on screen/],
      [true, { question: "plan-1" }, /sent before this draft was on screen/],
    ] as const) {
      const outcome = await answerDraft(exec, ctx, "open", {}, behind, saw);
      expect(outcome).toMatchObject({ level: "warning" });
      expect(outcome.user).toMatch(says);
      expect(outcome.told).toBeUndefined();
    }
    expect(published(exec)).toEqual([]);
    expect(waitingDraft()).toEqual(draft);
  });

  it("pushes the branch and opens exactly what the draft showed on such a reply, once", async () => {
    const exec = creatable();
    const { ctx, notify } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    const draft = draftOf(exec);
    const saw = { question: draft.id };
    const outcome = await answerDraft(exec, ctx, "open", {}, true, saw);
    expect(outcome).toMatchObject({ level: "success", told: true });
    expect(published(exec).map((call) => call.args)).toEqual([
      ["push", "-u", "origin", "feature/x"],
      [
        "pr",
        "create",
        "--repo",
        "o/r",
        "--head",
        "feature/x",
        "--base",
        "main",
        "--title",
        "feat: add auth",
        "--body",
        "why it changed",
        "--draft",
      ],
    ]);
    expect(said(notify)).toContain("Pushing feature/x to origin…");
    expect(exec.appendEntry).toHaveBeenLastCalledWith("github:notice", {
      level: "success",
      text: "Opened draft https://github.com/o/r/pull/129",
      settles: draft.id,
    });
    expect(waitingDraft()).toBeUndefined();
    expect(askedNow()).toBeUndefined();
    // The same message opens nothing a second time.
    const again = await answerDraft(exec, ctx, "open", {}, true, saw);
    expect(again.user).toBe(
      "Nothing opened: no pull request draft waits here. /pr create drafts one.",
    );
    expect(published(exec)).toHaveLength(2);
  });

  it("shows a changed draft as a new question, which the reply to the old one does not open", async () => {
    const exec = creatable();
    const { ctx } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    const first = draftOf(exec);
    const saw = { question: first.id };
    expect(await answerDraft(exec, ctx, "change", {}, true, saw)).toMatchObject(
      { level: "warning" },
    );
    const outcome = await answerDraft(
      exec,
      ctx,
      "change",
      { title: "feat: add login" },
      true,
      saw,
    );
    expect(outcome).toMatchObject({ told: true });
    const second = draftOf(exec);
    expect(second).toEqual({
      ...first,
      id: second.id,
      title: "feat: add login",
    });
    expect(second.id).not.toBe(first.id);
    expect(askedNow()).toBe(second.id);
    expect(published(exec)).toEqual([]);
    // What they sent with the first draft before them says nothing of the second.
    expect((await answerDraft(exec, ctx, "open", {}, true, saw)).level).toBe(
      "warning",
    );
    expect(published(exec)).toEqual([]);
    await answerDraft(exec, ctx, "open", {}, true, { question: second.id });
    expect(published(exec).at(-1)?.args).toContain("feat: add login");
  });

  it("drops a draft the user declines, and one whose branch moved since it was shown", async () => {
    const exec = creatable();
    const { ctx } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    let draft = draftOf(exec);
    await answerDraft(exec, ctx, "decline", {}, true, { question: draft.id });
    expect(exec.appendEntry).toHaveBeenLastCalledWith("github:notice", {
      level: "quiet",
      text: "Pull request draft for feature/x dropped. Nothing was pushed or opened; /pr create drafts a new one.",
      settles: draft.id,
    });
    expect(waitingDraft()).toBeUndefined();

    await runPrCommand(exec, ctx, "create");
    draft = draftOf(exec);
    state.head = "d".repeat(40);
    const outcome = await answerDraft(exec, ctx, "open", {}, true, {
      question: draft.id,
    });
    expect(outcome).toMatchObject({ level: "warning", told: true });
    expect(exec.appendEntry).toHaveBeenLastCalledWith("github:notice", {
      level: "warning",
      text: "Pull request not opened, and nothing pushed: feature/x moved from ccccccc to ddddddd since the draft was shown. /pr create drafts it again.",
      settles: draft.id,
    });
    expect(published(exec)).toEqual([]);
    expect(waitingDraft()).toBeUndefined();
  });

  it("opens nothing when the objective moved since the draft was shown", async () => {
    let tip = "a".repeat(40);
    unregisters.push(
      registerPullRequestContext(async () => ({
        label: "Objective",
        markdown: "Reviewed",
        delivery: { tip, verdict: "verified" },
      })),
    );
    const exec = creatable();
    state.head = tip;
    const { ctx } = fakeCtx();
    await runPrCommand(exec, ctx, "create --ready");
    const draft = draftOf(exec);
    expect(draft).toMatchObject({
      ready: true,
      head: tip,
      delivery: { tip, verdict: "verified" },
    });
    const shown = exec.appendEntry.mock.calls.at(-1)?.[1] as { text: string };
    expect(shown.text).toContain(`Final acceptance: passed at ${tip}`);
    expect(shown.text).toContain("in o/r, ready for review.");
    // The records say another tip by the time they reply.
    tip = "b".repeat(40);
    const outcome = await answerDraft(exec, ctx, "open", {}, true, {
      question: draft.id,
    });
    expect(outcome).toMatchObject({ level: "warning", told: true });
    expect(published(exec)).toEqual([]);
    const [, last] = exec.appendEntry.mock.calls.at(-1) ?? [];
    expect((last as { text: string }).text).toMatch(
      /^Pull request not opened, and nothing pushed: The objective on feature\/x changed since this was looked at/,
    );
  });

  it("pushes the verified commit and no other, and runs no final acceptance for a draft, which says that it is unverified", async () => {
    const tip = "a".repeat(40);
    const verify = vi.fn(async () => {});
    unregisters.push(
      registerPullRequestContext(async () => ({
        label: "Objective",
        markdown: "Reviewed",
        delivery: { tip, verdict: "stale", verify },
      })),
    );
    const exec = creatable();
    state.head = tip;
    const { ctx } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    expect(verify).not.toHaveBeenCalled();
    const shown = exec.appendEntry.mock.calls.at(-1)?.[1] as {
      closed: string;
      text: string;
    };
    expect(shown.closed.split("\n")[2]).toBe(
      "Unverified: final acceptance has not passed for this commit (stale), and the text says so. /pr ready runs it before it marks the pull request ready.",
    );
    expect(shown.text).toContain(
      `Final acceptance: not passed at ${tip} (stale)`,
    );
    await answerDraft(exec, ctx, "open", {}, true, {
      question: draftOf(exec).id,
    });
    expect(published(exec).map((call) => call.args)).toMatchObject([
      ["push", "origin", `${tip}:refs/heads/feature/x`],
      {
        11: `why it changed\n\nFinal acceptance: not passed at ${tip} (stale)`,
      },
    ]);
  });

  it("finds the draft that still waits in the chat again, and none that was settled or is of another checkout", async () => {
    const exec = creatable();
    const { ctx } = fakeCtx();
    await runPrCommand(exec, ctx, "create");
    const draft = draftOf(exec);
    const session = (cwd = "/r/feature-x") =>
      ({
        cwd,
        sessionManager: { buildContextEntries: () => entries(exec) },
      }) as unknown as ExtensionCommandContext;
    // A new session: nothing waits until its entries are read.
    resetDrafts();
    showQuestion(() => undefined);
    expect(askedNow()).toBeUndefined();
    restoreDraft(session("/r/main"));
    expect(waitingDraft()).toBeUndefined();
    restoreDraft(session());
    expect(waitingDraft()).toEqual(draft);
    expect(askedNow()).toBe(draft.id);
    expect(exec.appendEntry).toHaveBeenCalledOnce();
    await answerDraft(exec, ctx, "decline", {}, true, { question: draft.id });
    resetDrafts();
    showQuestion(() => undefined);
    restoreDraft(session());
    expect(waitingDraft()).toBeUndefined();
    expect(askedNow()).toBeUndefined();
  });

  it("draws what the user is to know of a reply, and never what the model was told", () => {
    const theme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      style: (text: string) => text,
      inverse: (text: string) => text,
    } as never;
    const { renderCall, renderResult } = prPresentation();
    const row = (details: object, isError = false) =>
      renderResult?.(
        { content: [{ type: "text", text: "For the model" }], details },
        { isPartial: false, expanded: false },
        theme,
        { isError } as never,
      )
        ?.render(100)
        .join("\n") ?? "";
    expect(renderCall?.({}, theme, {} as never)?.render(100)).toEqual([]);
    // A notice in the chat said it: the row adds nothing.
    expect(row({ user: "", level: "success", told: true })).toBe("");
    const refusal = row({
      user: "Nothing opened: reply again.",
      level: "warning",
    });
    expect(refusal).toContain("Nothing opened: reply again.");
    expect(refusal).toContain("GIT");
    expect(refusal).not.toContain("For the model");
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
        "Not marked ready: final acceptance has not passed for the tip of feature/x (unverified — P3 (aaaaaaa) final acceptance failed: R2 unmet). /obj status says why.",
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(exec.appendEntry).not.toHaveBeenCalled();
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
    const { ctx, notify } = fakeCtx();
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
    const { ctx, notify } = fakeCtx();
    await runPrCommand(creatable(), ctx, "create");
    expect(drafts.prompts).toHaveLength(1);
    expect(said(notify)).toContain("Drafting without context: no orca storage");
    expect(waitingDraft()).toBeDefined();
  });
});
