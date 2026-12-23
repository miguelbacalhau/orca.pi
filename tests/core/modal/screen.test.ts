import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createScreenMode } from "../../../src/core/modal/screen.ts";
import type { ModeContext, Screen } from "../../../src/core/modal/types.ts";

const theme = {} as unknown as Theme;

function modeContext(): ModeContext & { renders: () => number } {
  const requestRender = vi.fn();
  return {
    ctx: {} as unknown as ExtensionContext,
    switchTo: vi.fn(),
    passthrough: vi.fn(),
    requestRender,
    target: { deliver: vi.fn() },
    autocomplete: undefined,
    renders: () => requestRender.mock.calls.length,
  };
}

/** A screen that records its lifecycle and keys under `name`. */
function screen(
  name: string,
  log: string[],
  onEscape?: (mode: ModeContext) => boolean,
): Screen {
  const made: Screen = {
    onEnter: () => {
      log.push(`enter ${name}`);
    },
    onExit: () => {
      log.push(`exit ${name}`);
    },
    handleInput: (data) => {
      log.push(`${name}:${data}`);
    },
    render: (width, height) => [`${name} ${width}x${height}`],
  };
  if (onEscape !== undefined) made.onEscape = onEscape;
  return made;
}

function build(log: string[] = []) {
  let roots = 0;
  const def = createScreenMode({
    name: "stacked",
    entryKey: "s",
    color: "accent",
    root: () => screen(`root${++roots}`, log),
    onEnter: () => {
      log.push("mode enter");
    },
    onExit: () => {
      log.push("mode exit");
    },
  });
  const mode = modeContext();
  return { def, mode, log, roots: () => roots };
}

describe("createScreenMode", () => {
  it("carries its identity, enters the mode, then a fresh root, and draws it", () => {
    const { def, mode, log } = build();
    expect(def.name).toBe("stacked");
    expect(def.entryKey).toBe("s");
    expect(def.color).toBe("accent");
    def.onEnter?.(mode);
    expect(log).toEqual(["mode enter", "enter root1"]);
    expect(mode.renders()).toBeGreaterThan(0);
    expect(def.renderScreen?.(80, 24, theme)).toEqual(["root1 80x24"]);
    expect(def.screens.depth).toBe(1);
  });

  it("pushes a detail that takes the render and the keys, calling onEnter", () => {
    const { def, mode, log } = build();
    def.onEnter?.(mode);
    const renders = mode.renders();
    def.screens.push(screen("detail", log), mode);
    expect(log.at(-1)).toBe("enter detail");
    expect(mode.renders()).toBe(renders + 1);
    expect(def.screens.depth).toBe(2);
    expect(def.renderScreen?.(100, 40, theme)).toEqual(["detail 100x40"]);
    def.handleInput("j", mode);
    expect(log.at(-1)).toBe("detail:j");
  });

  it("scrolls the top screen alone, and nothing when that one does not scroll", () => {
    const { def, mode, log } = build();
    def.onEnter?.(mode);
    expect(def.scroller?.()).toBeUndefined();
    const scroll = vi.fn();
    def.screens.push({ ...screen("detail", log), scroll }, mode);
    def.scroller?.()?.({ rows: 3 }, { x: 1, y: 2 });
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ rows: 3 }, { x: 1, y: 2 });
    def.screens.push(screen("over it", log), mode);
    expect(def.scroller?.()).toBeUndefined();
  });

  it("keeps a screen that consumes Escape, the root included", () => {
    const { def, mode, log } = build();
    def.onEnter?.(mode);
    def.screens.push(
      screen("detail", log, () => true),
      mode,
    );
    expect(def.onEscape?.(mode)).toBe(true);
    expect(def.screens.depth).toBe(2);
    expect(log).not.toContain("exit detail");

    const rootLog: string[] = [];
    const rooted = createScreenMode({
      name: "stacked",
      root: () => screen("root", rootLog, () => true),
    });
    rooted.onEnter?.(mode);
    expect(rooted.onEscape?.(mode)).toBe(true);
  });

  it("pops a screen on Escape, calling its onExit and requesting a render", () => {
    const { def, mode, log } = build();
    def.onEnter?.(mode);
    def.screens.push(screen("detail", log), mode);
    const renders = mode.renders();
    expect(def.onEscape?.(mode)).toBe(true);
    expect(log.at(-1)).toBe("exit detail");
    expect(mode.renders()).toBe(renders + 1);
    expect(def.screens.depth).toBe(1);
    expect(def.renderScreen?.(80, 24, theme)).toEqual(["root1 80x24"]);
  });

  it("asks the screen before popping, and lets a declining screen pop", () => {
    const { def, mode, log } = build();
    def.onEnter?.(mode);
    const onEscape = vi.fn(() => false);
    def.screens.push(screen("detail", log, onEscape), mode);
    expect(def.onEscape?.(mode)).toBe(true);
    expect(onEscape).toHaveBeenCalledOnce();
    expect(def.screens.depth).toBe(1);
  });

  it("returns false from Escape at the root, so the editor leaves the mode", () => {
    const { def, mode, log } = build();
    def.onEnter?.(mode);
    expect(def.onEscape?.(mode)).toBe(false);
    expect(def.screens.pop(mode)).toBe(false);
    expect(log).not.toContain("exit root1");
    expect(def.screens.depth).toBe(1);
  });

  it("unwinds the whole stack top-down on exit, then exits the mode", () => {
    const { def, mode, log } = build();
    def.onEnter?.(mode);
    def.screens.push(screen("one", log), mode);
    def.screens.push(screen("two", log), mode);
    log.length = 0;
    def.onExit?.(mode);
    expect(log).toEqual(["exit two", "exit one", "exit root1", "mode exit"]);
  });

  it("starts on a fresh root when re-entered", () => {
    const { def, mode, log, roots } = build();
    def.onEnter?.(mode);
    def.screens.push(screen("detail", log), mode);
    def.onExit?.(mode);
    def.onEnter?.(mode);
    expect(roots()).toBe(2);
    expect(def.screens.depth).toBe(1);
    expect(def.renderScreen?.(80, 24, theme)).toEqual(["root2 80x24"]);
  });

  it("resets to a fresh root mid-visit, unwinding what was pushed", () => {
    const { def, mode, log, roots } = build();
    def.onEnter?.(mode);
    def.screens.push(screen("detail", log), mode);
    log.length = 0;
    def.screens.reset(mode);
    expect(log).toEqual(["exit detail", "exit root1", "enter root2"]);
    expect(roots()).toBe(2);
    expect(def.screens.current.render(1, 1, theme)).toEqual(["root2 1x1"]);
  });

  it("makes a root on demand outside a visit, without entering it", () => {
    const { def, mode, log } = build();
    expect(def.renderScreen?.(80, 24, theme)).toEqual(["root1 80x24"]);
    expect(def.onEscape?.(mode)).toBe(false);
    def.handleInput("x", mode);
    expect(log).toEqual(["root1:x"]);
    // Exiting without a visit unwinds that root and still exits the mode.
    def.onExit?.(mode);
    expect(log).toEqual(["root1:x", "exit root1", "mode exit"]);
  });
});
