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
import { detail, index, pullRequest, thread } from "./fixture.ts";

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
/** The same with the active worktree as the default one: `main` is one that can go. */
const loose: GitPanel = {
  ...panel,
  snapshot: { ...snapshot, default: "/r/feature-x" },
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
  /** The screen at 100×40. */
  const render = (width = 100, height = 40) =>
    def.renderScreen?.(width, height, theme).join("\n") ?? "";
  /** Its last row: the keys. */
  const hint = () =>
    (def.renderScreen?.(160, 40, theme).at(-1) ?? "")
      .replace(/\s+/g, " ")
      .trim();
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
    hint,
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
  it("opens with the cursor on the active worktree, moves it with the keys every list has, and stops at the ends", async () => {
    const t = setup();
    expect(t.def.entryKey).toBe("g");
    await t.enter();
    expect(t.render()).toContain("› feature-x *");
    t.send("k");
    expect(t.render()).toContain("› main");
    // A list stops at its ends: it does not wrap.
    t.send("k");
    expect(t.render()).toContain("› main");
    t.send("j");
    expect(t.render()).toContain("› feature-x");
    t.send("j");
    expect(t.render()).toContain("› feature-x");
    t.send("\x1b[A");
    expect(t.render()).toContain("› main");
    t.send("\x1b[B");
    expect(t.render()).toContain("› feature-x");
    t.send("\x1b[H");
    expect(t.render()).toContain("› main");
    t.send("G");
    expect(t.render()).toContain("› feature-x");
    t.send("\x15");
    expect(t.render()).toContain("› main");
    t.send("\x04");
    expect(t.render()).toContain("› feature-x");
    // Pi's own scroll keys and the wheel move it too: the chat beneath never scrolls.
    const scroll = t.def.scroller?.();
    scroll?.({ pages: -1 });
    expect(t.render()).toContain("› main");
    scroll?.("end");
    expect(t.render()).toContain("› feature-x");
    scroll?.({ rows: -1 }, { x: 3, y: 1 });
    expect(t.render()).toContain("› main");
    // Over the status or the log the wheel moves nothing.
    scroll?.({ rows: 1 }, { x: 3, y: 20 });
    expect(t.render()).toContain("› main");
    expect(t.render()).toContain("Status of feature-x · 2 changed");
    expect(t.render()).toContain("Log of feature-x");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.readPanel).toHaveBeenCalledTimes(1);
    expect(t.readPanel).toHaveBeenCalledWith("/r/feature-x", false);
  });

  it("closes on Escape from the overview: no step only clears a highlight, and a visit starts on the active worktree again", async () => {
    const t = setup();
    await t.enter();
    t.send("k");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(t.render()).toContain("› feature-x *");
  });

  it("dispatches each row action for the selected worktree and returns to normal", async () => {
    for (const [key, command] of [
      ["\r", "/git worktree switch main"],
      ["d", "/git worktree default main"],
      ["X", "/git worktree remove main"],
    ] as const) {
      const t = setup();
      t.readPanel.mockResolvedValue(loose);
      await t.enter();
      t.send("k");
      t.send(key);
      expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(command);
      expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    }
  });

  it("offers and does nothing that the command would only refuse", async () => {
    // The default worktree is never removed.
    const t = setup();
    await t.enter();
    t.send("k");
    expect(t.hint()).toBe(
      "enter switch · c commit · + add · d default ? keys · esc close",
    );
    t.send("X");
    expect(t.dispatch).not.toHaveBeenCalled();
    // Nor a locked one.
    const stuck = setup();
    stuck.readPanel.mockResolvedValue({
      ...loose,
      snapshot: {
        ...snapshot,
        default: "/r/feature-x",
        entries: [
          { ...entry("main"), locked: true, branch: undefined },
          entry("feature-x"),
        ],
      },
    });
    await stuck.enter();
    stuck.send("k");
    expect(stuck.hint()).toBe(
      "enter switch · c commit · + add · d default ? keys · esc close",
    );
    for (const key of ["X", "m"]) stuck.send(key);
    expect(stuck.dispatch).not.toHaveBeenCalled();
  });

  it("keeps both lists where both fit, whichever has the focus: tab finds the way back", async () => {
    const many = index();
    const three = {
      ...many,
      prs: [1, 2, 3].map((number) => ({ ...pullRequest, number })),
    };
    const t = setup(three);
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: { ...snapshot, entries: [entry("feature-x")] },
    });
    await t.enter();
    await flush();
    const boxes = () =>
      t
        .render(80, 7)
        .split("\n")
        .filter((row) => row.startsWith("┌")).length;
    expect(boxes()).toBe(2);
    expect(t.render(80, 7).split("\n").at(-1)).toContain("tab pull requests");
    t.fast("\t");
    expect(boxes()).toBe(2);
    expect(t.render(80, 7)).toMatch(/│ › \S*#1\S* /);
    expect(t.render(160, 7).split("\n").at(-1)).toContain("tab worktrees");
    t.fast("\t");
    expect(t.render(80, 7)).toContain("│ › feature-x");
  });

  it("acts on no row too narrow to say which it is, and offers on one row what its keys do there", async () => {
    const t = setup(index());
    await t.enter();
    await flush();
    t.send("\t");
    // Six columns: the cursor and `#`, no number.
    t.render(6, 12);
    for (const key of ["b", "\r", "v"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    t.render(10, 12);
    t.fast("\r");
    expect(t.def.screens.depth).toBe(2);
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    // One row, the keys': no list is drawn, and nothing of them is offered.
    const row = t.render(120, 1);
    expect(row).toMatch(/^ +\? keys · esc close $/);
    for (const key of ["c", "+"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.input).not.toHaveBeenCalled();
  });

  it("offers the browser only where the command opens it: not on a detached HEAD, nor at the bare root", async () => {
    for (const snap of [
      {
        ...snapshot,
        entries: [entry("main"), { ...entry("feature-x"), branch: undefined }],
      },
      { ...snapshot, active: undefined },
    ]) {
      const t = setup(index());
      t.readPanel.mockResolvedValue({ ...panel, snapshot: snap });
      await t.enter();
      await flush();
      t.send("\t");
      // Nor a commit where no worktree is active to commit in.
      expect(t.hint()).toBe(
        snap.active === undefined
          ? "enter review · + add · tab worktrees ? keys · esc close"
          : "enter review · c commit · + add · tab worktrees ? keys · esc close",
      );
      t.send("c");
      if (snap.active === undefined) expect(t.dispatch).not.toHaveBeenCalled();
      else {
        expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git commit");
        t.dispatch.mockClear();
        await t.enter();
        await flush();
        t.send("\t");
      }
      t.send("b");
      expect(t.dispatch).not.toHaveBeenCalled();
      t.send("\r");
      await flush();
      expect(t.render()).toContain("┌ #128");
      expect(t.hint()).not.toContain("browser");
      t.send("b");
      expect(t.dispatch).not.toHaveBeenCalled();
    }
  });

  it("has no key that was retired: x removes nothing, w and p do nothing", async () => {
    const t = setup(index());
    await t.enter();
    await flush();
    t.send("k");
    const before = t.render();
    for (const key of ["x", "w", "p", "s", "l"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.render()).toBe(before);
    expect(t.readPullRequests).toHaveBeenCalledTimes(1);
    expect(t.readPanel).toHaveBeenCalledTimes(1);
  });

  it("offers on the last row what the keys do for the selected row, and does no more than it offers", async () => {
    const t = setup();
    await t.enter();
    // The active worktree: nothing to switch to or to remove.
    expect(t.hint()).toBe("c commit · + add · d default ? keys · esc close");
    t.readPanel.mockResolvedValue(loose);
    t.send("r");
    await flush();
    t.send("k");
    expect(t.hint()).toBe(
      "enter switch · c commit · + add · d default · X remove ? keys · esc close",
    );
  });

  it("keeps add and commit available whatever is selected", async () => {
    const t = setup();
    await t.enter();
    t.send("c");
    expect(t.dispatch).toHaveBeenCalledWith("/git commit");
    await t.enter();
    t.send("+");
    await flush();
    expect(t.input).toHaveBeenCalledWith("Add worktree", "branch name");
    expect(t.dispatch).toHaveBeenCalledWith("/git worktree add topic/new");
    expect(t.mode.switchTo).toHaveBeenCalledTimes(2);
  });

  it("selects the first row at a bare root, and handles an empty list", async () => {
    const t = setup();
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: { ...snapshot, active: undefined },
    });
    await t.enter();
    expect(t.render()).toContain("› main");
    // Merging is git's own: the key of before does nothing.
    t.send("j");
    expect(t.hint()).not.toContain("merge");
    t.send("m");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: { ...snapshot, entries: [] },
    });
    await t.enter();
    expect(t.render()).toContain("No worktrees.");
    for (const key of ["j", "k", "d", "\r", "X", "m", "v"]) t.send(key);
    expect(t.render()).not.toContain("›");
    expect(t.dispatch).not.toHaveBeenCalled();
  });

  it("shows its keys on ?, every group of them, and Escape is back at the lists", async () => {
    const t = setup(index());
    await t.enter();
    await flush();
    t.send("?");
    const keys = t.render(120, 40);
    expect(keys).toContain("┌ Git · keys ─");
    for (const text of [
      "A worktree",
      "switch to it",
      "review its pull request here",
      "make it the default",
      "X      remove it",
      "A pull request",
      "enter  v  review it here",
      "open it in the browser",
      "The repository",
      "commit what is changed in the active worktree",
      "add a worktree",
    ])
      expect(keys).toContain(text);
    // tab is one of the keys of every mode: it is listed once.
    expect(keys.match(/tab {2}shift\+tab/g)).toHaveLength(1);
    // No key acts from there.
    for (const key of ["c", "d", "X", "\r"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    // Nor on a row before the lists are drawn again: the last frame was the keys.
    for (const key of ["d", "X", "\r", "m"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.render()).toContain("┌ Worktrees · 2");
  });
});

describe("a key acts only on what a frame drew", () => {
  it("acts on no worktree the cursor moved to since the last frame", async () => {
    for (const key of ["\r", "d", "X"]) {
      const t = setup();
      t.readPanel.mockResolvedValue(loose);
      await t.enter();
      // The frame has feature-x selected: the next two keys come before another.
      expect(t.render()).toContain("› feature-x");
      t.fast("k");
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
    for (const key of ["\r", "b", "v"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    expect(shown()).toContain("› #7");
    t.fast("b");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git pr #7 web");
  });

  it("acts on nothing before the first frame, nor on a row a frame had no room for", async () => {
    const t = setup(index());
    await t.enter();
    for (const key of ["k", "\r", "X", "b", "v", "d", "m"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    // Two rows: the keys, and no row of any list.
    t.render();
    t.fast("k");
    t.render(100, 2);
    for (const key of ["\r", "X", "d", "m"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("d");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/git worktree default main",
    );
  });

  it("does not take the keys into a list that is not on screen", async () => {
    const t = setup(index());
    await t.enter();
    await flush();
    // Four rows have the worktrees and the keys, and no pull request.
    const small = stripTerminalSequences(t.render(100, 4));
    expect(small).not.toContain("Pull requests");
    t.fast("\t");
    for (const key of ["\r", "b", "v"]) t.fast(key);
    expect(t.def.screens.depth).toBe(1);
    expect(t.dispatch).not.toHaveBeenCalled();
    // The keys are still in the worktrees.
    expect(t.hint()).toContain("tab pull requests");
    t.send("d");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/git worktree default feature-x",
    );
  });

  it("switches to and removes no worktree that is the active one", async () => {
    const t = setup();
    await t.enter();
    expect(t.render()).toContain("› feature-x *");
    for (const key of ["\r", "m", "X"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });
});

describe("refresh and lifecycle", () => {
  it("keeps the selection by path after a reorder", async () => {
    const t = setup();
    await t.enter();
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

  it("puts a vanished selection back on the active worktree, where a frame must show it before a key acts", async () => {
    const t = setup();
    await t.enter();
    t.send("k");
    expect(t.render()).toContain("› main");
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: {
        ...snapshot,
        active: "/r/other",
        entries: [entry("other"), entry("feature-x")],
      },
    });
    t.send("r");
    await flush();
    // The cursor is on another row than the last frame drew: no key acts yet.
    for (const action of ["\r", "d", "X", "m"]) t.fast(action);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.render()).toContain("› other *");
    t.send("d");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/git worktree default other",
    );
  });

  it("ignores navigation and actions while it reads again", async () => {
    const t = setup();
    await t.enter();
    const pending = deferred();
    t.readPanel.mockReturnValueOnce(pending.promise);
    t.send("r");
    expect(t.render()).toContain("Reading the worktrees…");
    for (const key of ["j", "k", "d", "X", "c", "+", "\r"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.input).not.toHaveBeenCalled();
    pending.resolve(panel);
    await flush();
    // It is read, and not drawn yet: the frame on screen offered no key.
    for (const key of ["c", "+", "d", "X"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.input).not.toHaveBeenCalled();
    // Navigation while unavailable left the selection where it was.
    expect(t.render()).toContain("› feature-x");
    t.fast("c");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git commit");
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
    expect(t.render()).not.toContain("old host");
  });

  it("says a failed read in its box and stays, and r reads again", async () => {
    const t = setup();
    t.readPanel.mockRejectedValueOnce(new Error("boom"));
    await t.enter();
    expect(t.render()).toContain("The repository could not be read: boom");
    expect(t.render()).toContain("r reads it again");
    // Nothing closes by itself, and no toast says it a second time.
    expect(t.notify).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
    for (const key of ["c", "+", "d", "\r", "X"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.input).not.toHaveBeenCalled();
    t.send("r");
    await flush();
    expect(t.render()).toContain("› feature-x *");
    expect(t.render()).not.toContain("boom");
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

  it("lists the index under the worktrees once it lands, and r asks GitHub again", async () => {
    const t = setup(prIndex());
    await open(t);
    expect(row(t, "#128")).toContain(
      "#128  ✓ approved  feature-x  feat: add auth",
    );
    expect(row(t, "feature-x *")).not.toContain("#");
    expect(t.readPullRequests).toHaveBeenCalledExactlyOnceWith({
      force: false,
    });
    // One key reads everything again: the repository, and GitHub past its cache.
    t.send("r");
    await settle();
    expect(t.readPanel).toHaveBeenCalledTimes(2);
    expect(t.readPullRequests).toHaveBeenLastCalledWith({ force: true });
    expect(row(t, "#128")).toContain("feature-x");
  });

  it("moves between the lists on tab and shift+tab, each keeping its place, and reviews the selected pull request on Enter", async () => {
    const t = setup({
      prs: [
        { ...index().prs[0], number: 9, branch: "someone/else" },
        ...prIndex().prs,
      ] as PullRequestIndex["prs"],
      ahead: new Map([[128, 0]]),
    });
    await open(t);
    // Both lists show where their cursor is; the keys work in the worktrees.
    expect(row(t, "feature-x *")).toContain("› feature-x");
    expect(row(t, "#9")).toContain("› #9");
    expect(t.hint()).toContain("tab pull requests");
    t.send("\t");
    expect(t.hint()).toBe(
      "enter review · b open in the browser · c commit · + add · tab worktrees ? keys · esc close",
    );
    t.send("j");
    expect(row(t, "#128")).toContain("› #128");
    t.send("j");
    expect(row(t, "#128")).toContain("› #128");
    // Worktree verbs mean nothing here.
    for (const key of ["X", "d", "m"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    // Back, and the worktrees' cursor is where it was; so is this one.
    t.send("\x1b[Z");
    expect(t.hint()).toContain("tab pull requests");
    t.send("k");
    expect(row(t, "main")).toContain("› main");
    expect(row(t, "#128")).toContain("› #128");
    t.send("\t");
    t.send("k");
    t.send("b");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git pr #9 web");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    // Enter reviews it here, and opens no browser.
    await open(t);
    t.send("\t");
    t.send("\r");
    await settle();
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("#9 feat: add auth");
    expect(t.dispatch).toHaveBeenCalledTimes(1);
  });

  it("reviews the selected pull request, checked out or not, and Escape is back at the lists with the cursor where it was", async () => {
    const t = setup(index(0, { number: 9, branch: "someone/else" }));
    await open(t);
    // The selected worktree has no pull request: v does nothing there.
    t.send("v");
    expect(t.def.screens.depth).toBe(1);
    t.send("\t");
    t.send("v");
    await settle();
    expect(t.def.screens.depth).toBe(2);
    expect(t.readDetail.mock.calls.at(-1)?.[0]).toBe(9);
    expect(t.render()).toContain("#9 feat: add auth");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.def.screens.depth).toBe(1);
    expect(row(t, "#9")).toContain("› #9");
    expect(t.hint()).toContain("tab worktrees");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it("stays exactly as it was when GitHub is unavailable", async () => {
    const t = setup(undefined);
    await open(t);
    await vi.advanceTimersByTimeAsync(500);
    expect(t.render()).not.toContain("#");
    expect(t.render()).not.toContain("Pull requests");
    expect(t.render()).toContain("Log of feature-x");
    expect(t.readDetail).not.toHaveBeenCalled();
    expect(t.notify).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
    // With nothing to list, tab goes nowhere and is not offered, and b and v do nothing.
    expect(t.hint()).not.toContain("tab");
    t.send("\t");
    t.send("b");
    t.send("v");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    // The keys still work in the worktrees.
    t.send("k");
    expect(row(t, "main")).toContain("› main");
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
      t.send("r");
      await settle();
      expect(t.render()).not.toContain("#128");
      expect(t.render()).not.toContain("Pull requests");
      // The keys went back to the list that is left.
      expect(t.hint()).toBe("c commit · + add · d default ? keys · esc close");
      t.send("k");
      expect(row(t, "main")).toContain("› main");
      expect(t.notify).not.toHaveBeenCalled();
    },
  );

  it("lets only the newest of two reads land", async () => {
    const t = setup(prIndex());
    await open(t);
    const release: Array<(value: PullRequestIndex | undefined) => void> = [];
    t.readPullRequests.mockImplementation(
      () =>
        new Promise((resolve) => {
          release.push(resolve);
        }),
    );
    t.send("r");
    await settle();
    t.send("r");
    await settle();
    release[1]?.(prIndex());
    await settle();
    release[0]?.(undefined);
    await settle();
    // The stale `undefined` must not wipe the newer index.
    expect(row(t, "#128")).toContain("feature-x");
  });

  it("fires nothing after the mode is left mid-read", async () => {
    const t = setup(prIndex());
    await open(t);
    t.readPullRequests.mockClear();
    const pending = deferred();
    t.readPanel.mockReturnValueOnce(pending.promise);
    t.send("r");
    await settle();
    // Left before the read came back.
    t.mode.switchTo("normal");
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

  it("warms the selected worktree's pull request only once the cursor settles", async () => {
    const t = setup(prIndex());
    await open(t);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.readDetail).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(t.readDetail).toHaveBeenCalledTimes(1);
    expect(t.readDetail.mock.calls[0]?.[0]).toBe(128);
    // Six keypresses over two rows cost one warm, not six: only the row the
    // cursor came to rest on is fetched, and it is the one whose detail was
    // dropped on leaving it.
    for (let i = 0; i < 6; i++) t.send(i % 2 === 0 ? "k" : "j");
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
    t.send("k");
    expect(t.signals[0]?.aborted).toBe(true);
    t.send("j");
    await vi.advanceTimersByTimeAsync(100);
    t.def.reset();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.signals).toHaveLength(1);
  });

  it("v pushes the review and fetches it at once, Escape pops it, and the next visit starts over", async () => {
    const t = setup(prIndex());
    await open(t);
    expect(t.render()).toContain("Log of feature-x");
    expect(t.hint()).toBe(
      "v review · c commit · + add · d default · tab pull requests ? keys · esc close",
    );
    // The review fetches as soon as it opens, without the cursor debounce.
    expect(t.readDetail).not.toHaveBeenCalled();
    t.send("v");
    expect(t.readDetail).toHaveBeenCalledTimes(1);
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("Reading the review…");
    await settle();
    const review = t.render();
    expect(review).toContain("┌ #128 feat: add auth · 1 thread is open");
    expect(review).toContain("src/auth.ts");
    expect(review).not.toContain("Log of");
    expect(review).not.toContain("Worktrees");
    expect(t.hint()).toBe(
      "b open in the browser · A show resolved and bots too ? keys · esc back",
    );
    t.send("A");
    expect(t.render()).toContain("1 thread in all");
    expect(t.hint()).toContain("A leave out resolved and bots");
    // The browser, from the review too.
    t.send("b");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git pr #128 web");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    await open(t);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Log of feature-x");
    t.send("v");
    await settle();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Log of feature-x");
    // b is the browser for a pull request's row, not for a worktree's.
    t.send("b");
    expect(t.dispatch).toHaveBeenCalledTimes(1);
  });

  it("scrolls the review with the keys every text has, and the wheel", async () => {
    const t = setup(prIndex());
    t.readDetail.mockImplementation(async (number: number) =>
      detail({
        number,
        threads: Array.from({ length: 30 }, (_, i) =>
          thread({ id: `T_${i}`, line: i }),
        ),
      }),
    );
    await open(t);
    t.send("v");
    await settle();
    const shown = () => t.render(100, 20);
    expect(shown()).toContain("line 0  bob");
    expect(shown()).not.toContain("line 29  bob");
    expect(shown()).toMatch(/\d+ more below/);
    t.send("G");
    expect(shown()).toContain("line 29  bob");
    expect(shown()).not.toContain("more below");
    t.send("\x1b[H");
    expect(shown()).toContain("line 0  bob");
    for (let i = 0; i < 6; i++) t.send("j");
    expect(shown()).not.toContain("line 0  bob");
    expect(shown()).toContain("line 5  bob");
    t.send("\x04");
    expect(shown()).not.toContain("line 5  bob");
    t.send("k");
    t.send("\x15");
    expect(shown()).toContain("line 4  bob");
    const scroll = t.def.scroller?.();
    expect(scroll).toBeTypeOf("function");
    scroll?.("end");
    expect(shown()).toContain("line 29  bob");
    scroll?.({ pages: -1 }, { x: 4, y: 4 });
    expect(shown()).not.toContain("line 29  bob");
    // Scrolling asks nobody anything and acts on nothing.
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.readDetail).toHaveBeenCalledTimes(1);
    // Other threads start at the top again.
    t.send("G");
    t.send("A");
    expect(shown()).toContain("feature-x → main");
  });

  it("opens the review for the selection only when it has a pull request", async () => {
    const t = setup(prIndex());
    await open(t);
    t.send("k");
    expect(t.render()).toContain("› main");
    expect(t.hint()).not.toContain("v review");
    t.send("v");
    expect(t.def.screens.depth).toBe(1);
    t.send("b");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("j");
    t.send("v");
    expect(t.def.screens.depth).toBe(2);
    await settle();
    expect(t.render()).toContain("src/auth.ts");
    // Escape pops the review; the selection is still there underneath, and
    // the next one closes.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("› feature-x");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it("says in the review that its pull request is gone, and acts on it no more", async () => {
    const t = setup(prIndex());
    await open(t);
    t.send("v");
    await settle();
    t.readPullRequests.mockResolvedValue({ prs: [], ahead: new Map() });
    t.send("r");
    await settle();
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain(
      "This pull request is not among the open ones GitHub lists any more.",
    );
    t.send("b");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("No open pull requests.");
  });

  it("never turns a review into that of another pull request when its own closed", async () => {
    const other = { ...pullRequest, number: 9, branch: "someone/else" };
    const t = setup({
      prs: [...prIndex().prs, other],
      ahead: new Map(),
    });
    await open(t);
    t.send("\t");
    expect(row(t, "#128")).toContain("› #128");
    t.send("\r");
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth");
    // #128 closes; #9 is still open.
    t.readPullRequests.mockResolvedValue({ prs: [other], ahead: new Map() });
    t.send("r");
    await settle();
    expect(t.render()).toContain(
      "This pull request is not among the open ones GitHub lists any more.",
    );
    expect(t.render()).not.toContain("#9");
    t.send("b");
    expect(t.dispatch).not.toHaveBeenCalled();
    // Back at the list its cursor is where a list that lost its row puts it: on the first.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    // The frame on screen is still the review's: a key is for nothing in the list yet.
    for (const key of ["\r", "b"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    expect(row(t, "#9")).toContain("› #9");
  });

  it("removes no worktree by a key that comes right after a review, before the lists are drawn again", async () => {
    const t = setup(index(0, { branch: "main" }));
    t.readPanel.mockResolvedValue(loose);
    await open(t);
    t.send("k");
    expect(t.render()).toContain("› main");
    t.send("v");
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    for (const key of ["X", "\r", "m", "d"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("X");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/git worktree remove main",
    );
  });

  it("keeps a review on the pull request it was opened for when its worktree is gone", async () => {
    const mine = index(0, { branch: "feature-x" }).prs[0];
    const other = { ...pullRequest, number: 9, branch: "main" };
    if (!mine) throw new Error("no pull request");
    const t = setup({ prs: [mine, other], ahead: new Map() });
    await open(t);
    t.send("v");
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth");
    // Its worktree is removed elsewhere: the cursor goes to another row, the review does not.
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: { ...snapshot, active: "/r/main", entries: [entry("main")] },
    });
    t.send("r");
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth");
    expect(t.render()).not.toContain("#9");
    t.send("b");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith("/git pr #128 web");
  });

  it("asks GitHub for the threads again on r in a review, though no commit came", async () => {
    const t = setup(prIndex());
    await open(t);
    t.send("v");
    await settle();
    expect(t.readDetail).toHaveBeenCalledExactlyOnceWith(
      128,
      expect.anything(),
      undefined,
    );
    t.readDetail.mockImplementationOnce(async (number: number) =>
      detail({ number, threads: [] }),
    );
    t.send("r");
    await settle();
    expect(t.readDetail).toHaveBeenLastCalledWith(128, expect.anything(), {
      force: true,
    });
    expect(t.render()).toContain("┌ #128 feat: add auth · no thread is open");
  });

  it("says in the review when it or the pull requests could not be read, and reads again on r", async () => {
    const t = setup(prIndex());
    await open(t);
    t.readDetail.mockRejectedValueOnce(new Error("gh: timed\nout"));
    t.send("v");
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth");
    expect(t.render()).toContain(
      "│ The review could not be read: gh: timed out",
    );
    expect(t.render()).toContain("│ r reads it again");
    expect(t.render()).not.toContain("Reading the review…");
    t.send("r");
    await settle();
    expect(t.render()).toContain("· 1 thread is open");
    // GitHub answering nothing is not the pull request being closed.
    t.readPullRequests.mockRejectedValueOnce(new Error("no network"));
    t.send("r");
    await settle();
    expect(t.render()).toContain(
      "│ The pull requests could not be read: no network",
    );
    expect(t.render()).not.toContain("not among the open ones");
    t.send("b");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("r");
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth · 1 thread is open");
    // A later read that fails leaves what was read, and says that it is the read before.
    t.readDetail.mockRejectedValueOnce(new Error("gh: timed out"));
    t.send("r");
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth · 1 thread is open");
    expect(t.render()).toContain(
      "│ It could not be read again: gh: timed out · r tries again",
    );
    // Closed and opened again it still says so, and asks once more by itself.
    t.readDetail.mockRejectedValueOnce(new Error("gh: timed out"));
    t.send("r");
    await settle();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    const asked = t.readDetail.mock.calls.length;
    let land!: (value: ReturnType<typeof detail>) => void;
    t.readDetail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          land = resolve;
        }),
    );
    t.send("v");
    expect(t.render()).toContain(
      "│ It could not be read again: gh: timed out · r tries again",
    );
    await settle();
    expect(t.readDetail).toHaveBeenCalledTimes(asked + 1);
    land(detail({ number: 128 }));
    await settle();
    expect(t.render()).not.toContain("could not be read");
  });

  it("reads past the cache what r asked for, when the review is opened before that was sent", async () => {
    const t = setup(prIndex());
    await open(t);
    t.send("v");
    await settle();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    t.send("r");
    await settle();
    // The index is back, and the threads wait their moment: opened now, they are asked for at once, anew.
    const calls = t.readDetail.mock.calls.length;
    t.send("v");
    await settle();
    expect(t.readDetail).toHaveBeenCalledTimes(calls + 1);
    expect(t.readDetail).toHaveBeenLastCalledWith(128, expect.anything(), {
      force: true,
    });
  });

  it("still owes the read r asked for when the cursor left before it came back", async () => {
    const second = { ...pullRequest, number: 7, branch: "main" };
    const t = setup({ prs: [pullRequest, second], ahead: new Map() });
    await open(t);
    t.send("\t");
    t.send("\r");
    await settle();
    // Read again, and the threads do not come back before the cursor is elsewhere.
    t.readDetail.mockImplementation(() => new Promise(() => {}));
    t.send("r");
    await settle();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    t.send("j");
    await vi.advanceTimersByTimeAsync(1000);
    t.send("k");
    t.readDetail.mockImplementation(async (number: number) =>
      detail({ number, threads: [] }),
    );
    t.send("\r");
    await settle();
    // Never the threads of before as if they were of now.
    expect(t.readDetail).toHaveBeenLastCalledWith(128, expect.anything(), {
      force: true,
    });
    expect(t.render()).toContain("┌ #128 feat: add auth · no thread is open");
  });

  it("shows the status and log of a scratch worktree the session is in, which is on no list", async () => {
    const t = setup();
    t.readPanel.mockResolvedValue({
      ...panel,
      snapshot: {
        ...snapshot,
        active: "/r/.scratch/spike-1",
        scratch: [{ ...entry("spike-1"), path: "/r/.scratch/spike-1" }],
      },
    });
    await open(t);
    const text = stripTerminalSequences(t.render());
    expect(text).not.toContain("No active worktree.");
    expect(text).toContain("┌ Status of spike-1");
    expect(text).toContain("a.ts");
    expect(text).toContain("feat: one");
    expect(text).toContain("┌ Worktrees · 2");
  });

  it("asks again on the next visit for threads that could not be read again on this one", async () => {
    const t = setup(prIndex());
    await open(t);
    t.send("v");
    await settle();
    t.readDetail.mockRejectedValueOnce(new Error("gh: timed out"));
    t.send("r");
    await settle();
    expect(t.render()).toContain("It could not be read again: gh: timed out");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    t.def.onExit?.(t.mode);
    // The session still has what it read before: opened again, that is not taken as new.
    await open(t);
    t.send("v");
    await settle();
    expect(t.readDetail).toHaveBeenLastCalledWith(128, expect.anything(), {
      force: true,
    });
    expect(t.render()).not.toContain("could not be read");
  });

  it("goes on saying that threads are the read before after the cursor was on another pull request", async () => {
    const second = { ...pullRequest, number: 7, branch: "main" };
    const t = setup({ prs: [pullRequest, second], ahead: new Map() });
    await open(t);
    t.send("\t");
    t.send("\r");
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth");
    t.readDetail.mockRejectedValueOnce(new Error("gh: timed out"));
    t.send("r");
    await settle();
    expect(t.render()).toContain("It could not be read again: gh: timed out");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    t.send("j");
    await vi.advanceTimersByTimeAsync(1000);
    // Back, away while it is asked for again, and back once more: still not forgotten.
    t.readDetail.mockImplementationOnce(() => new Promise(() => {}));
    t.send("k");
    await vi.advanceTimersByTimeAsync(1000);
    t.send("j");
    await vi.advanceTimersByTimeAsync(1000);
    t.send("k");
    const calls = t.readDetail.mock.calls.length;
    t.send("\r");
    await settle();
    // Asked for again, past the cache: never the old threads as if they were new.
    expect(t.readDetail).toHaveBeenCalledTimes(calls + 1);
    expect(t.readDetail).toHaveBeenLastCalledWith(128, expect.anything(), {
      force: true,
    });
    expect(t.render()).not.toContain("could not be read");
  });

  it("goes on with the read r asked for when the review is opened before it is back", async () => {
    const t = setup(prIndex());
    await open(t);
    t.send("v");
    await settle();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    // Read again from the lists: the index is back, the threads are still out.
    let land!: (value: ReturnType<typeof detail>) => void;
    t.readDetail.mockImplementationOnce(
      (_number: number, signal: AbortSignal) => {
        t.signals.push(signal);
        return new Promise((resolve) => {
          land = resolve;
        });
      },
    );
    t.send("r");
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.readDetail).toHaveBeenLastCalledWith(128, expect.anything(), {
      force: true,
    });
    const calls = t.readDetail.mock.calls.length;
    t.send("v");
    expect(t.def.screens.depth).toBe(2);
    // Neither cancelled nor asked a second time.
    expect(t.signals.at(-1)?.aborted).toBe(false);
    expect(t.readDetail).toHaveBeenCalledTimes(calls);
    land(detail({ number: 128, threads: [] }));
    await settle();
    expect(t.render()).toContain("┌ #128 feat: add auth · no thread is open");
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
    t.send("+");
    expect(vi.mocked(t.mode.target.deliver).mock.calls).toEqual([
      ["/git commit"],
      ["/git worktree add"],
    ]);
    // Nothing reaches the hub, and no dialog opens for what will be refused.
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.input).not.toHaveBeenCalled();
  });

  it("offers on its last row nothing that the objective only refuses: the keys of the worktrees get its answer, without a hint", async () => {
    enterRoom({ id: "o", place: { cwd: "/r/feature-o" } } as Room);
    const t = setup();
    await t.enter();
    t.send("k");
    expect(t.render()).toContain("› main");
    expect(t.hint()).toBe("c commit ? keys · esc close");
    // The key still says why not, in the objective's own words.
    t.send("d");
    expect(vi.mocked(t.mode.target.deliver).mock.calls).toEqual([
      ["/git worktree default main"],
    ]);
  });
});
