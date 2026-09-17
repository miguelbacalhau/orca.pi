import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGitMode,
  type GitModeHost,
  type GitPanel,
  gitModeHost,
} from "../../../core/git/mode.ts";
import type { ModeContext } from "../../../core/modal/api.ts";
import type { WorktreeSnapshot } from "../../../core/worktree/api.ts";

const theme = {
  fg: (_: string, text: string) => text,
  inverse: (text: string) => text,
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
function setup() {
  const dispatch = vi.fn();
  const readPanel = vi.fn(async () => panel);
  let host: GitModeHost = { dispatch, readPanel };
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
    submit: vi.fn(),
    autocomplete: undefined,
  };
  const send = (key: string) => def.handleInput(key, mode);
  const render = () => def.renderAbove?.(100, theme).join("\n") ?? "";
  const enter = async () => {
    def.onEnter?.(mode);
    await flush();
  };
  return {
    def,
    mode,
    send,
    render,
    enter,
    dispatch,
    readPanel,
    notify,
    input,
    replaceHost: () => {
      host = { dispatch, readPanel };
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
      "\t",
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
    expect(t.readPanel).toHaveBeenCalledWith("/r/feature-x");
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

  it.each([
    ["\r", "/worktree switch main"],
    ["d", "/worktree default main"],
    ["x", "/worktree remove main"],
    ["m", "/worktree merge main into feature-x"],
  ])(
    "dispatches %s only after selection and returns to normal",
    async (key, command) => {
      const t = setup();
      await t.enter();
      t.send(key);
      expect(t.dispatch).not.toHaveBeenCalled();
      t.send("w");
      t.send("k");
      t.send(key);
      expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(command);
      expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    },
  );

  it("keeps add and commit available without a selection", async () => {
    const t = setup();
    await t.enter();
    t.send("c");
    expect(t.dispatch).toHaveBeenCalledWith("/commit");
    await t.enter();
    t.send("a");
    await flush();
    expect(t.input).toHaveBeenCalledWith("Add worktree", "branch name");
    expect(t.dispatch).toHaveBeenCalledWith("/worktree add topic/new");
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
    t.send("m");
    expect(t.dispatch).toHaveBeenCalledWith("/worktree merge main");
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
    expect(t.dispatch).toHaveBeenCalledTimes(1);
  });

  it("throws when no host is installed", () => {
    expect(() => gitModeHost()).toThrow(/not installed/);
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
    expect(t.dispatch).toHaveBeenCalledWith("/worktree default main");
  });

  it.each(["j", "k", "\x1b[A", "\x1b[B", "w"])(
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
      expect(t.render()).toContain(
        key === "k" || key === "\x1b[A" ? "› other" : "› main",
      );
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
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    pending.resolve(panel);
    await flush();
    expect(t.render()).not.toContain("›");
  });

  it("does not change a selection in response to navigation while unavailable", async () => {
    const t = setup();
    await t.enter();
    t.send("w");
    const pending = deferred();
    t.readPanel.mockReturnValueOnce(pending.promise);
    t.send("r");
    t.send("j");
    pending.resolve(panel);
    await flush();
    expect(t.render()).toContain("› feature-x");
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
    expect(t.notify).toHaveBeenCalledWith("Error: boom", "error");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
  });
});
