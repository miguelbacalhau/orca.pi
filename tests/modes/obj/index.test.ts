import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  findMode,
  type ModeContext,
  type ModeDefinition,
  modeByName,
  registerMode,
} from "../../../src/core/modal/api.ts";
import objModeExtension from "../../../src/modes/obj/index.ts";
import { objModeHost } from "../../../src/modes/obj/mode.ts";
import { panel } from "./fixture.ts";

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[Symbol.for("orca.pi/modal-registry")];
  delete holder[Symbol.for("orca.pi/orca-host")];
});

function wire() {
  const sendUserMessage = vi.fn();
  const on = vi.fn();
  objModeExtension({ on, sendUserMessage } as unknown as ExtensionAPI);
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

const theme = {
  fg: (_role: string, text: string) => text,
  bg: (_role: string, text: string) => text,
  bold: (text: string) => text,
  style: (text: string) => text,
} as unknown as Theme;

describe("obj mode wiring", () => {
  it("registers o in interactive sessions only", () => {
    const wired = wire();
    wired.start("startup", "print");
    expect(modeByName("obj")).toBeUndefined();
    expect(() => objModeHost()).toThrow(/not installed/);
    wired.start("startup");
    expect(modeByName("obj")?.entryKey).toBe("o");
  });

  it("keeps the mode reading the live host after every session replacement", async () => {
    const first = wire();
    first.start("startup");
    const mode = modeByName("obj");
    const ctx = {
      ctx: { cwd: "/r", ui: { notify: vi.fn() } },
      switchTo: vi.fn(),
      requestRender: vi.fn(),
    } as unknown as ModeContext;
    for (const reason of ["reload", "new", "resume", "fork"] as const) {
      const next = wire();
      next.start(reason);
      expect(modeByName("obj")).toBe(mode);
      const readPanel = vi.fn(async () => panel());
      const subscribe = vi.fn(() => () => {});
      Object.assign(objModeHost(), {
        readPanel,
        subscribeObjectives: subscribe,
      });
      mode?.onEnter?.(ctx);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(readPanel).toHaveBeenCalledOnce();
      expect(subscribe).toHaveBeenCalledOnce();
      expect(mode?.renderScreen?.(100, 40, theme).join("\n")).toContain(
        "Two files",
      );
      mode?.handleInput("l", ctx);
      expect(next.sendUserMessage).toHaveBeenCalledExactlyOnceWith(
        "/obj open",
        { expandPromptTemplates: true },
      );
    }
    expect(first.sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.switchTo).toHaveBeenCalledWith("normal");
  });

  it("reports a conflicting mode instead of silently leaving orca unavailable", () => {
    registerMode({
      name: "other",
      entryKey: "o",
      handleInput: () => {},
    });
    expect(() => wire().start("startup")).toThrow(/already taken/);
  });

  it("replaces the marked orca mode a build from before the rename registered on o", () => {
    const reset = vi.fn();
    registerMode({
      name: "orca",
      entryKey: "o",
      handleInput: vi.fn(),
      reset,
      [Symbol.for("orca.pi/orca-mode")]: true,
    } as ModeDefinition);
    expect(() => wire().start("startup")).not.toThrow();
    expect(reset).toHaveBeenCalledOnce();
    expect(modeByName("orca")).toBeUndefined();
    expect(modeByName("obj")?.entryKey).toBe("o");
    expect(findMode((def) => def.entryKey === "o")).toBe(modeByName("obj"));
  });

  it("lets a build from before the rename replace the marked obj mode on o", async () => {
    // That build's wiring is this one under the name `orca`.
    vi.resetModules();
    vi.doMock("../../../src/modes/obj/mode.ts", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../../src/modes/obj/mode.ts")>();
      return {
        ...actual,
        createObjMode: (...args: Parameters<typeof actual.createObjMode>) =>
          Object.assign(actual.createObjMode(...args), { name: "orca" }),
      };
    });
    try {
      const { default: orcaBuild } = await import(
        "../../../src/modes/obj/index.ts"
      );
      wire().start("startup");
      const obj = modeByName("obj") as ModeDefinition & { reset(): void };
      const reset = vi.spyOn(obj, "reset");
      const on = vi.fn();
      orcaBuild({ on, sendUserMessage: vi.fn() } as unknown as ExtensionAPI);
      const start = on.mock.calls[0]?.[1] as (
        event: SessionStartEvent,
        ctx: ExtensionContext,
      ) => void;
      expect(() =>
        start({ type: "session_start", reason: "startup" }, {
          mode: "tui",
        } as ExtensionContext),
      ).not.toThrow();
      expect(reset).toHaveBeenCalledOnce();
      expect(modeByName("obj")).toBeUndefined();
      expect(modeByName("orca")?.entryKey).toBe("o");
      expect(findMode((def) => def.entryKey === "o")).toBe(modeByName("orca"));
    } finally {
      vi.doUnmock("../../../src/modes/obj/mode.ts");
      vi.resetModules();
    }
  });

  it("leaves a differently named marked mode in place outside the TUI", () => {
    const other = {
      name: "orca",
      entryKey: "o",
      handleInput: vi.fn(),
      reset: vi.fn(),
      [Symbol.for("orca.pi/orca-mode")]: true,
    } as ModeDefinition;
    registerMode(other);
    wire().start("startup", "print");
    expect(modeByName("orca")).toBe(other);
    expect(modeByName("obj")).toBeUndefined();
  });

  it("updates a retained pre-lifecycle definition when reloading the extension", () => {
    const old = {
      name: "obj",
      entryKey: "o",
      handleInput: vi.fn(),
      render: () => ["old input replacement"],
      renderAbove: () => ["old panel"],
      [Symbol.for("orca.pi/orca-mode")]: true,
    };
    registerMode(old);
    wire().start("reload");
    expect(modeByName("obj")).toBe(old);
    expect(modeByName("obj")?.onEscape).toBeTypeOf("function");
    expect(modeByName("obj")?.onExit).toBeTypeOf("function");
    expect(modeByName("obj")?.render).toBeUndefined();
    expect(modeByName("obj")?.renderAbove).toBeUndefined();
    expect(modeByName("obj")?.renderScreen).toBeTypeOf("function");
  });

  it("invalidates pending reads and drops the store subscription on a session replacement", async () => {
    const reason = "reload";
    wire().start("startup");
    const def = modeByName("obj");
    let reject!: (error: Error) => void;
    const unsubscribe = vi.fn();
    Object.assign(objModeHost(), {
      readPanel: () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
      subscribeObjectives: () => unsubscribe,
    });
    const notify = vi.fn();
    const switchTo = vi.fn();
    const mode = {
      ctx: { cwd: "/old", ui: { notify } },
      switchTo,
      requestRender: vi.fn(),
    } as unknown as ModeContext;
    def?.onEnter?.(mode);
    wire().start(reason);
    reject(new Error("old session"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notify).not.toHaveBeenCalled();
    expect(switchTo).not.toHaveBeenCalled();
    expect(def?.onEscape?.(mode)).toBe(false);
    expect(def?.renderScreen?.(80, 20, theme)[0]?.trimEnd()).toBe("loading…");
    // A subscription made in the old session would be to a dead store.
    Object.assign(objModeHost(), {
      readPanel: async () => panel(),
      subscribeObjectives: () => unsubscribe,
    });
    def?.onEnter?.(mode);
    await new Promise((resolve) => setTimeout(resolve, 0));
    wire().start(reason);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
