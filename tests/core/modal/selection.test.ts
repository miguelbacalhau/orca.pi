import type {
  CustomEditor,
  ExtensionContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Editor,
  type EditorComponent,
  type EditorTheme,
  type Terminal,
  Text,
  type TUI,
  TUI_KEYBINDINGS,
  TuiAltScreen,
  KeybindingsManager as TuiKeybindingsManager,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatViewport } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import { createInteractiveTuiReference } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js";
import { createCmdMode } from "../../../src/core/modal/cmdline.ts";
import {
  createInsertMode,
  type EditorFactory,
  modalEditorFactory,
} from "../../../src/core/modal/editor.ts";
import { registerMode } from "../../../src/core/modal/registry.ts";
import {
  enterRoom,
  leaveRoom,
  type Room,
} from "../../../src/core/modal/room.ts";
import {
  type Area,
  type Confined,
  confine,
  confined,
  drawnOf,
  typedIn,
} from "../../../src/core/modal/selection.ts";
import {
  type Presents,
  presentInHub,
  viewerChanged,
} from "../../../src/core/modal/viewer.ts";

vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
  ...(await original<typeof import("@earendil-works/pi-coding-agent")>()),
  // Pi's own asks its global theme, which only a running Pi has.
  getMarkdownTheme: () => new Proxy({}, { get: () => (text: string) => text }),
}));

/** A terminal that only has a size. */
function terminal(columns: number, rows: number): Terminal {
  return {
    columns,
    rows,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    drainInput: async () => {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
}

/** A row without its colours and links. */
const plain = (row: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the escapes are what is taken out
  row.replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x07]*\x07/g, "");
/** What Pi draws a selection with, around it. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escapes are what is read
const LIT = /\x1b\[7m(.*)\x1b\[27m/;

/** What of Pi's screen a test reaches past its types. */
type Inner = {
  altScreenActive: boolean;
  contentChanged: boolean;
  doRender(): void;
  handleViewportInput(data: string): unknown;
};

/**
 * The installed Pi's fullscreen screen, which is handed what a terminal sends
 * for the mouse and copies as it does for the user: when an upgrade selects
 * another way, these tests say so.
 */
function screenOf(columns: number, height: number) {
  const copied: string[] = [];
  const screen = new TuiAltScreen(
    terminal(columns, height),
    undefined,
    undefined,
    {
      copySelection: async (text: string) => {
        copied.push(text);
        return true;
      },
    },
  );
  const inner = screen as unknown as Inner;
  const frame = () => {
    inner.altScreenActive = true;
    inner.contentChanged = true;
    inner.doRender();
    return screen.getScreenLines();
  };
  const mouse = (button: number, x: number, y: number, release = false) =>
    inner.handleViewportInput(
      `\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`,
    );
  const press = (x: number, y: number) => mouse(0, x, y);
  const release = (x: number, y: number) => mouse(0, x, y, true);
  /** A press at `from`, the pointer moved to `to` with the button held, and let go there. */
  const drag = (from: [number, number], to: [number, number]) => {
    press(...from);
    mouse(32, ...to);
    release(...to);
  };
  /** As many clicks on one cell as `times`, each soon after the other. */
  const click = (x: number, y: number, times = 1) => {
    for (let i = 0; i < times; i++) {
      press(x, y);
      release(x, y);
    }
  };
  /** The cells the frame draws as selected, row for row, as their text. */
  const lit = () =>
    frame()
      .map((row) => LIT.exec(row)?.[1])
      .filter((text) => text !== undefined)
      .map((text) => plain(text).trimEnd())
      .join("\n");
  /** The frame without its colours. */
  const rows = () => frame().map(plain);
  /** Where `text` is on screen: its first cell. */
  const find = (text: string): [number, number] => {
    const all = rows();
    const y = all.findIndex((row) => row.includes(text));
    if (y < 0) throw new Error(`not on screen: ${text}\n${all.join("\n")}`);
    return [(all[y] as string).indexOf(text), y];
  };
  return {
    screen,
    tui: screen as unknown as TUI,
    copied,
    frame,
    press,
    release,
    mouse,
    drag,
    click,
    lit,
    rows,
    find,
  };
}

const NAMES = [
  "handleSelectionMouseEvent",
  "getSelectionPoint",
  "getSelectionColumns",
  "getSelectionBounds",
  "getActiveSelectionText",
] as const;
type Methods = Record<(typeof NAMES)[number], unknown>;
const methods = (of: object): Methods =>
  Object.fromEntries(
    NAMES.map((name) => [name, (of as Methods)[name]]),
  ) as Methods;
/** Pi's own, read before anything here wraps them. */
const PIS = methods(TuiAltScreen.prototype);
/** Which of Pi's methods its class has not as Pi made them. */
const wrapped = () =>
  NAMES.filter(
    (name) =>
      (TuiAltScreen.prototype as unknown as Methods)[name] !== PIS[name],
  );

/** What of ours `on` has as its own. */
const left = (on: object) =>
  Object.getOwnPropertySymbols(on).filter((key) =>
    key.description?.startsWith("orca.pi/"),
  );

/** Whatever a test confined, let go after it: the next one begins with Pi's own. */
const letGo: Confined[] = [];
const confining = (tui: TUI, areas: () => readonly Area[]) => {
  const one = confine(tui, areas);
  letGo.push(one);
  return one;
};
/** What ends the editors a test made, for a test that failed before it did. */
const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  for (const one of letGo.splice(0)) one.free();
  expect(wrapped()).toEqual([]);
});

describe("a selection on a screen of fixed rows", () => {
  const pad = (text: string, width: number) => text.padEnd(width);
  const ROWS = [
    `${pad(" chat one", 30)}│ plan one`,
    `${pad(" chat two", 30)}│ plan two`,
    `${pad(" chat three", 30)}│ plan three`,
    `           ╭${"─".repeat(40)}╮`,
    `╭────────╮ │${pad(" fix the login", 40)}│`,
    `│ INSERT │ │${pad(" and the logout", 40)}│`,
    `╰────────╯ ╰${"─".repeat(40)}╯`,
  ];
  const CHAT: Area = { id: "chat", x: 0, y: 0, width: 30, height: 3 };
  const PLAN: Area = { id: "plan", x: 31, y: 0, width: 29, height: 3 };
  const INPUT: Area = { id: "input", x: 13, y: 4, width: 38, height: 2 };

  /** Pi's screen with those rows as its whole layout, in which it knows no column. */
  function fixed(areas: () => readonly Area[] = () => [CHAT, PLAN, INPUT]) {
    const made = screenOf(60, ROWS.length);
    const clicks: string[] = [];
    const root: Component = {
      render: () => ROWS,
      invalidate() {},
      handleMouse: (event) => {
        if (event.type !== "click") return undefined;
        clicks.push(`${event.x},${event.y}`);
        return { handled: true };
      },
    };
    made.screen.setLayoutRoot(root);
    const { free } = confining(made.tui, areas);
    made.frame();
    return { ...made, free, clicks };
  }

  it("is the installed Pi's own, wrapped", () => {
    const { tui, free } = fixed();
    expect(confined(tui)).toBe(true);
    expect(wrapped()).toEqual(NAMES);
    // Another screen of the class, whose areas nobody says, is Pi's as it was.
    const other = screenOf(60, ROWS.length);
    other.screen.setLayoutRoot({ render: () => ROWS, invalidate() {} });
    other.frame();
    expect(confined(other.tui)).toBe(false);
    other.drag([1, 0], [10, 1]);
    expect(other.copied[0]).toContain("│ plan one");
    free();
    expect(confined(tui)).toBe(false);
    expect(wrapped()).toEqual([]);
    expect(left(tui)).toEqual([]);
    expect(left(TuiAltScreen.prototype)).toEqual([]);
  });

  it("takes whole rows where Pi selects by itself", () => {
    const { free, drag, copied, lit } = fixed();
    free();
    drag([1, 0], [10, 2]);
    expect(copied).toEqual([
      "chat one                     │ plan one\n chat two                     │ plan two\n chat three",
    ]);
    expect(lit()).toBe(copied[0]);
  });

  it.each<[string, [number, number], [number, number], string]>([
    ["the chat", [1, 0], [10, 2], "chat one\n chat two\n chat three"],
    ["the document", [32, 0], [45, 2], "plan one\n plan two\n plan three"],
    ["the input", [13, 4], [27, 5], "fix the login\nand the logout"],
    ["the chat, upwards", [10, 2], [1, 0], "chat one\n chat two\n chat three"],
  ])("keeps one in %s to it", (_name, from, to, text) => {
    const { drag, copied, lit } = fixed();
    drag(from, to);
    expect(copied).toEqual([text]);
    expect(lit()).toBe(text);
  });

  it.each<[string, [number, number], [number, number], string]>([
    ["right of the chat", [1, 0], [50, 1], "chat one\n chat two"],
    ["under the document", [32, 1], [59, 6], "plan two\n plan three"],
    ["under the input", [13, 4], [59, 6], "fix the login\nand the logout"],
    ["over the input", [20, 5], [0, 0], "fix the login\nand the"],
  ])("keeps it there when the pointer is let go %s", (_n, from, to, text) => {
    const { drag, copied, lit, press, mouse, release } = fixed();
    drag(from, to);
    expect(copied).toEqual([text]);
    expect(lit()).toBe(text);
    // Let go at another place than the last one the pointer was seen at.
    press(...from);
    mouse(32, from[0] + 1, from[1]);
    release(...to);
    expect(copied).toEqual([text, text]);
  });

  it("takes a word on a double click and the area's row on a triple one", () => {
    const { click, copied, lit } = fixed();
    click(18, 4, 2);
    expect(copied).toEqual(["the"]);
    expect(lit()).toBe("the");
    click(18, 4, 1);
    expect(copied).toEqual(["the", "fix the login"]);
    expect(lit()).toBe("fix the login");
  });

  it("takes a word on a double click on its first letter too", () => {
    const { click, copied, lit, clicks } = fixed();
    // Pi alone takes a release where the word begins for a click, and selects nothing.
    for (const [x, word] of [
      [13, "fix"],
      [17, "the"],
      [21, "login"],
    ] as const) {
      click(x, 4, 2);
      expect(copied.at(-1)).toBe(word);
      expect(lit()).toBe(word);
    }
    expect(copied).toHaveLength(3);
    // Only the first click of each pair was one.
    expect(clicks).toEqual(["13,4", "17,4", "21,4"]);
  });

  it("takes only the chat's part of a row on a triple click there", () => {
    const { click, copied } = fixed();
    click(3, 1, 3);
    expect(copied.at(-1)).toBe(" chat two");
  });

  it("leaves a press outside every area to Pi", () => {
    const { drag, copied, lit } = fixed();
    // The mode's box, and from there into the input.
    drag([2, 5], [30, 5]);
    expect(copied).toEqual(["INSERT │ │ and the logout"]);
    expect(lit()).toBe(copied[0]);
  });

  it("hands a click without a drag on to what is under it, as Pi does", () => {
    const { click, clicks, copied } = fixed();
    click(18, 4);
    click(3, 1);
    expect(clicks).toEqual(["18,4", "3,1"]);
    expect(copied).toEqual([]);
  });

  it("leaves what is selected when the right button is pressed", () => {
    const { drag, mouse, screen } = fixed();
    drag([1, 0], [10, 1]);
    mouse(2, 40, 2);
    mouse(2, 40, 2, true);
    expect(
      (
        screen as unknown as { getActiveSelectionText(): string | undefined }
      ).getActiveSelectionText(),
    ).toBe("chat one\n chat two");
  });

  it("drops a selection whose area is not where it was, and paints none", () => {
    let areas: Area[] = [CHAT, PLAN, INPUT];
    const { drag, lit, screen, copied } = fixed(() => areas);
    drag([13, 4], [27, 5]);
    expect(lit()).toBe("fix the login\nand the logout");
    // The draft grew by a row: the same cells are other text now.
    areas = [CHAT, PLAN, { ...INPUT, y: 3, height: 3 }];
    expect(lit()).toBe("");
    expect(screen.hasActiveSelection()).toBe(false);
    areas = [CHAT, PLAN, INPUT];
    expect(lit()).toBe("");
    expect(copied).toHaveLength(1);
    // One that is gone while the button is held ends there.
    const held = fixed(() => areas);
    held.press(1, 0);
    held.mouse(32, 10, 1);
    areas = [PLAN, INPUT];
    held.mouse(32, 10, 2);
    held.release(10, 2);
    expect(held.lit()).toBe("");
    expect(held.copied).toEqual([]);
  });

  it("keeps one whose area an unlike frame left as it was", () => {
    let areas: Area[] = [CHAT, PLAN, INPUT];
    const { drag, lit } = fixed(() => areas);
    drag([32, 0], [45, 2]);
    areas = [{ ...CHAT }, { ...PLAN }, { ...INPUT, height: 1 }];
    expect(lit()).toBe("plan one\n plan two\n plan three");
  });

  it("takes an area only where the screen has it", () => {
    const { drag, copied } = fixed(() => [
      { ...CHAT, holds: (screen) => screen[0]?.includes("no such") === true },
    ]);
    drag([1, 0], [10, 1]);
    expect(copied[0]).toContain("│ plan one");
  });

  it("leaves it to Pi where the areas cannot be said", () => {
    const { drag, copied, lit } = fixed(() => {
      throw new Error("no areas");
    });
    drag([1, 0], [10, 1]);
    expect(copied).toEqual([
      "chat one                     │ plan one\n chat two",
    ]);
    expect(lit()).toBe(copied[0]);
  });

  /** A screen of a class of its own, which a test may shape as it likes. */
  function ofClass(shape: (proto: object) => void) {
    class Other extends TuiAltScreen {}
    shape(Other.prototype);
    const copied: string[] = [];
    const screen = new Other(terminal(60, ROWS.length), undefined, undefined, {
      copySelection: async (text: string) => {
        copied.push(text);
        return true;
      },
    });
    screen.setLayoutRoot({ render: () => ROWS, invalidate() {} });
    const inner = screen as unknown as Inner;
    inner.altScreenActive = true;
    inner.contentChanged = true;
    inner.doRender();
    const mouse = (button: number, x: number, y: number, release = false) =>
      inner.handleViewportInput(
        `\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`,
      );
    return {
      tui: screen as unknown as TUI,
      proto: Other.prototype as object,
      copied,
      drag(from: [number, number], to: [number, number]) {
        mouse(0, ...from);
        mouse(32, ...to);
        mouse(0, ...to, true);
      },
    };
  }
  const define = (proto: object, name: string, value: unknown, fixed = false) =>
    Object.defineProperty(proto, name, {
      configurable: !fixed,
      writable: true,
      value,
    });

  it("changes nothing of a screen that is not laid out as it knows", () => {
    const plain = { getSelectionColumns() {} };
    expect(() =>
      confining(plain as unknown as TUI, () => []).free(),
    ).not.toThrow();
    expect(confined(plain as unknown as TUI)).toBe(false);
    // One method takes other arguments than the installed Pi's.
    const other = function (this: unknown, event: unknown) {
      return (PIS.getSelectionPoint as (event: unknown) => unknown).call(
        this,
        event,
      );
    };
    const odd = ofClass((proto) => define(proto, "getSelectionPoint", other));
    const before = methods(odd.proto);
    confining(odd.tui, () => [CHAT]).free();
    confining(odd.tui, () => [CHAT]).follow();
    expect(confined(odd.tui)).toBe(false);
    expect(methods(odd.proto)).toEqual(before);
    expect(wrapped()).toEqual([]);
    expect(left(odd.tui)).toEqual([]);
    odd.drag([1, 0], [10, 1]);
    expect(odd.copied[0]).toContain("│ plan one");
  });

  it("wraps none where it cannot wrap all", () => {
    const theirs = function (this: unknown) {
      return (PIS.getSelectionBounds as () => unknown).call(this);
    };
    const firm = ofClass((proto) =>
      define(proto, "getSelectionBounds", theirs, true),
    );
    const before = methods(firm.proto);
    expect(() => confining(firm.tui, () => [CHAT])).not.toThrow();
    expect(confined(firm.tui)).toBe(false);
    expect(methods(firm.proto)).toEqual(before);
    expect(left(firm.proto)).toEqual([]);
    firm.drag([1, 0], [10, 1]);
    expect(firm.copied[0]).toContain("│ plan one");
    const closed = ofClass((proto) => Object.preventExtensions(proto));
    expect(() => confining(closed.tui, () => [CHAT])).not.toThrow();
    expect(confined(closed.tui)).toBe(false);
  });

  it("puts back what the class had as its own", () => {
    const theirs = function (this: unknown) {
      return (PIS.getSelectionBounds as () => unknown).call(this);
    };
    const one = ofClass((proto) => define(proto, "getSelectionBounds", theirs));
    const before = methods(one.proto);
    const { free } = confining(one.tui, () => [CHAT]);
    expect(confined(one.tui)).toBe(true);
    expect(NAMES.every((name) => Object.hasOwn(one.proto, name))).toBe(true);
    // The class it is of is wrapped, and not Pi's above it.
    expect(wrapped()).toEqual([]);
    one.drag([1, 0], [50, 1]);
    expect(one.copied).toEqual(["chat one\n chat two"]);
    free();
    expect(methods(one.proto)).toEqual(before);
    expect(NAMES.filter((name) => Object.hasOwn(one.proto, name))).toEqual([
      "getSelectionBounds",
    ]);
    expect(left(one.proto)).toEqual([]);
  });

  it("never wraps its own wrappers, over a re-import neither", async () => {
    const { tui, drag, copied, lit } = fixed();
    const first = confining(tui, () => [PLAN]);
    const once = methods(TuiAltScreen.prototype);
    vi.resetModules();
    const again = await import("../../../src/core/modal/selection.ts");
    expect(again.confine).not.toBe(confine);
    // The load before is still told that its screen is wrapped.
    expect(confined(tui)).toBe(true);
    const second = again.confine(tui, () => [CHAT]);
    // Pi's own was put back before the new load wrapped it.
    for (const name of NAMES)
      expect((TuiAltScreen.prototype as unknown as Methods)[name]).not.toBe(
        once[name],
      );
    // What an editor of the load before lets go of is no more its own.
    first.free();
    expect(again.confined(tui)).toBe(true);
    drag([1, 0], [50, 1]);
    expect(copied).toEqual(["chat one\n chat two"]);
    expect(lit()).toBe("chat one\n chat two");
    second.free();
    // Pi's own, and nothing of any load between it and the screen.
    expect(wrapped()).toEqual([]);
    drag([1, 0], [50, 1]);
    expect(copied[1]).toContain("│ plan one");
  });

  it("leaves a selection in a scroll view of Pi's as Pi makes it", () => {
    const transcript = new Text(
      Array.from({ length: 30 }, (_, i) => `said ${i + 1} here`).join("\n"),
      0,
      0,
    );
    const none: Component = { render: () => [], invalidate() {} };
    const build = (wrap: boolean) => {
      const made = screenOf(60, 12);
      const { root } = createChatViewport({
        document: transcript,
        pendingMessages: none,
        status: none,
        editor: new Text("dock one\ndock two", 0, 0),
        footer: none,
      });
      made.screen.setLayoutRoot(root);
      // An area over the transcript: Pi's column there comes first.
      if (wrap)
        confining(made.tui, () => [
          { id: "chat", x: 2, y: 0, width: 5, height: 4 },
        ]);
      made.frame();
      // From inside the area: there alone would it be kept to it.
      made.drag([2, 1], [8, 3]);
      return { copied: made.copied, lit: made.lit() };
    };
    const pis = build(false);
    expect(pis.copied[0]).toMatch(/^id \d+ here\nsaid \d+ here\nsaid \d+ h$/);
    expect(build(true)).toEqual(pis);
  });

  it("takes an area in an overlay only where that is what the pointer is over", () => {
    const made = screenOf(60, ROWS.length);
    made.screen.setLayoutRoot({ render: () => ROWS, invalidate() {} });
    const sheet: Component = {
      render: () => ["over one  ║ side one", "over two  ║ side two"],
      invalidate() {},
    };
    const note: Component = { render: () => ["NOTE"], invalidate() {} };
    made.screen.showOverlay(sheet, {
      row: 0,
      col: 0,
      width: 20,
      nonCapturing: true,
    });
    const top = made.screen.showOverlay(note, {
      row: 1,
      col: 2,
      width: 4,
      nonCapturing: true,
    });
    confining(made.tui, () => [
      { id: "left", x: 0, y: 0, width: 9, height: 2, over: sheet },
      // The layout's, which the sheet covers there.
      { id: "under", x: 0, y: 0, width: 4, height: 1 },
    ]);
    made.frame();
    made.drag([0, 0], [15, 1]);
    // What lies over a part of it is what the screen has there.
    expect(made.copied).toEqual(["over one\novNOTEwo"]);
    expect(made.lit()).toBe("over one\novNOTEwo");
    // Another overlay lies over the area: the press is on that one.
    made.drag([3, 1], [15, 1]);
    expect(made.copied[1]).toBe("OTEwo  ║ side");
    // And once the sheet is hidden, what began in it is gone.
    made.drag([0, 0], [15, 1]);
    top.hide();
    made.screen.hideOverlay();
    expect(made.lit()).toBe("");
  });
});

const identity = (text: string) => text;
const theme = {
  fg: (_color: string, text: string) => text,
  bold: identity,
  inverse: identity,
  style: identity,
} as unknown as Theme;
const editorTheme = {
  borderColor: identity,
  selectList: {
    selectedPrefix: identity,
    selectedText: identity,
    description: identity,
    scrollInfo: identity,
    noMatch: identity,
  },
} as unknown as EditorTheme;
const keybindings = () =>
  new TuiKeybindingsManager({
    ...TUI_KEYBINDINGS,
    "app.interrupt": { defaultKeys: "escape", description: "Cancel" },
  }) as unknown as KeybindingsManager;

const lines = (name: string, count: number) =>
  new Text(
    Array.from({ length: count }, (_, i) => `${name} ${i + 1}`).join("\n"),
    0,
    0,
  );

/**
 * The modal editor in the installed Pi's fullscreen layout, as Pi mounts it:
 * the chat, the container of the editor, the footer. The editor is handed
 * what Pi hands it: no renderer, but Pi's own reference to whichever renderer
 * there is at the moment.
 */
function pi(columns = 160, rows = 24, previous?: EditorFactory) {
  const made = screenOf(columns, rows);
  const ctx = {
    ui: { theme, notify() {} },
    abort() {},
  } as unknown as ExtensionContext;
  const factory = modalEditorFactory(ctx, previous);
  disposals.push(() => factory.dispose());
  const chat = lines("hub", 60);
  const holder = new Container();
  const footer = new Text("footer", 0, 0);
  const none: Component = { render: () => [], invalidate() {} };
  /** Mounts all of it in `screen`, as Pi does in a renderer it made. */
  const mount = (screen: TUI) => {
    screen.addChild(chat);
    screen.addChild(holder);
    screen.addChild(footer);
    (screen as Partial<TuiAltScreen>).setLayoutRoot?.(
      createChatViewport({
        document: chat,
        pendingMessages: none,
        status: none,
        editor: holder,
        footer,
      }).root,
    );
  };
  mount(made.tui);
  let renderer: TUI = made.tui;
  const reference = createInteractiveTuiReference(
    () => renderer as never,
  ) as unknown as TUI;
  const make = () => {
    const editor = factory(
      reference,
      editorTheme,
      keybindings(),
    ) as CustomEditor;
    holder.clear();
    holder.addChild(editor);
    editor.focused = true;
    return editor;
  };
  let editor = make();
  return {
    ...made,
    holder,
    reference,
    get editor() {
      return editor;
    },
    type(...keys: string[]) {
      for (const key of keys) editor.handleInput(key);
      made.frame();
    },
    /** What Pi does on a `/reload`: the factory of a new load makes the editor. */
    reload() {
      factory.dispose();
      editor = make();
      made.frame();
    },
    /** What Pi does as the user changes its mode: another renderer, with all that was in this one. */
    become(next: TUI) {
      renderer.clear();
      (renderer as Partial<TuiAltScreen>).setLayoutRoot?.(undefined);
      renderer = next;
      mount(next);
    },
    dispose: () => factory.dispose(),
  };
}

const NEWLINE = "\x1b[13;2u";

/** A room of ten numbered rows, and a plan beside them when `plan` says so. */
function roomOf(plan: boolean): Room {
  const document = {
    id: "plan",
    title: "The plan",
    text: Array.from({ length: 30 }, (_, i) => `step ${i + 1}`).join("\n\n"),
  };
  const presents: Presents = {
    keys: { p: "plan" },
    offered: () => (plan ? document : undefined),
    byKey: () => document,
  };
  return {
    id: "r1",
    input: { draft: "", history: [] },
    place: { cwd: "/r1" },
    statuses: new Map(),
    autocomplete: {
      getSuggestions: async () => ({ items: [], prefix: "" }),
      applyCompletion: (lines, cursorLine, cursorCol) => ({
        lines,
        cursorLine,
        cursorCol,
      }),
    },
    presents,
    send: () => undefined,
    act: () => undefined,
    render: (_width, height) =>
      Array.from({ length: height }, (_, i) => ` room says ${i + 1}`),
    scroll() {},
    say() {},
  };
}

describe("a selection around the modal editor", () => {
  let h: ReturnType<typeof pi>;
  beforeEach(() => {
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    registerMode(createInsertMode());
    h = pi();
  });
  afterEach(() => {
    leaveRoom();
    presentInHub(undefined);
    h.dispose();
  });

  it("is kept to the text of a draft, without the mode's box and the borders", () => {
    h.type("i", ..."fix the login", NEWLINE, ..."and the logout");
    const [x, y] = h.find("fix the login");
    expect(h.rows()[y + 1]).toMatch(/^│ INSERT │ │ and the logout +│$/);
    h.drag([x, y], [159, y + 2]);
    expect(h.copied).toEqual(["fix the login\nand the logout"]);
    expect(h.lit()).toBe("fix the login\nand the logout");
    h.click(x + 5, y + 1, 3);
    expect(h.copied.at(-1)).toBe("and the logout");
    expect(h.lit()).toBe("and the logout");
    // From the mode's box it is Pi's rows, as before.
    h.drag([2, y + 1], [x + 3, y + 1]);
    expect(h.copied.at(-1)).toBe("INSERT │ │ and");
  });

  it("is kept to the draft in normal mode and on a terminal with no room for the mode's box", () => {
    h.type("i", ..."one two", NEWLINE, ..."three", "\x1b");
    const [x, y] = h.find("one two");
    h.drag([x, y], [159, y + 1]);
    expect(h.copied).toEqual(["one two\nthree"]);
    const narrow = pi(30, 12);
    narrow.type("i", ..."one two", NEWLINE, ..."three");
    const at = narrow.find("one two");
    expect(narrow.rows()[at[1]]).toMatch(/^│ one two +│$/);
    narrow.drag([0, at[1]], [29, at[1] + 1]);
    expect(narrow.copied[0]).toMatch(/^│ one two +│\n│ three +│$/);
    narrow.drag(at, [29, at[1] + 1]);
    expect(narrow.copied[1]).toBe("one two\nthree");
    narrow.dispose();
  });

  it("is dropped when the draft grows under it", () => {
    h.type("i", ..."one", NEWLINE, ..."two");
    const [x, y] = h.find("one");
    h.drag([x, y], [x + 2, y + 1]);
    expect(h.lit()).toBe("one\ntwo");
    h.type(NEWLINE, ..."three");
    expect(h.lit()).toBe("");
    expect(h.screen.hasActiveSelection()).toBe(false);
  });

  it("is Pi's around a draft that Pi put a dialog in the place of", () => {
    h.type("i", ..."one two");
    const [x, y] = h.find("one two");
    const row = h.rows()[y] as string;
    // As tall as the editor was, and with its borders where they were.
    h.holder.clear();
    h.holder.addChild(new Text(`a dialog\n${row}\nits last row`, 0, 0));
    expect(h.rows()[y]).toBe(row);
    h.drag([x, y], [x + 2, y + 1]);
    expect(h.copied).toEqual([`${row.slice(x)}\nits last row`]);
  });

  it("is Pi's where the screen has not the input's borders around the draft", () => {
    h.type("i", ..."one", NEWLINE, ..."two");
    const [x, y] = h.find("one");
    // Something of another extension's lies over the left border.
    h.screen.showOverlay(
      { render: () => ["!", "!"], invalidate() {} },
      { row: y, col: x - 2, width: 1, nonCapturing: true },
    );
    h.frame();
    h.drag([x, y], [x + 2, y + 1]);
    expect(h.copied).toEqual([
      expect.stringMatching(/^one +│\n│ INSERT │ ! two$/),
    ]);
  });

  it("is kept to a room's chat or to the document beside it", () => {
    enterRoom(roomOf(true));
    h.type("i");
    const rows = h.rows();
    expect(rows[2]).toMatch(/^ room says 3 +│ step 1/);
    const chat = h.find("room says 3");
    h.drag(chat, [150, chat[1] + 2]);
    expect(h.copied).toEqual(["room says 3\n room says 4\n room says 5"]);
    expect(h.lit()).toBe(h.copied[0]);
    const step = h.find("step 2");
    // Down into the input, and left over the chat.
    h.drag([step[0] - 1, 0], [3, 23]);
    const plan = h.copied[1] as string;
    expect(plan).toMatch(/^ The plan\n/);
    expect(plan).toContain("\n step 2\n");
    expect(plan).not.toMatch(/room|│|INSERT|─/);
    expect(h.lit()).toBe(plan);
    h.click(step[0] + 1, step[1], 3);
    expect(h.copied.at(-1)).toBe(" step 2");
  });

  /** Something to read beside Pi's own chat. */
  function plan(id = "plan") {
    const document = {
      id,
      title: "The plan",
      text: Array.from({ length: 30 }, (_, i) => `step ${i + 1}`).join("\n\n"),
    };
    presentInHub({
      keys: {},
      offered: () => document,
      byKey: () => document,
    });
    h.type("i");
    expect(h.rows()[2]).toMatch(/^hub \d+ +│ step 1/);
  }

  it("is kept to the document beside Pi's own chat from its title, which no scroll view has", () => {
    plan();
    const title = h.find("The plan");
    const step = h.find("step 2");
    h.drag(title, [150, step[1]]);
    const text = h.copied[0] as string;
    expect(text).toMatch(/^The plan\n/);
    expect(text).toMatch(/\n step 2$/);
    expect(text).not.toMatch(/hub|│/);
    expect(h.lit()).toBe(text);
    // Leftwards, over the chat: it ends where the document does.
    h.drag([title[0] + 3, title[1]], [0, title[1]]);
    expect(h.copied.at(-1)).toBe(" The");
    h.click(title[0] + 1, title[1], 3);
    expect(h.copied.at(-1)).toBe(" The plan");
    // In the chat and in the document's text Pi keeps it to the column by itself.
    h.drag([0, 3], [159, 5]);
    expect(h.copied.at(-1)).toMatch(/^hub \d+\nhub \d+\nhub \d+$/);
    h.drag(step, [0, step[1] + 2]);
    expect(h.copied.at(-1)).not.toMatch(/hub|│/);
  });

  it("is kept to the chat or the document beside it while an overlay is up", () => {
    plan();
    // Pi keeps a selection to no scroll view then.
    h.screen.showOverlay(
      { render: () => ["NOTE"], invalidate() {} },
      { row: 0, col: 60, width: 4, nonCapturing: true },
    );
    h.frame();
    h.drag([0, 3], [159, 5]);
    expect(h.copied[0]).toMatch(/^hub \d+\nhub \d+\nhub \d+$/);
    expect(h.lit()).toBe(h.copied[0]);
    const step = h.find("step 2");
    h.drag(step, [0, step[1] + 2]);
    expect(h.copied[1]).toMatch(/^step 2\n\n$|^step 2\n\n step 3$|^step 2$/);
    expect(h.copied[1]).not.toMatch(/hub|│/);
    expect(h.lit()).toBe(h.copied[1]);
    // What began in the document ends when another one is shown there.
    h.drag(step, [159, step[1] + 2]);
    expect(h.screen.hasActiveSelection()).toBe(true);
    plan("spec");
    expect(h.screen.hasActiveSelection()).toBe(false);
    // And without the editor it is whole rows again.
    h.dispose();
    h.drag([0, 3], [159, 5]);
    expect(h.copied.at(-1)).toMatch(/│/);
  });

  it("ends beside Pi's own chat when a mode's screen comes over it", () => {
    registerMode({
      name: "view",
      entryKey: "v",
      handleInput() {},
      renderScreen: (_width, height) =>
        Array.from({ length: height }, (_, i) => `view row ${i + 1}`),
    });
    plan();
    h.type("\x1b");
    const title = h.find("The plan");
    h.press(...title);
    h.mouse(32, 150, title[1] + 3);
    expect(h.screen.hasActiveSelection()).toBe(true);
    h.type("v");
    expect(h.rows()[0]).toMatch(/^view row 1/);
    h.release(150, title[1] + 3);
    expect(h.copied).toEqual([]);
    expect(h.screen.hasActiveSelection()).toBe(false);
  });

  it("ends one of Pi's own in its chat when a mode's screen comes over it", () => {
    registerMode({
      name: "view",
      entryKey: "v",
      handleInput() {},
      renderScreen: (_width, height) =>
        Array.from({ length: height }, (_, i) => `view row ${i + 1}`),
    });
    h.frame();
    h.press(0, 3);
    h.mouse(32, 150, 5);
    expect(h.screen.hasActiveSelection()).toBe(true);
    h.type("v");
    expect(h.screen.hasActiveSelection()).toBe(false);
    h.release(150, 5);
    expect(h.copied).toEqual([]);
  });

  it("keeps one when something to read comes that no screen shows", () => {
    // Too narrow for a document beside the chat.
    const narrow = pi(100, 24);
    narrow.type("i", ..."one two");
    const at = narrow.find("one two");
    narrow.drag(at, [at[0] + 2, at[1]]);
    expect(narrow.copied).toEqual(["one"]);
    const document = { id: "plan", title: "The plan", text: "step 1" };
    presentInHub({
      keys: {},
      offered: () => document,
      byKey: () => document,
    });
    narrow.frame();
    expect(narrow.rows().join("\n")).not.toContain("The plan");
    expect(narrow.screen.hasActiveSelection()).toBe(true);
    narrow.dispose();
  });

  it("ends one of Pi's own in its chat or the document when that is another's place", () => {
    // With nothing beside either chat, so that Pi's layout stays as it is.
    h.type("i");
    h.drag([0, 3], [150, 5]);
    expect(h.copied).toEqual([expect.stringMatching(/^hub \d+\nhub \d+\nhub/)]);
    expect(h.screen.hasActiveSelection()).toBe(true);
    enterRoom(roomOf(false));
    expect(h.screen.hasActiveSelection()).toBe(false);
    leaveRoom();
    h.copied.length = 0;
    plan();
    // In the chat, which Pi keeps to its column and scrolls by itself.
    h.drag([0, 3], [150, 5]);
    expect(h.copied).toHaveLength(1);
    expect(h.screen.hasActiveSelection()).toBe(true);
    // The same document, said again, changes nothing of it.
    viewerChanged();
    h.frame();
    expect(h.screen.hasActiveSelection()).toBe(true);
    enterRoom(roomOf(true));
    expect(h.screen.hasActiveSelection()).toBe(false);
    h.frame();
    const chat = h.find("room says 3");
    h.press(...chat);
    h.mouse(32, 20, chat[1] + 1);
    leaveRoom();
    expect(h.screen.hasActiveSelection()).toBe(false);
    h.release(20, chat[1] + 1);
    // In the document's text, with another one shown before the pointer is let go.
    h.type("i");
    const step = h.find("step 2");
    h.press(...step);
    h.mouse(32, 150, step[1] + 2);
    expect(h.screen.hasActiveSelection()).toBe(true);
    plan("spec");
    h.release(150, step[1] + 2);
    expect(h.screen.hasActiveSelection()).toBe(false);
    expect(h.copied).toHaveLength(1);
  });

  it("is kept to the rows of a room that has no document beside it", () => {
    enterRoom(roomOf(false));
    h.type("i");
    const chat = h.find("room says 3");
    const last = h.rows().findLastIndex((row) => row.includes("room says"));
    h.drag(chat, [150, 23]);
    const text = h.copied[0] as string;
    expect(text.split("\n")).toHaveLength(last - chat[1] + 1);
    expect(text).not.toMatch(/INSERT|╭|footer/);
    expect(h.lit()).toBe(text);
  });

  it("is Pi's under a mode's screen, and one from before it is dropped", () => {
    registerMode({
      name: "view",
      entryKey: "v",
      handleInput() {},
      inRoom: true,
      renderScreen: (_width, height) =>
        Array.from({ length: height }, (_, i) => `view row ${i + 1} │ more`),
    });
    enterRoom(roomOf(true));
    h.frame();
    const chat = h.find("room says 3");
    h.drag(chat, [20, chat[1] + 1]);
    expect(h.screen.hasActiveSelection()).toBe(true);
    h.type("v");
    expect(h.screen.hasActiveSelection()).toBe(false);
    h.drag([0, 2], [150, 3]);
    expect(h.copied.at(-1)).toBe("view row 3 │ more\nview row 4 │ more");
  });

  it("is dropped when the user goes out of the room", () => {
    enterRoom(roomOf(true));
    h.frame();
    const step = h.find("step 1");
    h.drag(step, [150, step[1] + 2]);
    expect(h.screen.hasActiveSelection()).toBe(true);
    leaveRoom();
    h.frame();
    expect(h.screen.hasActiveSelection()).toBe(false);
  });

  it("ends when the input is another conversation's, with the pointer still down", () => {
    h.type("i", ..."hub draft");
    h.type("\x1b");
    enterRoom(roomOf(false));
    h.type("i", ..."room text");
    const [x, y] = h.find("room text");
    h.press(x, y);
    h.mouse(32, x + 8, y);
    expect(h.lit()).toBe("room text");
    // Out, to a draft as large at the same place, and no frame yet.
    leaveRoom();
    h.release(x + 8, y);
    expect(h.copied).toEqual([]);
    expect(h.find("hub draft")).toEqual([x, y]);
    expect(h.lit()).toBe("");
    expect(h.screen.hasActiveSelection()).toBe(false);
  });

  it("ends when the chat is another room's, or the document another one", () => {
    enterRoom(roomOf(true));
    h.type("i");
    const chat = h.find("room says 3");
    h.press(...chat);
    h.mouse(32, 20, chat[1] + 1);
    expect(h.lit()).toBe("room says 3\n room says 4");
    // Straight into a room that draws the same rows at the same size.
    enterRoom({ ...roomOf(true), id: "r2" });
    h.release(20, chat[1] + 1);
    expect(h.copied).toEqual([]);
    expect(h.lit()).toBe("");
    // The same room with another thing to read beside its chat.
    const step = h.find("step 1");
    h.drag(step, [150, step[1] + 2]);
    expect(h.copied).toHaveLength(1);
    expect(h.screen.hasActiveSelection()).toBe(true);
    const other = { id: "spec", title: "The plan", text: "step 1\n\nstep 2" };
    enterRoom({
      ...roomOf(true),
      id: "r2",
      presents: { keys: {}, offered: () => other, byKey: () => other },
    });
    h.frame();
    expect(h.screen.hasActiveSelection()).toBe(false);
    expect(h.lit()).toBe("");
  });

  it("is Pi's again once the editor is gone, and wrapped once after a reload", () => {
    expect(confined(h.tui)).toBe(true);
    expect(confined(h.reference)).toBe(true);
    const once = methods(TuiAltScreen.prototype);
    h.reload();
    expect(confined(h.tui)).toBe(true);
    // The editor that went put Pi's own back, and the one that came wrapped that.
    expect(wrapped()).toEqual(NAMES);
    for (const name of NAMES)
      expect((TuiAltScreen.prototype as unknown as Methods)[name]).not.toBe(
        once[name],
      );
    h.type("i", ..."one", NEWLINE, ..."two");
    const [x, y] = h.find("one");
    h.drag([x, y], [159, y + 1]);
    expect(h.copied).toEqual(["one\ntwo"]);
    h.dispose();
    expect(confined(h.tui)).toBe(false);
    expect(wrapped()).toEqual([]);
    expect(left(h.tui)).toEqual([]);
    h.drag([x, y], [159, y + 1]);
    expect(h.copied[1]).toMatch(/│$/);
  });

  it("ends a selection with the editor, so that none is left to copy whole rows", () => {
    h.type("i", ..."one", NEWLINE, ..."two");
    const [x, y] = h.find("one");
    h.press(x, y);
    h.mouse(32, x + 2, y + 1);
    expect(h.screen.hasActiveSelection()).toBe(true);
    h.dispose();
    expect(h.screen.hasActiveSelection()).toBe(false);
    h.release(x + 2, y + 1);
    expect(h.copied).toEqual([]);
    expect(h.lit()).toBe("");
  });

  it("goes on in the renderer that Pi puts in the place of this one", () => {
    h.type("i", ..."one", NEWLINE, ..."two");
    const [x, y] = h.find("one");
    h.drag([x, y], [159, y + 1]);
    expect(h.copied).toEqual(["one\ntwo"]);
    // To Pi's regular mode, as its settings do: a renderer that selects nothing.
    const regular = new TuiMainScreen(terminal(160, 24)) as unknown as TUI;
    h.become(regular);
    expect(() => h.editor.render(160)).not.toThrow();
    expect(confined(h.reference)).toBe(false);
    // The one that went is Pi's as Pi made it, and so is its class.
    expect(confined(h.tui)).toBe(false);
    expect(left(h.tui)).toEqual([]);
    expect(h.screen.hasActiveSelection()).toBe(false);
    expect(wrapped()).toEqual([]);
    expect(left(regular)).toEqual([]);
    // And back to fullscreen: a renderer that was not there before.
    const next = screenOf(160, 24);
    h.become(next.tui);
    next.frame();
    expect(confined(next.tui)).toBe(true);
    expect(confined(h.reference)).toBe(true);
    expect(wrapped()).toEqual(NAMES);
    const at = next.find("one");
    next.drag(at, [159, at[1] + 1]);
    expect(next.copied).toEqual(["one\ntwo"]);
    expect(next.lit()).toBe("one\ntwo");
    // Once more: wrapped once, whatever came between.
    const third = screenOf(160, 24);
    h.become(third.tui);
    third.frame();
    expect(confined(next.tui)).toBe(false);
    third.drag(at, [159, at[1] + 1]);
    expect(third.copied).toEqual(["one\ntwo"]);
    h.dispose();
    expect(confined(third.tui)).toBe(false);
    expect(wrapped()).toEqual([]);
    for (const one of [h.tui, next.tui, third.tui])
      expect(left(one)).toEqual([]);
    third.drag(at, [159, at[1] + 1]);
    expect(third.copied[1]).toMatch(/│$/);
  });
});

describe("what is copied from a draft", () => {
  let h: ReturnType<typeof pi>;
  beforeEach(() => {
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    registerMode(createInsertMode());
    registerMode(createCmdMode());
    // The draft's text is 30 columns wide.
    h = pi(45, 30);
  });
  afterEach(() => {
    leaveRoom();
    h.dispose();
  });
  const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
  const LONG = "one two three four five six seven eight nine ten eleven twelve";
  /** The rows of the draft on screen, without what is around them. */
  const drawn = () =>
    h
      .rows()
      .filter((row) => row[11] === "│" && row.endsWith("│"))
      .map((row) => row.slice(13, -1).trimEnd());

  it("has no break where a long line only wraps on screen", () => {
    h.type("i", ...LONG);
    expect(drawn()).toEqual([
      "one two three four five six",
      "seven eight nine ten eleven",
      "twelve",
    ]);
    const [x, y] = h.find("one two");
    h.drag([x, y], [44, y + 2]);
    expect(h.copied).toEqual([LONG]);
    // What is highlighted is those rows, each to its end.
    expect(h.lit()).toBe(
      "one two three four five six\nseven eight nine ten eleven\ntwelve",
    );
    // In normal mode too, where a cell of the draft is drawn as the cursor.
    h.type("\x1b", "0");
    h.drag([x, y], [44, y + 2]);
    expect(h.copied).toEqual([LONG, LONG]);
  });

  it("is the characters between the two ends, with the breaks that were typed", () => {
    h.type("i", ...LONG, NEWLINE, NEWLINE, ..."the end");
    const [x, y] = h.find("one two");
    h.drag([x + 4, y], [x + 2, y + 4]);
    expect(h.copied).toEqual([`${LONG.slice(4)}\n\nthe`]);
    expect(h.lit()).toBe(
      "two three four five six\nseven eight nine ten eleven\ntwelve\n\nthe",
    );
    // Upwards, and within one row.
    h.drag([x + 10, y + 1], [x + 8, y]);
    expect(h.copied.at(-1)).toBe("three four five six seven eight");
    h.drag([x + 4, y], [x + 6, y]);
    expect(h.copied.at(-1)).toBe("two");
  });

  it("takes a word on a double click and a row of the draft on a triple one", () => {
    h.type("i", ...LONG);
    const [x, y] = h.find("seven");
    h.click(x + 8, y, 2);
    expect(h.copied).toEqual(["eight"]);
    h.click(x + 8, y, 1);
    // The space the line wraps at was typed.
    expect(h.copied.at(-1)).toBe("seven eight nine ten eleven ");
    expect(h.lit()).toBe("seven eight nine ten eleven");
  });

  it("takes a word on a double click on its first letter", () => {
    h.type("i", ..."one two three");
    const [x, y] = h.find("one two");
    h.click(x, y, 2);
    expect(h.copied).toEqual(["one"]);
    expect(h.lit()).toBe("one");
    h.click(x + 4, y, 2);
    expect(h.copied).toEqual(["one", "two"]);
    // One click selects nothing, there neither.
    h.click(x + 8, y);
    expect(h.copied).toHaveLength(2);
    expect(h.screen.hasActiveSelection()).toBe(false);
  });

  it("counts a wide character as the cells it takes, and never cuts one", () => {
    const wide = "日本語のテキスト 👩‍👩‍👧 and more words to wrap the line with";
    h.type("i", paste(wide));
    const [x, y] = h.find("日本語");
    expect(drawn()[0]).toBe("日本語のテキスト 👩‍👩‍👧 and more");
    // From the second cell of 本 to the first of the family.
    h.drag([x + 3, y], [x + 17, y]);
    expect(h.copied).toEqual(["本語のテキスト 👩‍👩‍👧"]);
    h.drag([x + 20, y], [x + 3, y + 1]);
    expect(h.copied.at(-1)).toBe("and more word");
  });

  it("knows a row that Pi draws with other characters than were typed", () => {
    // The Thai and the Lao AM vowel, each written as its two parts on screen.
    const typed = `น้ำ ນ້ຳ ${LONG}`;
    h.type("i", paste(typed));
    expect(drawn()).toHaveLength(3);
    expect(drawn()[0]).not.toContain("ำ");
    const [, y] = h.find("one two");
    h.drag([13, y], [44, y + 2]);
    expect(h.copied).toEqual([typed]);
    // From the second cell of the first word, which the screen lights whole.
    const all = h.rows()[y] as string;
    const cells = visibleWidth(all.slice(0, all.indexOf("one")));
    h.drag([14, y], [cells + 2, y]);
    expect(h.copied.at(-1)).toBe("น้ำ ນ້ຳ one");
  });

  it("copies a paste that is drawn as a marker as that marker", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    h.type("i", ..."see ", paste(lines), ..." here");
    const [x, y] = h.find("see [paste");
    h.drag([x, y], [44, y]);
    expect(h.copied).toEqual(["see [paste #1 +20 lines] here"]);
  });

  it("goes by the rows that a long draft is scrolled to", () => {
    const typed = Array.from({ length: 14 }, (_, i) => `row ${i} ${LONG}`);
    h.type("i", paste(typed.slice(0, 9).join("\n")));
    for (const line of typed.slice(9)) h.type(NEWLINE, ...line);
    const rows = drawn();
    expect(rows.length).toBeLessThan(14 * 3);
    expect(rows.at(-1)).toBe("eleven twelve");
    expect(h.rows().join("\n")).toMatch(/↑ \d+ more/);
    const [x, y] = h.find("row 12");
    h.drag([x, y], [44, y + 5]);
    expect(h.copied).toEqual([`${typed[12]}\n${typed[13]}`]);
  });

  it("is the draft of a room in a room, and of an editor of Pi's that this one wraps", () => {
    enterRoom(roomOf(false));
    h.type("i", ...LONG);
    const [x, y] = h.find("one two");
    h.drag([x, y], [44, y + 2]);
    expect(h.copied).toEqual([LONG]);
    leaveRoom();
    h.frame();
    expect(h.rows().join("\n")).not.toContain("one two");
    const wrapping = pi(45, 30, (tui, theme) => new Editor(tui, theme));
    wrapping.type("i", ...LONG);
    const at = wrapping.find("one two");
    wrapping.drag(at, [44, at[1] + 2]);
    expect(wrapping.copied).toEqual([LONG]);
    wrapping.dispose();
  });

  it("is the rows on screen for an editor it does not know", () => {
    // Another extension's: it draws as Pi's editor does, and shows nothing of how.
    const other = pi(45, 30, (tui, theme) => {
      const inner = new Editor(tui, theme, { paddingX: 1 });
      return {
        render: (width) => inner.render(width),
        handleInput: (data) => inner.handleInput(data),
        getText: () => inner.getText(),
        setText: (text) => inner.setText(text),
        invalidate: () => inner.invalidate(),
      } satisfies EditorComponent;
    });
    other.type("i", ...LONG);
    const at = other.find("one two");
    other.drag(at, [44, at[1] + 2]);
    // All between the borders is its text, for all that is known.
    expect(other.copied).toEqual([
      "one two three four five six\n seven eight nine ten eleven\n twelve",
    ]);
    expect(other.lit()).toBe(other.copied[0]);
    other.dispose();
  });

  it("is the rows on screen for a mode's own line", () => {
    h.type("/", ..."obj start now");
    const [x, y] = h.find("obj start now");
    h.drag([x, y], [44, y]);
    expect(h.copied).toEqual(["obj start now"]);
    h.click(x + 5, y, 3);
    expect(h.copied.at(-1)).toBe("obj start now");
  });

  it("is the rows on screen where they are not the draft's", () => {
    h.type("i", ...LONG);
    const [x, y] = h.find("one two");
    // Something lies over a word of the second row.
    h.screen.showOverlay(
      { render: () => ["OVER"], invalidate() {} },
      { row: y + 1, col: x + 6, width: 4, nonCapturing: true },
    );
    h.frame();
    h.drag([x, y], [44, y + 2]);
    expect(h.copied).toEqual([
      "one two three four five six\nseven OVERt nine ten eleven\ntwelve",
    ]);
    expect(h.lit()).toBe(h.copied[0]);
    // And after an edit that no frame drew: the cells still show the old text.
    const edited = pi(45, 30);
    edited.type("i", ...LONG);
    const at = edited.find("one two");
    edited.press(...at);
    edited.mouse(32, 44, at[1] + 2);
    edited.editor.handleInput("\x7f");
    edited.release(44, at[1] + 2);
    expect(edited.copied).toEqual([
      "one two three four five six\nseven eight nine ten eleven\ntwelve",
    ]);
    edited.dispose();
  });

  it("keeps a break that an edit no frame drew has taken out of the draft", () => {
    // A row filled to its last column, so the same letters wrap where the line ended.
    const full = "a".repeat(30);
    h.type("i", ...full, NEWLINE, ..."bbb");
    expect(drawn()).toEqual([full, "bbb"]);
    const [x, y] = h.find(full);
    h.press(x, y);
    h.mouse(32, 44, y + 1);
    h.editor.handleInput("\x01");
    h.editor.handleInput("\x7f");
    expect(h.editor.getText()).toBe(`${full}bbb`);
    h.release(44, y + 1);
    expect(h.copied).toEqual([`${full}\nbbb`]);
  });

  it.each(["buildVisualLineMap", "getVisualLayout"] as const)(
    "reads how a draft wraps from an editor that says it by %s",
    (way) => {
      type Row = { logicalLine: number; startCol: number; length: number };
      // Pi's editor has one of the two, by its version: this one has the one asked for.
      const shaped = pi(45, 30, (tui, theme) => {
        const inner = new Editor(tui, theme) as unknown as EditorComponent & {
          state: unknown;
          scrollOffset: number;
          lastWidth: number;
          getPaddingX(): number;
          buildVisualLineMap?(width: number): Row[];
          getVisualLayout?(width: number): { rows: Row[] };
        };
        const rows = (width: number) =>
          inner.buildVisualLineMap?.(width) ??
          inner.getVisualLayout?.(width).rows ??
          [];
        return {
          render: (width: number) => inner.render(width),
          handleInput: (data: string) => inner.handleInput(data),
          getText: () => inner.getText(),
          setText: (text: string) => inner.setText(text),
          invalidate: () => inner.invalidate(),
          getPaddingX: () => inner.getPaddingX(),
          get state() {
            return inner.state;
          },
          get scrollOffset() {
            return inner.scrollOffset;
          },
          get lastWidth() {
            return inner.lastWidth;
          },
          ...(way === "buildVisualLineMap"
            ? { buildVisualLineMap: rows }
            : { getVisualLayout: (width: number) => ({ rows: rows(width) }) }),
        } as unknown as EditorComponent;
      });
      shaped.type("i", ...LONG, NEWLINE, ..."the end");
      const at = shaped.find("one two");
      shaped.drag(at, [44, at[1] + 3]);
      expect(shaped.copied).toEqual([`${LONG}\nthe end`]);
      shaped.dispose();
    },
  );

  it("draws and selects around an editor whose padding cannot be asked", () => {
    const odd = pi(45, 30, (tui, theme) => {
      const inner = new Editor(tui, theme);
      return {
        render: (width: number) => inner.render(width),
        handleInput: (data: string) => inner.handleInput(data),
        getText: () => inner.getText(),
        setText: (text: string) => inner.setText(text),
        invalidate: () => inner.invalidate(),
        getPaddingX: 3,
      } as unknown as EditorComponent;
    });
    expect(() => odd.type("i", ..."one two")).not.toThrow();
    const at = odd.find("one two");
    odd.drag(at, [44, at[1]]);
    expect(odd.copied).toEqual(["one two"]);
    odd.dispose();
  });
});

describe("the characters of a draft's rows", () => {
  type Row = { logicalLine: number; startCol: number; length: number };
  const AREA = { x: 2, y: 1, width: 10 };
  /** An editor that says `rows` are how `lines` wrap, drawn from the second row of a screen on. */
  function draft(lines: string[], rows: Row[], way = "getVisualLayout") {
    const editor = {
      state: { lines },
      scrollOffset: 0,
      lastWidth: 10,
      ...(way === "getVisualLayout"
        ? { getVisualLayout: () => ({ rows, firstRows: [] }) }
        : { buildVisualLineMap: () => rows }),
    };
    const screen = [
      "╭──────────╮",
      ...rows.map(
        (row) =>
          `│ ${(lines[row.logicalLine] ?? "").slice(row.startCol, row.startCol + row.length)}`,
      ),
    ];
    const spans = rows.map((row, at) => ({
      row: at + 1,
      start: 2,
      end: 2 + row.length,
    }));
    return { editor, screen, spans };
  }
  const row = (logicalLine: number, startCol: number, length: number) => ({
    logicalLine,
    startCol,
    length,
  });

  it.each(["getVisualLayout", "buildVisualLineMap"])(
    "are read through %s, without a break at a wrap",
    (way) => {
      const { editor, screen, spans } = draft(
        ["one two three", "", "end"],
        [row(0, 0, 8), row(0, 8, 5), row(1, 0, 0), row(2, 0, 3)],
        way,
      );
      expect(typedIn(drawnOf(editor), AREA, spans, screen)).toBe(
        "one two three\n\nend",
      );
      expect(typedIn(drawnOf(editor), AREA, spans.slice(1, 2), screen)).toBe(
        "three",
      );
    },
  );

  it("are not known for rows that leave some of the draft out", () => {
    // Both rows are on screen as the draft has them, and a line between them is not.
    const hidden = draft(
      ["first", "HIDDEN", "last"],
      [row(0, 0, 5), row(2, 0, 4)],
    );
    expect(
      typedIn(drawnOf(hidden.editor), AREA, hidden.spans, hidden.screen),
    ).toBeUndefined();
    // A row that does not go on where the one before ended, or ends before its line does.
    for (const rows of [
      [row(0, 0, 4), row(0, 6, 4)],
      [row(0, 0, 4), row(1, 0, 3)],
      [row(0, 0, 10), row(1, 1, 2)],
    ]) {
      const gap = draft(["0123456789", "end"], rows);
      expect(
        typedIn(drawnOf(gap.editor), AREA, gap.spans, gap.screen),
      ).toBeUndefined();
    }
  });

  it("are not known for a draft that is not the one that was drawn, or of no known shape", () => {
    const { editor, screen, spans } = draft(
      ["one", "two"],
      [row(0, 0, 3), row(1, 0, 3)],
    );
    const was = drawnOf(editor);
    expect(typedIn(was, AREA, spans, screen)).toBe("one\ntwo");
    editor.state.lines[1] = "twos";
    expect(typedIn(was, AREA, spans, screen)).toBeUndefined();
    editor.state.lines[1] = "two";
    editor.scrollOffset = 1;
    expect(typedIn(was, AREA, spans, screen)).toBeUndefined();
    expect(drawnOf({ state: { lines: ["one"] } })).toBeUndefined();
    expect(drawnOf(undefined)).toBeUndefined();
    const none = { state: { lines: ["one"] }, scrollOffset: 0, lastWidth: 10 };
    expect(typedIn(drawnOf(none), AREA, [spans[0]], screen)).toBeUndefined();
    const odd = {
      ...none,
      getVisualLayout: () => ({ rows: [{ text: "one" }] }),
    };
    expect(typedIn(drawnOf(odd), AREA, [spans[0]], screen)).toBeUndefined();
  });
});
