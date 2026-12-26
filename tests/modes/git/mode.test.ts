import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  enterRoom,
  leaveRoom,
  type ModeContext,
  type Room,
} from "../../../src/core/modal/api.ts";
import type { WorktreeSnapshot } from "../../../src/core/worktree/api.ts";
import {
  createGitMode,
  type GitModeHost,
  type GitPanel,
  type PullRequestIndex,
} from "../../../src/modes/git/mode.ts";
import { detail, index, pullRequest } from "./fixture.ts";

const theme = {
  fg: (_: string, text: string) => text,
  bold: (text: string) => text,
  bg: (_role: string, text: string) => text,
  style: (text: string) => text,
} as unknown as Theme;
const entry = (name: string) => ({
  path: `/r/${name}`,
  name,
  head: "abc",
  branch: name,
  locked: false,
  lockedReason: undefined,
});
const snapshot: WorktreeSnapshot = {
  root: "/r",
  commonDir: "/r/.bare",
  active: "/r/feature-x",
  default: "/r/main",
  scratch: [],
  entries: [entry("main"), entry("feature-x")],
};
const panel: GitPanel = {
  snapshot,
  status: [" M a.ts", "?? b.ts"],
  log: ["abc1234 feat: one"],
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
function deferred() {
  let resolve!: (panel: GitPanel) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<GitPanel>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function setup(prs: PullRequestIndex | undefined = undefined) {
  const dispatch = vi.fn();
  const readPanel = vi.fn(async () => panel);
  const readPullRequests = vi.fn(async (_opts?: { force?: boolean }) => prs);
  /** Every signal handed to `readDetail`, for the abort assertions. */
  const signals: AbortSignal[] = [];
  const readDetail = vi.fn(async (number: number, signal: AbortSignal) => {
    signals.push(signal);
    return detail({ number });
  });
  let host: GitModeHost = { dispatch, readPanel, readPullRequests, readDetail };
  const def = createGitMode(() => host);
  const notify = vi.fn();
  const input = vi.fn(async () => " topic/new ");
  const mode: ModeContext = {
    ctx: {
      cwd: "/r/feature-x",
      ui: { notify, input },
    } as unknown as ExtensionContext,
    switchTo: vi.fn(() => def.onExit?.(mode)),
    passthrough: vi.fn(),
    requestRender: vi.fn(),
    target: { deliver: vi.fn() },
    autocomplete: undefined,
  };
  /** A key that comes before the frame its predecessor asked for. */
  const fast = (key: string) => def.handleInput(key, mode);
  /** The screen at 100×40, its blank fill rows trimmed away. */
  const render = () =>
    def.renderScreen?.(100, 40, theme).join("\n").trimEnd() ?? "";
  /** A key of somebody who saw the screen: a frame is drawn before it. */
  const send = (key: string) => {
    render();
    fast(key);
  };
  const enter = async () => {
    def.onEnter?.(mode);
    await flush();
  };
  return {
    def,
    mode,
    send,
    fast,
    render,
    enter,
    dispatch,
    readPanel,
    readPullRequests,
    readDetail,
    signals,
    notify,
    input,
    replaceHost: () => {
      host = { dispatch, readPanel, readPullRequests, readDetail };
    },
  };
}
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/git-host")
  ];
});

describe("git focus and actions", () => {
  it("opens unfocused, ignores navigation and row actions, and w selects active", async () => {
    const t = setup();
    expect(t.def.entryKey).toBe("g");
    await t.enter();
    for (const key of [
      "j",
      "k",
      "\x1b[A",
      "\x1b[B",
      "\r",
      "d",
      "x",
      "m",
      "s",
      "l",
      "o",
    ])
      t.send(key);
    expect(t.render()).not.toContain("›");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("w");
    expect(t.render()).toContain("› feature-x");
    t.send("j");
    expect(t.render()).toContain("› main");
    t.send("j");
    expect(t.render()).toContain("› feature-x");
    t.send("\x1b[B");
    expect(t.render()).toContain("› main");
    t.send("\x1b[A");
    expect(t.render()).toContain("› feature-x");
    t.send("k");
    expect(t.render()).toContain("› main");
    expect(t.render()).toContain("Status");
    expect(t.render()).toContain("Log");
    expect(t.readPanel).toHaveBeenCalledTimes(1);
    expect(t.readPanel).toHaveBeenCalledWith("/r/feature-x", false);
  });

  it("clears focus on Escape, lets the second escape leave, and reopens unfocused", async () => {
    const t = setup();
    await t.enter();
    t.send("w");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).not.toContain("›");
    t.send("d");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    t.send("w");
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(t.render()).not.toContain("›");
  });

  it("dispatches each row action only after selection and returns to normal", async () => {
    for (const [key, command] of [
      ["\r", "/git worktree switch main"],
      ["d", "/git worktree default main"],
      ["x", "/git worktree remove main"],
    ] as const) {
      const t = setup();
      await t.enter();
      t.send(key);
      expect(t.dispatch).not.toHaveBeenCalled();
      t.send("w");
      t.send("k");
      t.send(key);
      expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(command);
      expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    }
  });

  it("keeps add and commit available without a selection", async () => {
    const t = setup();
    await t.enter();
    t.send("c");
    expect(t.dispatch).toHaveBeenCalledWith("/git commit");
    await t.enter();
    t.send("a");
    await flush();
    expect(t.input).toHaveBeenCalledWith("Add worktree", "branch name");
    expect(t.dispatch).toHaveBeenCalledWith("/git worktree add topic/new");
    expect(t.mode.switchTo).toHaveBeenCalledTimes(2);
  });

  it("selects the first row at a bare root only after w, and handles an empty list", async () => {
    const t = setup();
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: { ...snapshot, active: undefined },
    });
    await t.enter();
    expect(t.render()).not.toContain("›");
    t.send("w");
    expect(t.render()).toContain("› main");
    // Merging is git's own: the key of before does nothing.
    t.send("m");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: { ...snapshot, entries: [] },
    });
    await t.enter();
    t.send("w");
    t.send("j");
    t.send("k");
    t.send("d");
    expect(t.render()).not.toContain("›");
    expect(t.dispatch).not.toHaveBeenCalled();
  });
});

describe("a key acts only on what a frame drew", () => {
  it("acts on no worktree the cursor moved to since the last frame", async () => {
    for (const key of ["\r", "d", "x"]) {
      const t = setup();
      await t.enter();
      t.send("w");
      // The frame has feature-x selected: the next two keys come before another.
      expect(t.render()).toContain("› feature-x");
      t.fast("j");
      t.fast(key);
      expect(t.dispatch).not.toHaveBeenCalled();
      expect(t.render()).toContain("› main");
      t.fast(key);
      expect(t.dispatch).toHaveBeenCalledTimes(1);
      expect(t.dispatch.mock.calls[0]?.[0]).toContain(" main");
    }
  });

  it("opens and reviews no pull request the cursor moved to since the last frame", async () => {
    const second = { ...pullRequest, number: 7, branch: "main" };
    const t = setup({ prs: [pullRequest, second], ahead: new Map() });
    await t.enter();
    await flush();
    const shown = () => stripTerminalSequences(t.render());
    t.send("\t");
    expect(shown()).toContain(`› #${pullRequest.number}`);
    t.fast("j");
    for (const key of ["\r", "o", "v"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    expect(shown()).toContain("› #7");
    t.fast("o");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git pr #7 web");
  });

  it("acts on nothing before the first frame", async () => {
    const t = setup(index());
    await t.enter();
    for (const key of ["w", "\r", "x", "o", "v"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
  });
});

describe("refresh and lifecycle", () => {
  it("preserves an unfocused view and a focused selection by path after reorder", async () => {
    const t = setup();
    await t.enter();
    t.send("r");
    await flush();
    expect(t.render()).not.toContain("›");
    t.send("w");
    t.send("k");
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: { ...snapshot, entries: [...snapshot.entries].reverse() },
    });
    t.send("r");
    await flush();
    expect(t.render()).toContain("› main");
    t.send("d");
    expect(t.dispatch).toHaveBeenCalledWith("/git worktree default main");
  });

  it.each(["k", "w"])(
    "clears a vanished selection until explicit %s",
    async (key) => {
      const t = setup();
      await t.enter();
      t.send("w");
      t.readPanel.mockResolvedValue({
        ...panel,
        snapshot: { ...snapshot, entries: [entry("main"), entry("other")] },
      });
      t.send("r");
      await flush();
      expect(t.render()).not.toContain("›");
      for (const action of ["\r", "d", "x", "m"]) t.send(action);
      expect(t.dispatch).not.toHaveBeenCalled();
      t.send(key);
      expect(t.render()).toContain(key === "k" ? "› other" : "› main");
    },
  );

  it("ignores navigation while loading and a pending read respects Escape", async () => {
    const t = setup();
    await t.enter();
    t.send("w");
    const pending = deferred();
    t.readPanel.mockReturnValueOnce(pending.promise);
    t.send("r");
    t.send("j");
    t.send("k");
    t.send("d");
    expect(t.dispatch).not.toHaveBeenCalled();
    // Navigation while unavailable left the selection where it was.
    const again = deferred();
    t.readPanel.mockReturnValueOnce(again.promise);
    pending.resolve(panel);
    await flush();
    expect(t.render()).toContain("› feature-x");
    t.send("r");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    again.resolve(panel);
    await flush();
    expect(t.render()).not.toContain("›");
  });

  for (const event of ["refresh", "exit", "reentry", "session"] as const) {
    it.each(["success", "failure"])(
      `ignores stale %s after ${event}`,
      async (outcome) => {
        const t = setup();
        const old = deferred();
        t.readPanel.mockReturnValueOnce(old.promise);
        t.def.onEnter?.(t.mode);
        if (event === "refresh") {
          t.send("r");
          await flush();
        }
        if (event === "exit" || event === "reentry") t.def.onExit?.(t.mode);
        if (event === "session") {
          t.def.reset();
          t.replaceHost();
        }
        if (event === "reentry" || event === "session") await t.enter();
        const before = t.render();
        if (outcome === "success")
          old.resolve({ ...panel, status: ["?? stale.txt"] });
        else old.reject(new Error("stale failure"));
        await flush();
        expect(t.render()).toBe(before);
        expect(t.notify).not.toHaveBeenCalled();
        expect(t.mode.switchTo).not.toHaveBeenCalled();
      },
    );
  }

  it("ignores an old read even if only the live host was replaced", async () => {
    const t = setup();
    const old = deferred();
    t.readPanel.mockReturnValueOnce(old.promise);
    t.def.onEnter?.(t.mode);
    t.replaceHost();
    old.reject(new Error("old host"));
    await flush();
    expect(t.notify).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });

  it("reports a current failure and leaves the mode", async () => {
    const t = setup();
    t.readPanel.mockRejectedValue(new Error("boom"));
    await t.enter();
    expect(t.notify).toHaveBeenCalledWith("boom", "error");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
  });
});

describe("pull requests", () => {
  /** #128 on `feature-x`, whose branch this file names after the worktree. */
  const prIndex = () => index(0, { branch: "feature-x" });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** Lets host promises and zero-delay timers settle without the debounce. */
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(0);
    // The index follows the panel through two promise hops; drain them.
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const open = async (t: ReturnType<typeof setup>) => {
    t.def.onEnter?.(t.mode);
    await settle();
  };
  const row = (t: ReturnType<typeof setup>, name: string) =>
    t.def
      .renderScreen?.(100, 40, theme)
      .map(stripTerminalSequences)
      .find((line) => line.includes(` ${name}`)) ?? "";

  it("lists the index under the worktrees once it lands, and again on p", async () => {
    const t = setup(prIndex());
    await open(t);
    expect(row(t, "#128")).toContain("#128  ✓  approved  feature-x");
    expect(row(t, "feature-x *")).not.toContain("#");
    expect(t.readPullRequests).toHaveBeenCalledExactlyOnceWith({
      force: false,
    });
    t.send("p");
    expect(t.readPullRequests).toHaveBeenLastCalledWith({ force: true });
    await settle();
    expect(row(t, "#128")).toContain("feature-x");
  });

  it("moves between the lists on tab, and opens the selected pull request on Enter", async () => {
    const t = setup({
      prs: [
        { ...index().prs[0], number: 9, branch: "someone/else" },
        ...prIndex().prs,
      ] as PullRequestIndex["prs"],
      ahead: new Map([[128, 0]]),
    });
    await open(t);
    // Tab lands on the pull request the active checkout already pointed at.
    t.send("\t");
    expect(row(t, "#128")).toContain("› #128");
    expect(row(t, "feature-x *")).not.toContain("›");
    t.send("k");
    expect(row(t, "#9")).toContain("› #9");
    // Worktree verbs mean nothing here.
    t.send("x");
    expect(t.dispatch).not.toHaveBeenCalled();
    // Tab back selects the worktree on the pull request's branch, else active.
    t.send("j");
    t.send("\t");
    expect(row(t, "feature-x *")).toContain("›");
    expect(row(t, "#128")).not.toContain("›");
    t.send("\t");
    t.send("k");
    t.send("\r");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git pr #9 web");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
  });

  it("reviews the selected pull request, checked out or not, and Escape clears the focus", async () => {
    const t = setup(index(0, { number: 9, branch: "someone/else" }));
    await open(t);
    t.send("v");
    expect(t.def.screens.depth).toBe(1);
    t.send("\t");
    t.send("v");
    await settle();
    expect(t.def.screens.depth).toBe(2);
    expect(t.readDetail.mock.calls.at(-1)?.[0]).toBe(9);
    expect(t.render()).toContain("#9 feat: add auth");
    t.def.onEscape?.(t.mode);
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(row(t, "#9")).not.toContain("›");
  });

  it("stays exactly as it was when GitHub is unavailable", async () => {
    const t = setup(undefined);
    await open(t);
    await vi.advanceTimersByTimeAsync(500);
    expect(t.render()).not.toContain("#");
    expect(t.render()).toContain("Log");
    expect(t.readDetail).not.toHaveBeenCalled();
    expect(t.notify).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
    // With nothing to list, tab takes no focus and Enter does nothing.
    t.send("\t");
    t.send("\r");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it.each(["empty", "throwing"])(
    "clears stale cells when a refresh comes back %s",
    async (outcome) => {
      const t = setup(prIndex());
      await open(t);
      t.send("\t");
      expect(row(t, "#128")).toContain("› #128");
      // GitHub went away between refreshes: the panel must fall back to what
      // it renders without the feature, not keep last minute's columns beside
      // this minute's local rows.
      if (outcome === "empty")
        t.readPullRequests.mockResolvedValueOnce(undefined);
      else
        t.readPullRequests.mockRejectedValueOnce(new Error("connection reset"));
      t.send("p");
      await settle();
      expect(t.render()).not.toContain("#128");
      expect(t.render()).not.toContain("Pull requests");
      // The focus went with the list: Escape leaves rather than clearing it.
      expect(t.def.onEscape?.(t.mode)).toBe(false);
      expect(t.notify).not.toHaveBeenCalled();
    },
  );

  it("lets only the newest of two index loads land", async () => {
    const t = setup(prIndex());
    await open(t);
    const release: Array<(value: PullRequestIndex | undefined) => void> = [];
    t.readPullRequests.mockImplementation(
      () =>
        new Promise((resolve) => {
          release.push(resolve);
        }),
    );
    t.send("p");
    t.send("p");
    release[1]?.(prIndex());
    await settle();
    release[0]?.(undefined);
    await settle();
    // The stale `undefined` must not wipe the newer index.
    expect(row(t, "#128")).toContain("feature-x");
  });

  it("fires nothing after the mode is left mid-read", async () => {
    const t = setup(prIndex());
    const pending = deferred();
    t.readPanel.mockReturnValueOnce(pending.promise);
    t.def.onEnter?.(t.mode);
    await settle();
    t.send("c");
    const renders = (t.mode.requestRender as ReturnType<typeof vi.fn>).mock
      .calls.length;
    pending.resolve(panel);
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.readPullRequests).not.toHaveBeenCalled();
    expect(t.readDetail).not.toHaveBeenCalled();
    expect(
      (t.mode.requestRender as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(renders);
  });

  it("warms the active checkout's pull request only once the cursor settles", async () => {
    const t = setup(prIndex());
    await open(t);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.readDetail).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(t.readDetail).toHaveBeenCalledTimes(1);
    expect(t.readDetail.mock.calls[0]?.[0]).toBe(128);
    // Selecting the same row warms nothing new; six keypresses over two rows
    // cost one warm, not six: only the row the cursor came to rest on is
    // fetched, and it is the one whose detail was dropped on leaving it.
    t.send("w");
    for (let i = 0; i < 6; i++) t.send(i % 2 === 0 ? "j" : "k");
    await vi.advanceTimersByTimeAsync(100);
    expect(t.readDetail).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(t.readDetail).toHaveBeenCalledTimes(2);
  });

  it("aborts a warm the cursor moved off, and a reset cancels a pending one", async () => {
    const t = setup(prIndex());
    t.readDetail.mockImplementation(
      (number, signal) =>
        new Promise((resolve) => {
          t.signals.push(signal);
          setTimeout(() => resolve(detail({ number })), 1000);
        }),
    );
    await open(t);
    await vi.advanceTimersByTimeAsync(250);
    expect(t.signals).toHaveLength(1);
    expect(t.signals[0]?.aborted).toBe(false);
    // Onto `main`, which has no pull request: the in-flight fetch is not
    // merely ignored, it is cancelled through `ExecOptions.signal`.
    t.send("w");
    t.send("j");
    expect(t.signals[0]?.aborted).toBe(true);
    t.send("k");
    await vi.advanceTimersByTimeAsync(100);
    t.def.reset();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.signals).toHaveLength(1);
  });

  it("v pushes the review and fetches it at once, Escape pops it, and the next visit starts over", async () => {
    const t = setup(prIndex());
    await open(t);
    expect(t.render()).toContain("Log");
    // The review fetches as soon as it opens, without the cursor debounce.
    expect(t.readDetail).not.toHaveBeenCalled();
    t.send("v");
    expect(t.readDetail).toHaveBeenCalledTimes(1);
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("loading…");
    await settle();
    const review = t.render();
    expect(review).toContain("Pull request");
    expect(review).toContain("src/auth.ts");
    expect(review).not.toContain("Log");
    expect(review).not.toContain("Worktrees");
    t.send("A");
    expect(t.render()).toContain("Pull request");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Log");
    // Unfocused, the subject is the active checkout.
    t.send("o");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git pr #128 web");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    await open(t);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Log");
  });

  it("opens the review for the selection only when it has a pull request", async () => {
    const t = setup(prIndex());
    await open(t);
    t.send("w");
    t.send("j");
    expect(t.render()).toContain("› main");
    t.send("v");
    expect(t.def.screens.depth).toBe(1);
    t.send("o");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("k");
    t.send("v");
    expect(t.def.screens.depth).toBe(2);
    await settle();
    expect(t.render()).toContain("src/auth.ts");
    // Escape pops the review; the selection is still there underneath.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("› feature-x");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });
});

describe("the git screen inside an objective", () => {
  afterEach(() => leaveRoom());

  it("reads the objective's worktree, and has the objective run what it asks for", async () => {
    enterRoom({ id: "o", place: { cwd: "/r/feature-o" } } as Room);
    const t = setup();
    await t.enter();
    expect(t.readPanel).toHaveBeenCalledWith("/r/feature-o", true);
    t.send("c");
    await t.enter();
    t.send("a");
    expect(vi.mocked(t.mode.target.deliver).mock.calls).toEqual([
      ["/git commit"],
      ["/git worktree add"],
    ]);
    // Nothing reaches the hub, and no dialog opens for what will be refused.
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.input).not.toHaveBeenCalled();
  });
});
