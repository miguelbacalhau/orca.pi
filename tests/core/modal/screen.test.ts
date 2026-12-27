import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  type KeyGroup,
  keyHints,
  runKey,
  screenHints,
} from "../../../src/core/modal/keys.ts";
import {
  modalRegistry,
  registerMode,
  viewModes,
} from "../../../src/core/modal/registry.ts";
import { createScreenMode } from "../../../src/core/modal/screen.ts";
import { moveCursor, scrollKey } from "../../../src/core/modal/scroll.ts";
import type { ModeContext, Screen } from "../../../src/core/modal/types.ts";

const theme = {} as unknown as Theme;
/** A theme that draws text as it is. */
const plainTheme = () =>
  ({
    fg: (_: string, text: string) => text,
    bg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style: (text: string) => text,
  }) as unknown as Theme;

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

describe("the keys of a screen", () => {
  const drawTheme = {
    fg: (_: string, text: string) => text,
    bg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const groups = (log: string[], on = true): KeyGroup[] => [
    {
      title: "A row",
      keys: [
        {
          keys: ["enter", "v"],
          does: "open it here",
          hint: "open",
          on,
          run: () => log.push("open"),
        },
        { keys: ["X"], does: "remove it", run: () => log.push("remove") },
      ],
    },
    {
      title: "The list",
      keys: [
        {
          keys: ["space"],
          does: "hide",
          hint: "hide",
          run: () => log.push("hide"),
        },
        { keys: ["tab"], does: "the other box", hint: "other box" },
        {
          keys: ["shift+tab"],
          does: "the box before",
          hint: "box before",
          on: false,
          everywhere: true,
        },
      ],
    },
  ];

  it("runs the key that was pressed, by its character or its name, and no other", () => {
    const log: string[] = [];
    const mode = modeContext();
    expect(runKey(groups(log), "\r", mode)).toBe(true);
    expect(runKey(groups(log), "v", mode)).toBe(true);
    expect(runKey(groups(log), "X", mode)).toBe(true);
    expect(runKey(groups(log), " ", mode)).toBe(true);
    // Another case is another key, and one that is only said runs nothing.
    expect(runKey(groups(log), "x", mode)).toBe(false);
    expect(runKey(groups(log), "V", mode)).toBe(false);
    expect(runKey(groups(log), "\t", mode)).toBe(false);
    expect(log).toEqual(["open", "open", "remove", "hide"]);
  });

  it("runs no key that is not offered now, so the last row says all a key will do", () => {
    const log: string[] = [];
    const mode = modeContext();
    expect(runKey(groups(log, false), "\r", mode)).toBe(false);
    expect(runKey(groups(log, false), "v", mode)).toBe(false);
    // The others still run.
    expect(runKey(groups(log, false), "X", mode)).toBe(true);
    expect(log).toEqual(["remove"]);
    // Of two keys that share a name, the one that is offered runs.
    const both: KeyGroup[] = [
      {
        title: "A",
        keys: [
          { keys: ["enter"], does: "a", on: false, run: () => log.push("a") },
        ],
      },
      {
        title: "B",
        keys: [{ keys: ["enter"], does: "b", run: () => log.push("b") }],
      },
    ];
    expect(runKey(both, "\r", mode)).toBe(true);
    expect(log).toEqual(["remove", "b"]);
  });

  it("hints only the keys that act now, with the way out at the right end", () => {
    expect(keyHints(groups([]))).toEqual([
      "enter open",
      "space hide",
      "tab other box",
    ]);
    expect(keyHints(groups([], false))).toEqual([
      "space hide",
      "tab other box",
    ]);
    const row = screenHints(groups([]), "back", 70, drawTheme);
    expect(row.startsWith(" enter open · space hide · tab other box")).toBe(
      true,
    );
    expect(row.endsWith("? keys · esc back ")).toBe(true);
    expect(screenHints(groups([]), "close", 20, drawTheme).trim()).toBe(
      "? keys · esc close",
    );
  });

  const keyed = (log: string[]): Screen => ({
    ...screen("root", log),
    keys: () => groups(log),
  });
  const mount = (log: string[], about?: string) => {
    const def = createScreenMode({
      name: "git",
      color: "accent",
      root: () => keyed(log),
      ...(about === undefined ? {} : { about: () => about }),
    });
    const mode = modeContext();
    def.onEnter?.(mode);
    return { def, mode };
  };

  it("shows every key of the screen on ?, and Escape is the one way back", () => {
    const log: string[] = [];
    const { def, mode } = mount(log, "Orca abc1234 of 2026-12-26 · /orca");
    def.handleInput("?", mode);
    expect(def.screens.depth).toBe(2);
    expect(log).not.toContain("root:?");
    const lines = def.renderScreen?.(80, 24, drawTheme) ?? [];
    expect(lines).toHaveLength(24);
    const text = lines.join("\n");
    expect(lines[0]).toMatch(/^┌ Git · keys ─+┐$/);
    expect(text).toContain("In every mode");
    expect(text).toMatch(/j\/k {2}↓\/↑ +move the cursor of a list/);
    expect(text).toMatch(/home\/end {2}G +the first and the last row/);
    // No view is registered here, so no row says how to go to one.
    expect(text).not.toContain("go straight to");
    expect(text).toContain("A row");
    expect(text).toMatch(/enter {2}v +open it here/);
    expect(text).toMatch(/X +remove it/);
    expect(text).toMatch(/tab +the other box/);
    // A key that every mode has is listed once, with those.
    expect(text).not.toContain("the box before");
    // Which Orca runs is its last row, and nowhere else on a mode's screens.
    expect(lines.at(-3)).toMatch(/^│ Orca abc1234 of 2026-12-26 · \/orca +│$/);
    expect(lines.at(-1)?.trim()).toBe("esc back");
    // It has no keys of its own: no key acts under it, and ? opens no second one.
    for (const key of ["?", "X", "\r", " "]) def.handleInput(key, mode);
    expect(def.screens.depth).toBe(2);
    expect(log.filter((entry) => !entry.startsWith("enter"))).toEqual([]);
    expect(def.onEscape?.(mode)).toBe(true);
    expect(def.screens.depth).toBe(1);
    expect(def.onEscape?.(mode)).toBe(false);
  });

  it("scrolls where the keys do not fit, and fits every size", () => {
    const { def, mode } = mount([]);
    def.handleInput("?", mode);
    const first = () => (def.renderScreen?.(60, 8, drawTheme) ?? [])[1] ?? "";
    expect(first()).toContain("In every mode");
    expect((def.renderScreen?.(60, 8, drawTheme) ?? []).at(-2)).toContain(
      "more below",
    );
    def.handleInput("j", mode);
    expect(first()).toContain("j/k");
    def.scroller?.()?.("end");
    expect(def.renderScreen?.(60, 8, drawTheme)?.join("\n")).toContain("tab");
    def.handleInput("\x1b[H", mode);
    expect(first()).toContain("In every mode");
    for (const [width, height] of [
      [120, 30],
      [80, 24],
      [20, 5],
      [8, 2],
      [3, 1],
      [0, 0],
    ] as const) {
      const lines = def.renderScreen?.(width, height, drawTheme) ?? [];
      expect(lines).toHaveLength(height);
      for (const line of lines) expect(visibleWidth(line)).toBe(width);
      if (height > 0 && width >= 3) expect(lines.at(-1)).toContain("esc");
    }
  });

  it("tells a screen that another was put over it, the ? screen included", () => {
    const covered: string[] = [];
    const root: Screen = {
      ...keyed([]),
      onCover: () => covered.push("root"),
    };
    const def = createScreenMode({ name: "git", root: () => root });
    const mode = modeContext();
    def.onEnter?.(mode);
    expect(covered).toEqual([]);
    def.handleInput("?", mode);
    expect(covered).toEqual(["root"]);
    // The one that is up again has not drawn the frame on screen either.
    def.onEscape?.(mode);
    expect(covered).toEqual(["root", "root"]);
    def.screens.push(
      { ...screen("detail", []), onCover: () => covered.push("detail") },
      mode,
    );
    expect(covered).toEqual(["root", "root", "root"]);
    def.onEscape?.(mode);
    expect(covered).toEqual(["root", "root", "root", "root"]);
  });

  it("keeps what the frame on screen offered, and none of a screen that has not drawn since it came up", () => {
    const log: string[] = [];
    let on = false;
    const root: Screen = {
      keys: () => [
        {
          title: "A row",
          keys: [
            {
              keys: ["x"],
              does: "take it off the list",
              hint: on ? "dismiss" : "hide",
              run: () => log.push(on ? "dismiss" : "hide"),
            },
            { keys: ["f"], does: "fix it", on, run: () => log.push("fix") },
          ],
        },
      ],
      handleInput(data, mode) {
        runKey(root.keys?.() ?? [], data, mode, def.screens.offered);
      },
      render: () => [],
    };
    const def = createScreenMode({ name: "git", root: () => root });
    const mode = modeContext();
    def.onEnter?.(mode);
    // Before the first frame nothing was offered.
    def.handleInput("x", mode);
    expect(log).toEqual([]);
    def.renderScreen?.(80, 24, theme);
    expect([...def.screens.offered]).toEqual([["x", "hide"]]);
    def.handleInput("x", mode);
    expect(log).toEqual(["hide"]);
    // What became possible, or another thing, since the frame waits for the next.
    on = true;
    def.handleInput("f", mode);
    def.handleInput("x", mode);
    expect(log).toEqual(["hide"]);
    def.renderScreen?.(80, 24, theme);
    def.handleInput("f", mode);
    def.handleInput("x", mode);
    expect(log).toEqual(["hide", "fix", "dismiss"]);
    // Under another screen, and right after it, the frame on screen is not this one's.
    def.handleInput("?", mode);
    expect(def.screens.offered.size).toBe(0);
    def.onEscape?.(mode);
    def.handleInput("x", mode);
    expect(log).toHaveLength(3);
    def.renderScreen?.(80, 24, theme);
    def.handleInput("x", mode);
    expect(log).toHaveLength(4);
  });

  it("passes ? on to a screen that declares no keys", () => {
    const log: string[] = [];
    const { def, mode } = build(log);
    def.onEnter?.(mode);
    def.handleInput("?", mode);
    expect(def.screens.depth).toBe(1);
    expect(log).toContain("root1:?");
  });
});

describe("the keys every screen has", () => {
  it("lists the keys that open the views among them, from the registry", () => {
    const registered = modalRegistry().modes;
    const before = new Map(registered);
    registered.clear();
    try {
      const view = (name: string, entryKey: string) =>
        createScreenMode({
          name,
          entryKey,
          root: () => ({ ...screen(name, []), keys: () => [] }),
        });
      const obj = view("obj", "o");
      for (const def of [obj, view("git", "g"), view("health", "h")])
        registerMode(def);
      // Neither opens a view: one draws no screen, the other has no key.
      registerMode({ name: "insert", entryKey: "i", handleInput() {} });
      registerMode(
        createScreenMode({ name: "bare", root: () => screen("b", []) }),
      );
      expect(viewModes().map((def) => def.name)).toEqual([
        "obj",
        "git",
        "health",
      ]);
      const mode = modeContext();
      obj.onEnter?.(mode);
      obj.handleInput("?", mode);
      const text = (obj.renderScreen?.(100, 30, plainTheme()) ?? []).join("\n");
      expect(text).toMatch(
        /o {2}g {2}h +go straight to that view: obj, git, health/,
      );
      expect(text).toMatch(/esc +one step back; .*never back to another view/);
    } finally {
      registered.clear();
      for (const [name, def] of before) registered.set(name, def);
    }
  });

  it("scrolls to the ends by home, end and G, and by no key that opens a view", () => {
    expect(scrollKey("\x1b[H")).toBe("start");
    expect(scrollKey("\x1b[F")).toBe("end");
    expect(scrollKey("G")).toBe("end");
    for (const key of ["g", "o", "a", "h", "n"])
      expect(scrollKey(key)).toBeUndefined();
  });
});

describe("a list's cursor", () => {
  const ids = ["a", "b", "c", "d", "e"];
  it("moves by rows and pages and stops at the ends", () => {
    expect(moveCursor(ids, "a", { rows: 1 }, 3)).toBe("b");
    expect(moveCursor(ids, "a", { rows: -1 }, 3)).toBe("a");
    expect(moveCursor(ids, "e", { rows: 1 }, 3)).toBe("e");
    expect(moveCursor(ids, "a", { pages: 1 }, 3)).toBe("d");
    expect(moveCursor(ids, "d", { pages: 1 }, 3)).toBe("e");
    expect(moveCursor(ids, "c", { pages: -0.5 }, 3)).toBe("b");
    expect(moveCursor(ids, "c", "start", 3)).toBe("a");
    expect(moveCursor(ids, "c", "end", 3)).toBe("e");
  });

  it("comes back at the nearer end from a row that is gone, and has none in an empty list", () => {
    expect(moveCursor(ids, "gone", { rows: 1 }, 3)).toBe("a");
    expect(moveCursor(ids, "gone", { rows: -1 }, 3)).toBe("e");
    expect(moveCursor(ids, undefined, { rows: 1 }, 3)).toBe("a");
    expect(moveCursor([], "a", { rows: 1 }, 3)).toBeUndefined();
  });
});
