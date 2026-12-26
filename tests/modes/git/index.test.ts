import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ModeContext,
  modeByName,
  registerMode,
} from "../../../src/core/modal/api.ts";
import gitExtension from "../../../src/modes/git/index.ts";
import { gitModeHost } from "../../../src/modes/git/mode.ts";

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[Symbol.for("orca.pi/modal-registry")];
  delete holder[Symbol.for("orca.pi/git-host")];
});

function wire() {
  const sendUserMessage = vi.fn();
  const on = vi.fn();
  gitExtension({ on, sendUserMessage } as unknown as ExtensionAPI);
  expect(on).toHaveBeenCalledExactlyOnceWith(
    "session_start",
    expect.any(Function),
  );
  const start = on.mock.calls[0]?.[1] as (
    event: SessionStartEvent,
    ctx: ExtensionContext,
  ) => void;
  return {
    sendUserMessage,
    start: (reason: SessionStartEvent["reason"], mode = "tui") =>
      start({ type: "session_start", reason }, { mode } as ExtensionContext),
  };
}

describe("git wiring", () => {
  it("registers g in interactive sessions only", () => {
    const wired = wire();
    wired.start("startup", "print");
    expect(modeByName("git")).toBeUndefined();
    expect(() => gitModeHost()).toThrow(/not installed/);
    wired.start("startup");
    expect(modeByName("git")?.entryKey).toBe("g");
  });

  it("keeps the mode usable with the live host after every session replacement", async () => {
    const first = wire();
    first.start("startup");
    const mode = modeByName("git");
    const switchTo = vi.fn();
    const theme = {
      fg: (_role: string, text: string) => text,
      bg: (_role: string, text: string) => text,
      bold: (text: string) => text,
      style: (text: string) => text,
      appearance: "dark",
    } as unknown as Theme;
    for (const reason of ["reload", "new", "resume", "fork"] as const) {
      const next = wire();
      next.start(reason);
      expect(modeByName("git")).toBe(mode);
      gitModeHost().readPanel = async () => ({
        snapshot: {
          root: "/r",
          commonDir: "/r/.bare",
          // Somewhere to commit in: without one the key is not offered.
          active: "/r/main",
          default: undefined,
          scratch: [],
          entries: [],
        },
        status: [],
        log: [],
      });
      gitModeHost().readPullRequests = async () => undefined;
      const context = {
        ctx: { cwd: "/r", ui: {} },
        switchTo,
        requestRender: vi.fn(),
      } as unknown as ModeContext;
      mode?.onEnter?.(context);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The keys are for what a frame shows: one is drawn before the key.
      mode?.renderScreen?.(80, 20, theme);
      mode?.handleInput("c", context);
      expect(next.sendUserMessage).toHaveBeenCalledExactlyOnceWith(
        "/git commit",
        {
          expandPromptTemplates: true,
        },
      );
    }
    expect(first.sendUserMessage).not.toHaveBeenCalled();
    expect(switchTo).toHaveBeenCalledWith("normal");
  });

  it("reports a conflicting mode instead of silently leaving git unavailable", () => {
    registerMode({
      name: "other",
      entryKey: "g",
      handleInput: () => {},
    });
    expect(() => wire().start("startup")).toThrow(/already taken/);
  });

  it("updates a retained pre-lifecycle definition when reloading the extension", () => {
    const old = {
      name: "git",
      entryKey: "g",
      handleInput: vi.fn(),
      render: () => ["old input replacement"],
      renderAbove: () => ["old panel"],
      [Symbol.for("orca.pi/git-mode")]: true,
    };
    registerMode(old);
    wire().start("reload");
    expect(modeByName("git")).toBe(old);
    expect(modeByName("git")?.onEscape).toBeTypeOf("function");
    expect(modeByName("git")?.onExit).toBeTypeOf("function");
    expect(modeByName("git")?.render).toBeUndefined();
    expect(modeByName("git")?.renderAbove).toBeUndefined();
    expect(modeByName("git")?.renderScreen).toBeTypeOf("function");
  });

  it("invalidates pending reads and clears focus on a session replacement before a new editor enters", async () => {
    const reason = "reload";
    wire().start("startup");
    const def = modeByName("git");
    let reject!: (error: Error) => void;
    gitModeHost().readPanel = () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      });
    const notify = vi.fn();
    const switchTo = vi.fn();
    const mode = {
      ctx: { cwd: "/old", ui: { notify } },
      switchTo,
      requestRender: vi.fn(),
    } as unknown as ModeContext;
    def?.onEnter?.(mode);
    def?.handleInput("k", mode);
    wire().start(reason);
    reject(new Error("old session"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notify).not.toHaveBeenCalled();
    expect(switchTo).not.toHaveBeenCalled();
    expect(def?.onEscape?.(mode)).toBe(false);
    const theme = {
      fg: (_role: string, text: string) => text,
      bg: (_role: string, text: string) => text,
      bold: (text: string) => text,
      style: (text: string) => text,
      appearance: "dark",
    } as unknown as Theme;
    const frame = def?.renderScreen?.(80, 20, theme) ?? [];
    expect(frame[1]).toContain("Reading the worktrees…");
    expect(frame.join("\n")).not.toContain("old session");
  });
});
