import type {
  CustomEditor,
  ExtensionContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteProvider,
  type Component,
  Editor,
  type EditorTheme,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  TUI_KEYBINDINGS,
  KeybindingsManager as TuiKeybindingsManager,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showQuestion, takeSent } from "../../../src/core/answers/api.ts";
import { quitting } from "../../../src/core/execution/api.ts";
import { dispatch, registerSlashAlias } from "../../../src/core/modal/alias.ts";
import {
  builtinCommands,
  createCmdMode,
  createShellMode,
} from "../../../src/core/modal/cmdline.ts";
import {
  createInsertMode,
  modalEditorFactory,
} from "../../../src/core/modal/editor.ts";
import { dropHeld, holdHubUI, hubWaits } from "../../../src/core/modal/held.ts";
import { runKey } from "../../../src/core/modal/keys.ts";
import { createPickMode, pick } from "../../../src/core/modal/pick.ts";
import {
  modalRegistry,
  registerCommand,
  registerMode,
} from "../../../src/core/modal/registry.ts";
import {
  currentRoom,
  enterRoom,
  inRoom,
  leaveRoom,
  openMode,
  type Room,
  reloadPi,
  type Sent,
} from "../../../src/core/modal/room.ts";
import { createScreenMode } from "../../../src/core/modal/screen.ts";
import {
  type Presentation,
  type Presents,
  presentInHub,
  viewerChanged,
} from "../../../src/core/modal/viewer.ts";
import { forgetQuit } from "../execution/forget-quit.ts";

vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
  ...(await original<typeof import("@earendil-works/pi-coding-agent")>()),
  // Pi's own asks its global theme, which only a running Pi has.
  getMarkdownTheme: () => new Proxy({}, { get: () => (text: string) => text }),
}));

const ESC = "\x1b";
const PAGE_UP = "\x1b[5~";
const ENTER = "\r";
const ALT_ENTER = "\x1b\r";
const UP = "\x1b[A";
const ALT_UP = "\x1b[1;3A";
const TAB = "\t";
const ctrl = (key: string) => String.fromCharCode(key.charCodeAt(0) - 96);
const paste = (text: string) => `${ESC}[200~${text}${ESC}[201~`;
/** The user has read what is on screen. */
const pause = () => {
  const now = Date.now() + 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Pi's own keys of its chat, by action. */
const PI_KEYS = {
  "app.interrupt": "escape",
  "app.clear": "ctrl+c",
  "app.exit": "ctrl+d",
  "app.suspend": "ctrl+z",
  "app.thinking.cycle": "shift+tab",
  "app.model.cycleForward": "ctrl+p",
  "app.model.select": "ctrl+l",
  "app.tools.expand": "ctrl+o",
  "app.thinking.toggle": "ctrl+t",
  "app.editor.external": "ctrl+g",
  "app.message.copy": "ctrl+x",
  "app.message.followUp": "alt+enter",
  "app.message.dequeue": "alt+up",
  "app.clipboard.pasteImage": "ctrl+v",
} as const;
const keybindings = () =>
  new TuiKeybindingsManager({
    ...TUI_KEYBINDINGS,
    ...Object.fromEntries(
      Object.entries(PI_KEYS).map(([action, defaultKeys]) => [
        action,
        { defaultKeys, description: action },
      ]),
    ),
  }) as unknown as KeybindingsManager;

const provider = (value: string): AutocompleteProvider => ({
  getSuggestions: async () => ({
    items: [{ value, label: value }],
    prefix: "",
  }),
  applyCompletion: (lines, cursorLine, cursorCol) => ({
    lines,
    cursorLine,
    cursorCol,
  }),
});

/** A room that records what reaches it. */
function fakeRoom(id: string) {
  const sent: string[] = [];
  const acts: string[] = [];
  const said: string[] = [];
  const state = { answer: undefined as Sent, back: undefined as unknown };
  const room: Room = {
    id,
    input: { draft: "", history: [] },
    place: { cwd: `/${id}` },
    statuses: new Map(),
    autocomplete: provider(`${id}-command`),
    send(text, how) {
      sent.push(how === "prompt" ? text : `${how}: ${text}`);
      return state.answer;
    },
    act(action) {
      acts.push(action);
      return action === "app.model.select"
        ? undefined
        : Promise.resolve(state.back as string | undefined);
    },
    render: (_width, height) => [
      `ROOM ${id}`,
      ...Array.from({ length: height - 1 }, () => "~"),
    ],
    scroll: vi.fn(),
    say: (level, text, hub) =>
      said.push(`${level}: ${hub ? "hub " : ""}${text}`),
  };
  return { room, sent, acts, said, state };
}

/** Pi around the modal editor, with everything of the hub's recorded. */
function setup(base?: Parameters<typeof modalEditorFactory>[1]) {
  const overlays: { component: Component; options?: OverlayOptions }[] = [];
  const children: unknown[] = [];
  const tui = {
    requestRender: vi.fn(),
    terminal: { rows: 30, columns: 80, write: vi.fn(), start: vi.fn() },
    getShowHardwareCursor: () => false,
    setShowHardwareCursor: vi.fn(),
    mode: "regular",
    children,
    showOverlay: (component: Component, options?: OverlayOptions) => {
      const entry = { component, options };
      overlays.push(entry);
      return {
        hide: () => overlays.splice(overlays.indexOf(entry), 1),
      } as unknown as OverlayHandle;
    },
  } as unknown as TUI;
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
  /** What reached the hub: its model, its commands, its keys. */
  const hub: string[] = [];
  const notes: string[] = [];
  const answers: ((value: unknown) => void)[] = [];
  const dialog = (name: string) =>
    vi.fn((title: string) => {
      hub.push(`${name} ${title}`);
      return new Promise((resolve) => answers.push(resolve));
    });
  /** Who hears what the terminal sends, as Pi tells them before the editor. */
  const hearing = new Set<(data: string) => unknown>();
  const ui = {
    theme,
    onTerminalInput: (listener: (data: string) => unknown) => {
      hearing.add(listener);
      return () => hearing.delete(listener);
    },
    notify: (text: string) => void notes.push(text),
    select: dialog("select"),
    confirm: dialog("confirm"),
    input: dialog("input"),
    editor: dialog("editor"),
    setEditorText: (text: string) => editor.setText(text),
    getEditorText: () => editor.getText(),
    pasteToEditor: (text: string) => editor.handleInput(paste(text)),
  };
  const ctx = {
    ui,
    abort: () => hub.push("abort"),
    shutdown: () => hub.push("shutdown"),
  } as unknown as ExtensionContext;
  holdHubUI(ui as unknown as ExtensionContext["ui"]);
  const factory = modalEditorFactory(ctx, base);
  const make = () => {
    const made = factory(tui, editorTheme, keybindings()) as CustomEditor;
    children.splice(
      0,
      children.length,
      { render: () => [] },
      { children: [made], render: (width: number) => made.render(width) },
    );
    made.focused = true;
    made.onSubmit = (text) => {
      hub.push(`submit ${text}`);
      made.setText("");
    };
    made.onExtensionShortcut = (data) =>
      data === ctrl("y") && hub.push("shortcut") > 0;
    made.onCtrlD = () => void hub.push("exit");
    for (const action of Object.keys(PI_KEYS) as (keyof typeof PI_KEYS)[])
      made.onAction(action, () => void hub.push(action));
    made.setAutocompleteProvider(provider("hub-command"));
    return made;
  };
  let editor = make();
  registerSlashAlias(
    { sendUserMessage: (text: string) => hub.push(`alias ${text}`) } as never,
    { name: "obj", description: "Objectives" },
  );
  return {
    ctx,
    ui,
    tui: tui as unknown as {
      stopped?: boolean;
      terminal: { start(): void };
    },
    hub,
    notes,
    answers,
    overlays,
    children,
    get editor() {
      return editor;
    },
    /** What Pi does on a reload: it hands the draft to a new editor. */
    reload() {
      const draft = editor.getExpandedText();
      factory.dispose();
      editor = make();
      editor.setText(draft);
    },
    send(...keys: string[]) {
      for (const key of keys) {
        for (const listener of hearing) listener(key);
        editor.handleInput(key);
      }
    },
    /** The rows over the chat, and the input's. */
    screen() {
      const input = editor.render(80).join("\n");
      const shown = overlays.filter(
        ({ options }) => options?.visible?.(80, 30) !== false,
      );
      return `${shown.flatMap(({ component }) => component.render(80)).join("\n")}\n${input}`;
    },
    dispose: () => factory.dispose(),
  };
}

let h: ReturnType<typeof setup>;
beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[Symbol.for("orca.pi/modal-registry")];
  delete holder[Symbol.for("orca.pi/modal-picks")];
  for (const mode of [
    createInsertMode(),
    createPickMode(),
    createCmdMode(),
    createShellMode(),
  ])
    registerMode(mode);
  registerMode({ name: "git", entryKey: "g", handleInput() {} });
  for (const command of builtinCommands()) registerCommand(command);
  registerCommand({
    name: "foreign",
    execute: () => void h.hub.push("foreign"),
  });
  h = setup();
});
afterEach(() => {
  leaveRoom();
  dropHeld();
  showQuestion(undefined);
  presentInHub(undefined);
  forgetQuit();
  h.dispose();
  vi.restoreAllMocks();
});

describe("what is typed in a room", () => {
  it.each<[string, string[], string[]]>([
    ["a prompt", ["i", "h", "i", ENTER], ["hi"]],
    ["a follow-up", ["i", "h", "i", ALT_ENTER], ["followUp: hi"]],
    ["a pasted prompt", ["i", paste("two\nlines"), ENTER], ["two\nlines"]],
    ["a file mention", ["i", "@", "a", ESC, "i", ENTER], ["@a"]],
    [
      "an alias of a slash command",
      ["/", ..."obj status", ENTER],
      ["/obj status"],
    ],
    ["a slash command", ["/", ..."compact now", ENTER], ["/compact now"]],
    ["a name nobody knows", ["/", ..."nope", ENTER], ["/nope"]],
    ["a shell command", ["!", ..."ls", ENTER], ["!ls"]],
    ["a hidden shell command", ["/", ..."!!ls", ENTER], ["!!ls"]],
  ])("sends %s there, and nothing to the hub", async (_, keys, expected) => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send(...keys);
    await flush();
    expect(a.sent).toEqual(expected);
    expect(h.hub).toEqual([]);
  });

  it("scrolls the conversation only while no mode's screen covers it", () => {
    registerMode({
      name: "list",
      entryKey: "o",
      inRoom: true,
      handleInput: (data) => void h.hub.push(data),
      renderScreen: () => ["LIST"],
    });
    const { room } = fakeRoom("a");
    enterRoom(room);
    const wheel = () =>
      h.overlays[0]?.component.handleMouse?.({
        type: "wheel",
        wheelDelta: 3,
      } as never);
    h.send(PAGE_UP, "o");
    wheel();
    h.send(PAGE_UP);
    expect(room.scroll).toHaveBeenCalledOnce();
    expect(h.hub).toEqual([PAGE_UP]);
    h.send(ESC);
    wheel();
    expect(room.scroll).toHaveBeenLastCalledWith(3);
  });

  it("gives a screen that scrolls the wheel and Pi's keys for its chat, in the hub and in a room", () => {
    const scroll = vi.fn();
    let scrolls = true;
    registerMode({
      name: "log",
      entryKey: "l",
      inRoom: true,
      handleInput: (data) => void h.hub.push(data),
      renderScreen: () => ["LOG"],
      scroller: () => (scrolls ? scroll : undefined),
    });
    const wheel = () =>
      h.overlays[0]?.component.handleMouse?.({
        type: "wheel",
        wheelDelta: -3,
        x: 4,
        y: 5,
      } as never);
    const { room } = fakeRoom("a");
    for (const where of [undefined, room]) {
      if (where) enterRoom(where);
      expect(h.editor.capturesViewportInput).toBe(where !== undefined);
      h.send("l");
      expect(h.editor.capturesViewportInput).toBe(true);
      h.send(PAGE_UP);
      expect(scroll).toHaveBeenLastCalledWith({ pages: -1 });
      expect(wheel()).toEqual({ handled: true });
      expect(scroll).toHaveBeenLastCalledWith(
        { rows: -3 },
        expect.objectContaining({ x: 4, y: 5 }),
      );
      // A screen of the mode's that does not scroll leaves both as they were.
      scrolls = false;
      expect(h.editor.capturesViewportInput).toBe(where !== undefined);
      expect(wheel()).toBeUndefined();
      h.send(PAGE_UP);
      expect(h.hub.splice(0)).toEqual([PAGE_UP]);
      scrolls = true;
      h.send(ESC);
    }
    expect(scroll).toHaveBeenCalledTimes(4);
    expect(room.scroll).not.toHaveBeenCalled();
  });

  it("sends the same keys to the hub alone once out of it", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send(ESC);
    h.send("i", "h", "i", ENTER);
    h.send("/", ..."obj status", ENTER);
    h.send("!", ..."ls", ENTER);
    await flush();
    expect(h.hub).toEqual(["submit hi", "alias /obj status", "submit !ls"]);
    expect(a.sent).toEqual([]);
  });

  it("refuses with a line what is about the hub: its modes, its commands", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send("g");
    h.send("/", ..."foreign", ENTER);
    h.send(ctrl("l"));
    await flush();
    expect(a.said).toEqual([
      "warning: GIT mode is about the hub: esc goes there",
      "warning: /foreign works in the hub only: esc goes there",
      'warning: "app.model.select" works in the hub only: /hub goes there',
    ]);
    expect([h.hub, a.sent]).toEqual([[], []]);
  });

  it("does Pi's keys in the room, and never runs a shortcut of the hub's", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send(ctrl("p"), ctrl("o"), ctrl("t"), ctrl("x"), `${ESC}[Z`);
    h.send(`${ESC}[1;3A`, ctrl("y"));
    await flush();
    expect(a.acts).toEqual([
      "app.model.cycleForward",
      "app.tools.expand",
      "app.thinking.toggle",
      "app.message.copy",
      "app.thinking.cycle",
      "app.message.dequeue",
    ]);
    expect(h.hub).toEqual([]);
  });

  it("goes out with Esc from normal mode, one step at a time, and stops nothing", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send("i", ..."new", ESC);
    // The first Esc only leaves insert mode, as in the hub.
    expect(currentRoom()).toBe(a.room);
    h.send(ESC);
    await flush();
    expect(currentRoom()).toBeUndefined();
    expect(a.room.input.draft).toBe("new");
    expect(a.acts).toEqual([]);
    // In the hub it has nowhere to go.
    h.send(ESC);
    expect(h.hub).toEqual([]);
  });

  it("aborts the room's run with /abort, and puts what was queued back", async () => {
    const a = fakeRoom("a");
    a.state.back = "queued";
    enterRoom(a.room);
    h.send("i", ..."new", ESC);
    h.send("/", ..."abort", ENTER);
    await flush();
    expect(a.acts).toEqual(["app.interrupt"]);
    expect(a.room.input.draft).toBe("queued\n\nnew");
    expect(h.hub).toEqual([]);
  });

  it("gives a refused prompt back, in front of what was typed since", async () => {
    const a = fakeRoom("a");
    a.state.answer = { refused: "Not now" };
    enterRoom(a.room);
    h.send("i", ..."one", ENTER, "i", ..."two");
    await flush();
    expect(a.said).toEqual(["warning: Not now"]);
    expect(a.room.input.draft).toBe("one\n\ntwo");
  });

  it("gives the words of a refused : line back too, and none of a line that had no words", async () => {
    const a = fakeRoom("a");
    a.state.answer = { refused: "/new takes no words" };
    enterRoom(a.room);
    h.send("i", ..."a draft", ESC);
    h.send("/", ..."new please look at this", ENTER);
    await flush();
    expect(a.sent).toEqual(["/new please look at this"]);
    expect(a.said).toEqual(["warning: /new takes no words"]);
    // In front of the draft, which stays.
    expect(a.room.input.draft).toBe("/new please look at this\n\na draft");
    h.send("/", ..."new", ENTER);
    await flush();
    expect(a.said).toHaveLength(2);
    expect(a.room.input.draft).toBe("/new please look at this\n\na draft");
    // One that was taken leaves nothing.
    a.state.answer = undefined;
    h.send("/", ..."compact keep it", ENTER);
    await flush();
    expect(a.room.input.draft).toBe("/new please look at this\n\na draft");
  });

  it("gives back what an alias or a shell line of the : line was refused with, once", async () => {
    const a = fakeRoom("a");
    // As while its session is still starting.
    a.state.answer = { refused: "Still starting" };
    enterRoom(a.room);
    h.send("i", ..."a draft", ESC);
    h.send("/", ..."obj start with care", ENTER);
    await flush();
    expect(a.sent).toEqual(["/obj start with care"]);
    expect(a.room.input.draft).toBe("/obj start with care\n\na draft");
    h.send("/", ..."!make all", ENTER);
    await flush();
    expect(a.sent.at(-1)).toBe("!make all");
    const draft = "!make all\n\n/obj start with care\n\na draft";
    expect(a.room.input.draft).toBe(draft);
    expect(a.said).toEqual(Array(2).fill("warning: Still starting"));
    // Neither has anything to give back without words, nor once it was taken.
    h.send("/", ..."obj", ENTER);
    a.state.answer = undefined;
    await flush();
    h.send("/", ..."obj start again", ENTER);
    await flush();
    expect(a.room.input.draft).toBe(draft);
    expect(h.hub).toEqual([]);
  });

  /** The two conversations, each as where a key is pressed and as elsewhere. */
  const both = [
    ["the hub", "a room"],
    ["a room", "the hub"],
    ["a room", "another room"],
  ];
  const draftIn = (
    where: string,
    rooms: Record<string, ReturnType<typeof fakeRoom>>,
  ) =>
    where === "the hub" ? h.editor.getText() : rooms[where]?.room.input.draft;
  const go = (
    where: string,
    rooms: Record<string, ReturnType<typeof fakeRoom>>,
  ) => {
    const to = rooms[where];
    if (to) enterRoom(to.room);
    else leaveRoom();
  };
  const twoRooms = () => ({
    "a room": fakeRoom("a"),
    "another room": fakeRoom("b"),
  });

  it.each(both)(
    "puts a paste that comes late where it was asked for: from %s to %s",
    async (from, to) => {
      const rooms = twoRooms();
      const reads: ((text: string) => void)[] = [];
      // As Pi does it: it reads the clipboard, then writes to its editor.
      h.editor.onPasteImage = () => {
        void (async () => {
          const text = await new Promise<string>((read) => reads.push(read));
          const { line, col } = h.editor.getCursor?.() ?? { line: 0, col: 0 };
          const before = h.editor.getText().split("\n")[line]?.[col - 1];
          h.editor.insertTextAtCursor?.(`${before ? " " : ""}${text}`);
        })();
      };
      go(from, rooms);
      h.send("i", "x", ctrl("v"));
      go(to, rooms);
      // Two at once, and the later read is over first.
      h.send("i", ctrl("v"));
      reads[1]?.("second");
      await flush();
      reads[0]?.("first");
      await flush();
      expect([draftIn(from, rooms), draftIn(to, rooms)]).toEqual([
        "x first",
        "second",
      ]);
    },
  );

  it.each(both)(
    "gives the external editor's text back where it was opened: from %s to %s",
    async (from, to) => {
      const rooms = twoRooms();
      let save = () => {};
      h.editor.onAction("app.editor.external", () => {
        const text = h.editor.getExpandedText();
        void new Promise<void>((done) => {
          save = done;
        }).then(() => h.editor.setText(`${text}, edited`));
      });
      go(from, rooms);
      h.send("i", "x", ctrl("g"));
      go(to, rooms);
      h.send("i", "y");
      save();
      await flush();
      expect([draftIn(from, rooms), draftIn(to, rooms)]).toEqual([
        "x, edited",
        "y",
      ]);
    },
  );

  it("runs a line that had to be checked where it was typed", async () => {
    const [a, b] = [fakeRoom("a"), fakeRoom("b")];
    let list = () => {};
    const slow = provider("compact");
    slow.getSuggestions = async () => {
      await new Promise<void>((done) => {
        list = done;
      });
      return { items: [{ value: "compact", label: "" }], prefix: "" };
    };
    h.editor.setAutocompleteProvider?.(slow);
    h.send("/", ..."compact secret", ENTER);
    enterRoom(a.room);
    list();
    await flush();
    expect([h.hub, a.sent]).toEqual([["submit /compact secret"], []]);
    // A room takes its own at once, and says what became of it there.
    const answered: ((sent: Sent) => void)[] = [];
    a.room.send = () => new Promise((resolve) => answered.push(resolve));
    h.send("/", ..."compact", ENTER, "i", ..."line", ENTER);
    enterRoom(b.room);
    for (const answer of answered) answer({ refused: "Not now" });
    await flush();
    expect(a.said).toEqual(["warning: Not now", "warning: Not now"]);
    expect([a.room.input.draft, b.room.input.draft]).toEqual(["line", ""]);
    expect([b.sent, b.said, h.hub.length]).toEqual([[], [], 1]);
  });

  it("takes an alias of another extension's copy of these modules there", async () => {
    vi.resetModules();
    const copy = await import("../../../src/core/modal/alias.ts");
    expect(copy.registerSlashAlias).not.toBe(registerSlashAlias);
    copy.registerSlashAlias(
      { sendUserMessage: (text: string) => h.hub.push(text) } as never,
      { name: "summary", description: "Theirs" },
    );
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send("/", ..."summary private", ENTER);
    await flush();
    expect([a.sent, h.hub]).toEqual([["/summary private"], []]);
    leaveRoom();
    h.send("/", ..."summary", ENTER);
    await flush();
    expect([a.sent.length, h.hub]).toEqual([1, ["/summary"]]);
  });

  it("sends the hub a prompt its editor took its time over, wherever the user is", async () => {
    h.dispose();
    let checked = () => {};
    h = setup((tui, theme) => {
      const base = new Editor(tui, theme);
      let next: ((text: string) => void) | undefined;
      Object.defineProperty(base, "onSubmit", {
        get: () => (text: string) =>
          void new Promise<void>((done) => {
            checked = done;
          }).then(() => next?.(text)),
        set: (to) => {
          next = to;
        },
      });
      return base;
    });
    const a = fakeRoom("a");
    h.send("i", ..."private", ENTER);
    enterRoom(a.room);
    h.send("i", "x");
    checked();
    await flush();
    expect(h.hub).toEqual(["submit private"]);
    // Nor does it take the user out of the line they type by now.
    h.send("y");
    expect([a.sent, a.room.input]).toEqual([[], { draft: "xy", history: [] }]);
  });

  it("puts what was queued back where it was taken from", async () => {
    const [a, b] = [fakeRoom("a"), fakeRoom("b")];
    a.state.back = "queued";
    enterRoom(a.room);
    h.send(`${ESC}[1;3A`);
    enterRoom(b.room);
    await flush();
    expect([a.room.input.draft, b.room.input.draft]).toEqual(["queued", ""]);
  });

  it("drops, with a line, what comes for an editor that is gone", async () => {
    let read = () => {};
    h.editor.onPasteImage = () => {
      void new Promise<void>((done) => {
        read = done;
      }).then(() => h.editor.insertTextAtCursor?.("late"));
    };
    let list = () => {};
    h.editor.setAutocompleteProvider?.({
      ...provider("compact"),
      getSuggestions: async () => {
        await new Promise<void>((done) => {
          list = done;
        });
        return { items: [{ value: "compact", label: "" }], prefix: "" };
      },
    });
    h.send("i", ctrl("v"), ESC, "/", ..."compact", ENTER);
    h.reload();
    read();
    list();
    await flush();
    expect([h.editor.getText(), h.hub]).toEqual(["", []]);
    expect(h.notes).toEqual([
      "The input it was pasted in is gone: paste it again",
      "Not sent, for the conversation it was typed in is over: /compact",
    ]);
  });
});

describe("the question that what is typed in the hub is sent with", () => {
  /** What the chat shows, by its id. */
  let shown: string | undefined;
  /** A frame draws what is asked now, and the user gets the time to read it. */
  const read = (setup = h) => {
    setup.editor.render(80);
    vi.setSystemTime(Date.now() + 1000);
  };
  /** The question `text` was sent with, once; `unsent` when nothing was. */
  const sent = (text: string) => takeSent(text, () => "unsent");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    shown = "q1";
    showQuestion(() => shown);
    read();
  });
  afterEach(() => void vi.useRealTimers());

  it("is none for a question that came since the last frame, which the user never saw", () => {
    shown = "q2";
    h.send("i", ..."go", ENTER);
    expect(h.hub).toEqual(["submit go"]);
    expect(sent("go")).toBeUndefined();
  });

  it("is none for a question that came under a mode's screen, until the chat was before them again", () => {
    registerMode({
      name: "cover",
      entryKey: "v",
      renderScreen: () => ["COVER"],
      handleInput() {},
    });
    h.send("v");
    shown = "q2";
    read();
    // Out of it, the plan has been on screen for no time at all.
    h.send(ESC, "i", ..."go", ENTER);
    expect(sent("go")).toBeUndefined();
    read();
    h.send("i", ..."go", ENTER);
    expect(sent("go")).toBe("q2");
    expect(h.hub).toEqual(["submit go", "submit go"]);
  });

  it("is none for a question a frame drew a moment ago, and that one once they could read it", () => {
    shown = "q2";
    h.editor.render(80);
    vi.setSystemTime(Date.now() + 100);
    h.send("i", ..."go", ENTER);
    expect(sent("go")).toBeUndefined();
    // Frames go on meanwhile, and start no new wait.
    h.editor.render(80);
    vi.setSystemTime(Date.now() + 1000);
    h.send("i", ..."go", ENTER);
    expect(sent("go")).toBe("q2");
  });
  /** As Pi does while the model works: it queues what it reads itself. */
  const queues = (setup = h) => {
    const { editor } = setup;
    editor.actionHandlers.set("app.message.followUp", () => {
      setup.hub.push(`queue ${editor.getExpandedText()}`);
      editor.setText("");
    });
  };
  /** As Pi does while nothing runs: a follow-up is submitted as any message. */
  const submits = (setup = h) => {
    const { editor } = setup;
    editor.actionHandlers.set("app.message.followUp", () => {
      const text = editor.getExpandedText();
      editor.setText("");
      editor.onSubmit?.(text);
    });
  };

  it("is noted as the message is sent, and Pi gets every message", () => {
    queues();
    h.send("i", ..."go", ENTER);
    expect(sent("go")).toBe("q1");
    h.send("i", ..."later", ALT_ENTER, ESC);
    expect(sent("later")).toBe("q1");
    // From normal mode too.
    h.send("i", ..."now", ESC, ALT_ENTER);
    expect(sent("now")).toBe("q1");
    expect(h.hub).toEqual(["submit go", "queue later", "queue now"]);
    // Nothing but what was sent.
    expect(sent("go")).toBe("unsent");
  });

  it("is noted once for a follow-up that Pi has submitted like any message", () => {
    submits();
    h.send("i", ..."go", ALT_ENTER);
    expect(h.hub).toEqual(["submit go"]);
    expect([sent("go"), sent("go")]).toEqual(["q1", "unsent"]);
  });

  it("is none under the note of a mode, which says what the message is not for", () => {
    registerMode(
      createInsertMode({ name: "look", entryKey: "l", note: "Only look." }),
    );
    queues();
    h.send("l", ..."go", ENTER);
    h.send("l", ..."on", ALT_ENTER);
    expect(h.hub).toEqual([
      "submit go\n\nOnly look.",
      "queue on\n\nOnly look.",
    ]);
    expect(sent("go\n\nOnly look.")).toBeUndefined();
    expect(sent("on\n\nOnly look.")).toBeUndefined();
  });

  it("is noted for nothing when the key only takes the completion that is open", async () => {
    queues();
    h.editor.setAutocompleteProvider({
      getSuggestions: async () => ({
        items: [{ value: "@src/a.ts", label: "a.ts" }],
        prefix: "@",
      }),
      applyCompletion: () => ({
        lines: ["1 @src/a.ts"],
        cursorLine: 0,
        cursorCol: 11,
      }),
    });
    h.send("i", ..."1 @");
    await vi.waitFor(() => expect(h.editor.isShowingAutocomplete()).toBe(true));
    h.send(ALT_ENTER);
    expect(h.editor.getText()).toBe("1 @src/a.ts");
    expect([h.hub, sent("1 @src/a.ts")]).toEqual([[], "unsent"]);
    h.send(ALT_ENTER);
    expect([h.hub, sent("1 @src/a.ts")]).toEqual([["queue 1 @src/a.ts"], "q1"]);
  });

  it.each(["the room", "a wrapped editor"])(
    "sends nothing with the key that only takes the completion open in %s",
    async (where) => {
      const completion: AutocompleteProvider = {
        getSuggestions: async () => ({
          items: [{ value: "@src/a.ts", label: "a.ts" }],
          prefix: "@",
        }),
        applyCompletion: () => ({
          lines: ["1 @src/a.ts"],
          cursorLine: 0,
          cursorCol: 11,
        }),
      };
      const a = fakeRoom("a");
      if (where === "the room")
        enterRoom({ ...a.room, autocomplete: completion });
      else {
        h.dispose();
        h = setup((tui, theme) => new Editor(tui, theme));
        queues();
        h.editor.setAutocompleteProvider(completion);
        read();
      }
      h.send("i", ..."1 @");
      await vi.waitFor(() =>
        expect(h.editor.isShowingAutocomplete()).toBe(true),
      );
      h.send(ALT_ENTER);
      await flush();
      expect(
        where === "the room" ? a.room.input.draft : h.editor.getText(),
      ).toBe("1 @src/a.ts");
      expect([...h.hub, ...a.sent]).toEqual([]);
      h.send(ALT_ENTER);
      await flush();
      expect([...h.hub, ...a.sent]).toEqual([
        where === "the room" ? "followUp: 1 @src/a.ts" : "queue 1 @src/a.ts",
      ]);
      // What goes to a room is the room's to hand on.
      expect(sent("1 @src/a.ts")).toBe(where === "the room" ? "unsent" : "q1");
    },
  );

  it.each([
    ["no question", undefined],
    ["the question before it", "q0"],
  ])(
    "is the one of the key press when an editor hands it on late, sent with %s in the chat",
    async (_what, before) => {
      h.dispose();
      shown = before;
      const release = Promise.withResolvers<void>();
      h = setup((tui, theme) => {
        const base = new Editor(tui, theme);
        let submit: ((text: string) => void) | undefined;
        Object.defineProperty(base, "onSubmit", {
          get: () => (text: string) => {
            void release.promise.then(() => submit?.(text));
          },
          set: (next) => {
            submit = next;
          },
        });
        return base;
      });
      read();
      h.send("i", ..."go", ENTER);
      shown = "q1";
      read();
      release.resolve();
      await flush();
      expect(h.hub).toEqual(["submit go"]);
      expect(sent("go")).toBe(before);
    },
  );

  it("is the one of the user's key when an input made up for them sends it after another came", async () => {
    const release = Promise.withResolvers<void>();
    h.editor.onExtensionShortcut = (data) => {
      if (data !== ctrl("y")) return false;
      void release.promise.then(() => h.editor.handleInput(ENTER));
      return true;
    };
    h.send("i", ..."go", ctrl("y"));
    shown = "q2";
    read();
    release.resolve();
    await flush();
    expect(h.hub).toEqual(["submit go"]);
    // Not the plan that came since: nothing approves that one.
    expect(sent("go")).toBe("q1");
  });

  it("goes with a command to what runs it in the hub, and is none from under a screen", () => {
    const given: string[] = [];
    registerSlashAlias({ sendUserMessage: () => {} } as never, {
      name: "obj",
      description: "Objectives",
      run: (args, question) => void given.push(`${args}: ${question}`),
    });
    registerMode({
      name: "cover",
      entryKey: "v",
      renderScreen: () => ["COVER"],
      handleInput(data, mode) {
        if (data === "s") dispatch("obj", "/obj start", mode.target);
      },
    });
    h.send("/", ..."obj start", ENTER);
    read();
    h.send("v", "s");
    expect(given).toEqual(["start: q1", "start: undefined"]);
  });

  it("goes to a room with the question that room showed, and is none once nobody asks", async () => {
    const a = fakeRoom("a");
    const questions: (string | undefined)[] = [];
    let asking: string | undefined = "a1";
    enterRoom({
      ...a.room,
      asking: () => asking,
      send: (text, _how, question) => {
        questions.push(`${text}: ${question}`);
        return undefined;
      },
    });
    // It is another conversation: what it asks has to be drawn and read there.
    h.send("i", ..."go", ENTER);
    read();
    h.send("i", ..."go", ENTER);
    // A command typed there is handed on with it too.
    h.send("/", ..."obj start", ENTER);
    asking = undefined;
    h.send("i", ..."go", ALT_ENTER);
    await flush();
    expect(questions).toEqual([
      "go: undefined",
      "go: a1",
      "/obj start: a1",
      "go: undefined",
    ]);
    // The hub's own chat never heard of them.
    expect(sent("go")).toBe("unsent");
    leaveRoom();
    showQuestion(undefined);
    h.send("i", ..."go", ENTER);
    expect([h.hub, sent("go")]).toEqual([["submit go"], undefined]);
  });

  it("is none in a room whose rows never had its entry, and stays read once they or the document beside them had it for a moment", () => {
    const a = fakeRoom("a");
    const questions: (string | undefined)[] = [];
    let asking = "a1";
    let drew = false;
    let offered: Presentation | undefined;
    enterRoom({
      ...a.room,
      asking: () => asking,
      drew: () => drew,
      presents: { keys: {}, offered: () => offered, byKey: () => "Nothing" },
      send: (text, _how, question) => {
        questions.push(`${text}: ${question}`);
        return undefined;
      },
    });
    const go = () => h.send("i", ..."go", ENTER);
    /** What the last `go` was sent with. */
    const last = () => questions.at(-1);
    // It is at the end of a chat they read further up, or a long reply
    // came under it: no frame drew it, however long it has waited there.
    read();
    go();
    expect(last()).toBe("go: undefined");
    // Beside the chat it is before them all the same,
    const tui = h.tui as unknown as {
      mode: string;
      terminal: { columns: number };
    };
    tui.mode = "fullscreen";
    tui.terminal.columns = 160;
    offered = { id: "a1", title: "Plan", text: "P1 Create a" };
    viewerChanged();
    read();
    go();
    expect(last()).toBe("go: a1");
    // and read it stays, whatever is there since.
    offered = { id: "spec", title: "Spec", text: "Outcome" };
    viewerChanged();
    read();
    go();
    expect(last()).toBe("go: a1");
    // Another one is not: its entry has to be among the rows, for a moment.
    asking = "a2";
    read();
    go();
    expect(last()).toBe("go: undefined");
    drew = true;
    h.editor.render(80);
    go();
    expect(last()).toBe("go: undefined");
    read();
    go();
    expect(last()).toBe("go: a2");
    // Scrolled away, or pushed up by what was written under it.
    drew = false;
    read();
    go();
    expect(last()).toBe("go: a2");
  });
});

describe("a mode with a note under what it sends", () => {
  const noted = (text: string) => `${text}\n\nOnly look.`;
  const sent = (text: string) => `submit ${text}`;
  beforeEach(() =>
    registerMode(
      createInsertMode({ name: "look", entryKey: "l", note: "Only look." }),
    ),
  );

  it("sends the hub each message with it, and what insert or normal sends without", () => {
    h.send("l", "l", "i", ENTER);
    expect(h.screen()).toContain("NORMAL");
    h.send("i", "b", ENTER);
    // The mode the draft is sent from decides, not the one it was typed in.
    h.send("l", "c", ESC, "i", ENTER, "i", "d", ESC, "l", ENTER);
    h.send("l", "e", ESC, ENTER);
    expect(h.hub).toEqual([noted("li"), "b", "c", noted("d"), "e"].map(sent));
  });

  it("sends a room it, and the room's history has none", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send("l", ..."hi", ENTER, "l", paste("two\nlines"), ALT_ENTER);
    h.send("i", "x", ENTER);
    await flush();
    expect(a.sent).toEqual([
      noted("hi"),
      `followUp: ${noted("two\nlines")}`,
      "x",
    ]);
    expect(a.room.input.history).toEqual(["hi", "two\nlines", "x"]);
  });

  it("gives a message back without it: taken back, refused, or from the history", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    a.state.back = `${noted("one")}\n\n${noted("two")}`;
    h.send("l", ALT_UP);
    await flush();
    expect(a.room.input.draft).toBe("one\n\ntwo");
    a.state.answer = { refused: "Not now" };
    h.send(ENTER);
    await flush();
    expect(a.sent).toEqual([noted("one\n\ntwo")]);
    expect(a.room.input.draft).toBe("one\n\ntwo");
    leaveRoom();
    h.editor.setText(noted("queued"));
    expect(h.editor.getText()).toBe("queued");
    h.send("i", ENTER);
    h.editor.addToHistory(noted("before"));
    h.send("i", UP, ENTER);
    expect(h.hub).toEqual(["submit queued", "submit before"]);
  });

  it("has Pi queue a follow-up with it, once, and edit the draft elsewhere without", () => {
    const read: string[] = [];
    const { editor } = h;
    editor.onAction("app.editor.external", () =>
      read.push(editor.getExpandedText()),
    );
    // As Pi does while the model works, then as when it is idle.
    editor.onAction("app.message.followUp", () =>
      read.push(editor.getExpandedText()),
    );
    h.send("l", ALT_ENTER, "a", ctrl("g"), ALT_ENTER, ESC, "i", ALT_ENTER);
    expect(read).toEqual(["", "a", noted("a"), "a"]);
    editor.onAction("app.message.followUp", () =>
      editor.onSubmit?.(editor.getExpandedText()),
    );
    h.send(ESC, "l", ALT_ENTER);
    expect(h.hub).toEqual([sent(noted("a"))]);
  });

  it("puts none under a command or shell line", () => {
    h.send("l", ..."/x", ENTER, ctrl("c"), "!", ENTER);
    expect(h.hub).toEqual([]);
    expect(h.notes).toHaveLength(2);
    h.send(ESC, "/", ..."foreign", ENTER, "!", ..."ls", ENTER);
    expect(h.hub).toEqual(["foreign", "submit !ls"]);
  });

  it("lets a question over it and comes back, and a line sent under one has it", async () => {
    h.send("l", "a");
    const first = pick(h.ctx, { title: "Which?", choices });
    expect(h.screen()).toContain("Which?");
    pause();
    h.send(ENTER);
    await expect(first).resolves.toBe("First");
    expect(h.screen()).toContain("LOOK");
    vi.restoreAllMocks();
    const second = pick(h.ctx, { title: "Which?", choices });
    h.send("b", ENTER);
    expect(h.hub).toEqual([sent(noted("ab"))]);
    pause();
    h.send(ESC);
    await second;
    expect(h.screen()).toContain("NORMAL");
  });
});

describe("going in and out", () => {
  it("keeps the draft and the history of each conversation", async () => {
    const [a, b] = [fakeRoom("a"), fakeRoom("b")];
    h.send("i", ..."of the hub");
    enterRoom(a.room);
    h.send("i", ..."sent in a", ENTER, "i", ..."of a");
    enterRoom(b.room);
    expect(h.screen()).toContain("NORMAL");
    h.send("i", ..."of b");
    expect(h.screen()).toContain("of b");
    enterRoom(a.room);
    expect(h.screen()).toContain("of a");
    h.send("i", ctrl("c"), UP);
    expect(a.room.input.draft).toBe("sent in a");
    h.send(ESC, ESC);
    expect(h.screen()).toContain("of the hub");
    h.send("i", ctrl("c"), UP);
    expect(h.editor.getText()).not.toContain("sent in a");
  });

  it("takes a paste in a room: into its draft from normal mode and in insert, and a `/` line into its command line", async () => {
    const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
    const a = fakeRoom("a");
    enterRoom(a.room);

    h.send(paste("one\ntwo"));
    expect(h.screen()).toContain("INSERT");
    h.send(paste(" three"), "\x1b[200~ fo", "ur\x1b[201~", ESC);
    expect(a.room.input.draft).toBe("one\ntwo three four");
    expect(h.editor.getText()).toBe("");

    h.send(paste("/compact now\n"));
    expect(h.screen()).toContain("CMD");
    await flush();
    expect(a.sent).toEqual([]);
    h.send(ENTER);
    await flush();
    expect(a.sent).toEqual(["/compact now"]);
    expect(h.hub).toEqual([]);
    expect(a.room.input.draft).toBe("one\ntwo three four");
  });

  it("opens a view for a command of another load of the extension, through the registry", () => {
    registerMode({
      name: "list",
      entryKey: "o",
      inRoom: true,
      handleInput() {},
      renderScreen: () => ["its view"],
    });
    // As that load has it: no host of its own, and the registry all share.
    const { open } = modalRegistry();
    expect(open?.("list")).toBe(true);
    expect(h.screen()).toContain("its view");
    h.send(ESC);
    expect(open?.("nope")).toBe(false);
    // And as that load's command asks: with no host here, through the registry.
    const asked = vi.fn((name: string) => name === "list");
    h.dispose();
    modalRegistry().open = asked;
    expect(openMode("list")).toBe(true);
    expect(openMode("nope")).toBe(false);
    expect(asked.mock.calls).toEqual([["list"], ["nope"]]);
    delete modalRegistry().open;
    expect(openMode("list")).toBe(false);
  });

  it("opens a mode's view for a command, and says when it cannot", async () => {
    registerMode({
      name: "list",
      entryKey: "o",
      inRoom: true,
      handleInput() {},
      renderScreen: () => ["its view"],
    });
    // No such mode, and one that is open already.
    expect(openMode("nope")).toBe(false);
    expect(openMode("list")).toBe(true);
    expect(h.screen()).toContain("its view");
    expect(openMode("list")).toBe(true);
    h.send(ESC);

    // Over a draft, which stays.
    h.send("i", ..."kept");
    expect(openMode("list")).toBe(true);
    h.send(ESC);
    expect(h.editor.getText()).toBe("kept");

    // A line half typed in the command line would be lost.
    h.send("/", ..."half");
    expect(openMode("list")).toBe(false);
    expect(h.screen()).toContain("half");
    h.send(ESC);

    // A question on screen keeps the input.
    const asked = pick(h.ctx, { title: "Which?", choices });
    expect(h.screen()).toContain("Which?");
    expect(openMode("list")).toBe(false);
    pause();
    h.send(ESC);
    expect(await asked).toBeUndefined();

    // In a room only a mode that heeds rooms opens.
    const a = fakeRoom("a");
    enterRoom(a.room);
    expect(openMode("git")).toBe(false);
    expect(openMode("list")).toBe(true);
    h.send(ESC);
    leaveRoom();
  });

  it("goes out with esc from normal mode, where it leads from any other, and with /hub", () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    for (const key of ["i", "/", "!"]) {
      h.send(key, ESC);
      expect(currentRoom()).toBe(a.room);
      expect(h.screen()).toContain("NORMAL");
    }
    h.send(ESC);
    expect(currentRoom()).toBeUndefined();
    enterRoom(a.room);
    // A key of no meaning here.
    h.send(ctrl("r"));
    expect(currentRoom()).toBe(a.room);
    h.send("/", ..."hub", ENTER);
    expect(currentRoom()).toBeUndefined();
    expect([a.sent, a.acts, h.hub]).toEqual([[], [], []]);
  });

  it("draws the room over the chat in every mode, but not over a dialog of Pi's", () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    expect(h.screen()).toContain("ROOM a");
    h.send("i");
    expect(h.screen()).toContain("ROOM a");
    // Pi puts a dialog in the editor's place.
    const [, held] = h.children as { children: unknown[] }[];
    held?.children.splice(0, 1, { render: () => ["dialog"] });
    expect(h.screen()).not.toContain("ROOM a");
    held?.children.splice(0, 1, h.editor);
    expect(h.screen()).toContain("ROOM a");
    h.send(ESC, ESC);
    expect(h.screen()).not.toContain("ROOM a");
  });

  it("puts the input at the bottom while a short chat would hide it, a question too", () => {
    const [chat, held] = h.children as { render(width: number): string[] }[];
    if (!chat || !held) throw new Error();
    chat.render = () => ["one", "two"];
    h.children.push({ render: () => ["footer"] });
    const rows = () => {
      const input = h.editor.render(80);
      const above = h.overlays.flatMap(({ component }) => component.render(80));
      return { input, above };
    };
    expect(rows().input.length).toBeLessThan(10);
    enterRoom(fakeRoom("a").room);
    void pick(h.ctx, { title: "Which?", choices, room: "a" });
    for (const _ of [1, 2]) {
      const { input, above } = rows();
      // The chat, the input and the footer fill the terminal's 30 rows.
      expect(2 + input.length + 1).toBe(30);
      // What the room does not cover is the input, and all of it.
      expect(input.slice(above.length - 2).join("\n")).toMatch(/^.*╭/);
      expect(input.slice(0, above.length - 2).join("")).toBe("");
      h.send(ESC);
    }
    leaveRoom();
    expect(rows().input.length).toBeLessThan(10);
  });

  it("stays on screen above a dialog of Pi's that has the input's place", () => {
    enterRoom(fakeRoom("a").room);
    h.editor.render(80);
    const tui = h.tui as unknown as { mode: string; children: unknown[] };
    tui.mode = "fullscreen";
    const slot = tui.children[1] as { children: unknown[]; render: unknown };
    slot.children = [];
    slot.render = () => ["Your answer", "> ", ""];
    const [screen] = h.overlays;
    expect(screen?.options?.visible?.(80, 30)).toBe(true);
    const rows = screen?.component.render(80) ?? [];
    expect(rows[0]).toContain("ROOM a");
    expect(rows).toHaveLength(27);
    // In the hub nothing covers its chat.
    leaveRoom();
    expect(h.overlays).toEqual([]);
  });

  it("keeps the draft and the history of a room and the hub's draft over a reload", () => {
    const a = fakeRoom("a");
    h.editor.setText("of the hub");
    enterRoom(a.room);
    h.send("i", ..."sent", ENTER, "i", ..."of a");
    leaveRoom();
    h.reload();
    enterRoom({ ...fakeRoom("a").room, input: a.room.input });
    expect(h.screen()).toContain("of a");
    expect(h.editor.getText()).toBe("of the hub");
    h.send("i", ctrl("c"), UP);
    expect(a.room.input.draft).toBe("sent");
  });
});

const choices = [{ label: "First" }, { label: "Second" }];

describe("questions and dialogs beside a room", () => {
  it("shows a room's question only there, and leaves it waiting on esc", async () => {
    const a = fakeRoom("a");
    const answered = vi.fn();
    h.send("i", "x");
    const answer = pick(h.ctx, { title: "Which?", choices, room: "a" });
    void answer.then(answered);
    expect(h.screen()).toContain("INSERT");
    h.send(ENTER);
    expect(h.hub).toEqual(["submit x"]);
    enterRoom(a.room);
    expect(h.screen()).toContain("Which?");
    expect(h.screen()).toContain("esc hub · ctrl+c cancel");
    pause();
    h.send(ESC);
    await flush();
    expect(currentRoom()).toBeUndefined();
    expect(answered).not.toHaveBeenCalled();
    expect(h.screen()).toContain("NORMAL");
    enterRoom(a.room);
    pause();
    h.send(TAB, ENTER);
    await expect(answer).resolves.toBe("Second");
    const cancelled = pick(h.ctx, { title: "Which?", choices, room: "a" });
    pause();
    h.send(ctrl("c"));
    await expect(cancelled).resolves.toBeUndefined();
    expect(currentRoom()).toBe(a.room);
  });

  it("shows every key of a room's question at 80 columns, beside its title or below", () => {
    enterRoom(fakeRoom("a").room);
    const rows = () => h.editor.render(80);
    const row = (text: string) =>
      rows().findIndex((line) => line.includes(text));
    void pick(h.ctx, { title: "Which?", choices, room: "a" });
    expect(row("esc hub · ctrl+c cancel")).toBe(row("Which?"));
    pause();
    h.send(ctrl("c"));
    const title = "Open draft pull request";
    for (const _ of [1, 2]) void pick(h.ctx, { title, choices, room: "a" });
    expect(row("esc hub · ctrl+c cancel")).toBe(row(title) + 1);
    expect(rows().join("")).toContain("1 more waiting");
  });

  it("takes esc as no to what the user asked for from a room", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    const answer = inRoom(() => pick(h.ctx, { title: "Archive?", choices }));
    expect(h.screen()).toContain("enter pick · esc cancel");
    pause();
    h.send(ESC);
    await expect(answer).resolves.toBeUndefined();
    expect(currentRoom()).toBe(a.room);
  });

  it("goes on with the draft when a question comes up under the typing", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send("i", ..."ab");
    const answer = pick(h.ctx, { title: "Which?", choices, room: "a" });
    h.send("c", TAB, "d");
    expect(h.screen()).toContain("Which?");
    expect(a.room.input.draft).toBe("abcd");
    // The line was meant to be sent, and is, in the room.
    h.send(ENTER, "e");
    expect([a.sent, h.hub]).toEqual([["abcd"], []]);
    pause();
    h.send(TAB, ENTER);
    await expect(answer).resolves.toBe("Second");
    expect(h.screen()).toContain("NORMAL");
  });

  it("takes no key until the user has seen a question, whatever hid it", async () => {
    const answers: (string | undefined)[] = [];
    // The external editor has the terminal while it is asked.
    h.tui.stopped = true;
    void pick(h.ctx, { title: "Archive it?", choices }).then((answer) =>
      answers.push(answer),
    );
    pause();
    h.tui.stopped = false;
    h.tui.terminal.start();
    h.send(ENTER);
    // A dialog of Pi's has the keys.
    pause();
    h.editor.focused = false;
    pause();
    h.editor.focused = true;
    h.send(ENTER);
    await flush();
    expect(answers).toEqual([]);
    pause();
    h.send(ENTER);
    await flush();
    expect(answers).toHaveLength(1);
  });

  it("waits for the editor when a room asks before there is one", async () => {
    const a = fakeRoom("a");
    h.dispose();
    enterRoom(a.room);
    const answer = pick(h.ctx, { title: "Which?", choices, room: "a" });
    expect(h.hub).toEqual([]);
    h.reload();
    expect(h.screen()).toContain("Which?");
    h.send(ENTER);
    pause();
    h.send(TAB, ENTER);
    await expect(answer).resolves.toBe("Second");
  });

  it("keeps the hub's pick for the hub until the user is out, and says that it waits", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    const answer = pick(h.ctx, { title: "Of the hub?", choices });
    expect(h.screen()).not.toContain("Of the hub?");
    expect(hubWaits()).toBe(true);
    h.send("i", "x", ENTER);
    await flush();
    expect(a.sent).toEqual(["x"]);
    h.send(ESC, ESC);
    expect(h.screen()).toContain("Of the hub?");
    pause();
    h.send(TAB, ENTER);
    await expect(answer).resolves.toBe("Second");
  });

  it("holds the dialogs of other extensions until the user is out", async () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    const answer = h.ctx.ui.confirm("Delete?", "it all");
    const stopping = new AbortController();
    const dropped = h.ctx.ui.select("Pick", ["1"], { signal: stopping.signal });
    const late = h.ctx.ui.input("Name", "", { timeout: 1 });
    await expect(late).resolves.toBeUndefined();
    stopping.abort();
    await expect(dropped).resolves.toBeUndefined();
    expect([h.hub, hubWaits()]).toEqual([[], true]);
    h.send(ESC);
    await flush();
    expect(h.hub).toEqual(["confirm Delete?"]);
    h.answers[0]?.(true);
    await expect(answer).resolves.toBe(true);
  });

  it("shows a dialog at once that the user opened from the room", async () => {
    const a = fakeRoom("a");
    registerCommand({
      name: "ask",
      inRoom: true,
      execute: async (_args, ctx) => {
        await flush();
        void ctx.ui.input("From here");
      },
    });
    enterRoom(a.room);
    h.send("/", ..."ask", ENTER);
    await flush();
    await flush();
    expect(h.hub).toEqual(["input From here"]);
  });

  it("shows the hub's notices in the room as well", () => {
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.ctx.ui.notify("Something ended", "warning");
    expect(a.said).toEqual(["warning: hub Something ended"]);
  });

  it("puts what another extension pastes into the hub's draft, a shortcut's too", async () => {
    const a = fakeRoom("a");
    let formatted = () => {};
    h.editor.onExtensionShortcut = (data) => {
      if (data !== ctrl("y")) return false;
      void new Promise<void>((done) => {
        formatted = done;
      }).then(() => h.ctx.ui.pasteToEditor(", formatted"));
      return true;
    };
    h.send("i", "x", ctrl("y"));
    enterRoom(a.room);
    h.send("i", "y");
    h.ctx.ui.pasteToEditor(", theirs");
    formatted();
    await flush();
    expect([h.editor.getText(), a.room.input.draft]).toEqual([
      "x, theirs, formatted",
      "y",
    ]);
  });
});

describe("a reload", () => {
  const WAIT =
    "What you paste or edit elsewhere is still on its way: try again in a moment";
  it("waits for what is pasted into a room, for a few seconds", async () => {
    let read = () => {};
    h.editor.onPasteImage = () => {
      void new Promise<void>((done) => {
        read = done;
      }).then(() => h.editor.insertTextAtCursor?.("late"));
    };
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send("i", ctrl("v"));
    expect([reloadPi(), h.hub]).toEqual([WAIT, []]);
    // From the hub as well, whose draft would get it.
    leaveRoom();
    h.editor.setAutocompleteProvider?.(provider("reload"));
    h.send("/", ..."reload", ENTER);
    await flush();
    expect([h.notes, h.hub]).toEqual([[WAIT], []]);
    read();
    await flush();
    expect(a.room.input.draft).toBe("late");
    expect(reloadPi()).toBeUndefined();
    expect(h.hub).toEqual(["submit /reload"]);
    // A read that never ends holds nothing for long.
    enterRoom(a.room);
    h.send("i", ctrl("v"));
    expect(reloadPi()).toBe(WAIT);
    const now = Date.now() + 5000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect(reloadPi()).toBeUndefined();
    expect(h.hub).toHaveLength(2);
  });

  it("waits while the external editor has the terminal", () => {
    enterRoom(fakeRoom("a").room);
    h.tui.stopped = true;
    expect(reloadPi()).toBe(WAIT);
    h.tui.stopped = false;
    expect(reloadPi()).toBeUndefined();
  });
});

describe("quitting", () => {
  // `ctx.shutdown()` only asks Pi to end once its turn is over: the keys end
  // it through Pi's own exit, which does not wait, and so does `/quit`.
  it.each<[string, string[]]>([
    ["/quit", ["/", ..."quit", ENTER]],
    ["ctrl+d", [ctrl("d")]],
    ["ctrl+c twice", [ctrl("c"), ctrl("c")]],
  ])("with %s ends Pi at once, in the hub and in a room", (_, keys) => {
    // The hub's turn is aborted first, so that what is stopped knows why.
    h.send(...keys);
    expect(h.hub).toEqual(["abort", "exit"]);
    h.hub.length = 0;
    enterRoom(fakeRoom("a").room);
    h.send(...keys);
    expect(h.hub).toEqual(["abort", "exit"]);
    expect(quitting()).toBe(true);
  });

  it("asks nothing, and clears the draft with the first ctrl+c", () => {
    h.send("i", ..."hi", ctrl("c"));
    expect(h.hub).toEqual([]);
    expect(quitting()).toBe(false);
    h.send(ctrl("d"));
    expect(h.hub).toEqual(["abort", "exit"]);
    expect(h.screen()).not.toContain("Quit");
  });

  it("leaves ctrl+d to a draft that holds something", () => {
    h.send("i", ..."hi", ctrl("d"));
    expect(h.hub).toEqual([]);
    expect(quitting()).toBe(false);
  });

  it("goes by the action Pi has for its exit where it set no handler for the key", () => {
    h.editor.onCtrlD = undefined;
    h.send("/", ..."quit", ENTER);
    expect(h.hub).toEqual(["abort", "app.exit"]);
  });
});

describe("what there is to read beside a conversation", () => {
  const document = (id: string): Presentation => ({
    id,
    title: `Title of ${id}`,
    text: Array.from({ length: 80 }, (_, i) => `${id} row ${i + 1}`).join(
      "\n\n",
    ),
    status: "waits",
  });
  /** A conversation's plan and spec, and what of them it offers. */
  function source(name: string) {
    const state = {
      offered: undefined as Presentation | undefined,
      plan: document(`${name}-plan`) as Presentation | string,
    };
    const presents: Presents = {
      keys: { p: "plan", s: "spec" },
      offered: () => state.offered,
      byKey: (key) => (key === "s" ? document(`${name}-spec`) : state.plan),
    };
    return { state, presents };
  }
  /** Pi's screen as its fullscreen mode lays it out, as wide as the owner's. */
  function fullscreen(columns = 160) {
    const tui = h.tui as unknown as {
      mode: string;
      terminal: { columns: number };
      layoutRoot?: unknown;
      setLayoutRoot(root: unknown): void;
    };
    const pis = {
      children: [
        { primary: true, scrollBy() {}, render: () => [], invalidate() {} },
        { render: () => [], invalidate() {} },
      ],
      render: () => [],
      invalidate() {},
    };
    tui.mode = "fullscreen";
    tui.terminal.columns = columns;
    tui.layoutRoot = pis;
    tui.setLayoutRoot = (root) => {
      tui.layoutRoot = root;
    };
    return { tui, pis, beside: () => tui.layoutRoot !== pis };
  }
  /** A frame, and whatever it found to put right afterwards. */
  const frame = async () => {
    h.editor.render(80);
    await flush();
  };
  /** The rows over Pi's chat, at the terminal's width. */
  const over = (columns: number) =>
    h.overlays
      .filter(({ options }) => options?.visible?.(columns, 30) !== false)
      .flatMap(({ component }) => component.render(columns))
      .join("\n");

  it("opens what the hub's conversation offers, in a column of Pi's layout", () => {
    const screen = fullscreen();
    const hub = source("hub");
    presentInHub(hub.presents);
    viewerChanged();
    expect(screen.beside()).toBe(false);
    hub.state.offered = document("q1");
    viewerChanged();
    expect(screen.beside()).toBe(true);
    expect(h.overlays).toHaveLength(0);
  });

  it("draws no column in Pi's regular mode or a narrow terminal, and says so to who asks", () => {
    const hub = source("hub");
    hub.state.offered = document("q1");
    presentInHub(hub.presents);
    viewerChanged();
    h.send("p");
    expect(h.notes).toEqual([expect.stringContaining("no room beside")]);
    const screen = fullscreen(124);
    h.send("p");
    expect(screen.beside()).toBe(false);
    expect(h.notes).toHaveLength(2);
    expect(h.editor.getText()).toBe("");
  });

  it("closes on esc in normal mode, and stays closed while the same thing is offered", () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("q1");
    presentInHub(hub.presents);
    viewerChanged();
    h.send("i", "x", ESC);
    expect(screen.beside()).toBe(true);
    h.send(ESC);
    expect(screen.beside()).toBe(false);
    viewerChanged();
    expect(screen.beside()).toBe(false);
    hub.state.offered = document("q2");
    viewerChanged();
    expect(screen.beside()).toBe(true);
    hub.state.offered = undefined;
    viewerChanged();
    expect(screen.beside()).toBe(false);
    expect(h.editor.getText()).toBe("x");
    expect(h.hub).toEqual([]);
  });

  it("opens again what was only gone for a while, and what the user never closed", () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("spec");
    presentInHub(hub.presents);
    viewerChanged();
    hub.state.offered = document("q1");
    viewerChanged();
    // Its session ended, and asks the same again as it is back.
    hub.state.offered = undefined;
    viewerChanged();
    expect(screen.beside()).toBe(false);
    hub.state.offered = document("q1");
    viewerChanged();
    expect(screen.beside()).toBe(true);
    // Answered: the spec, which nobody closed, is there again.
    hub.state.offered = document("spec");
    viewerChanged();
    expect(screen.beside()).toBe(true);
    // Closing what a key opened closes what is offered beside it too.
    h.send("p", "p");
    expect(screen.beside()).toBe(false);
    viewerChanged();
    expect(screen.beside()).toBe(false);
  });

  it("closes what came to be offered since the last look along with what is shown", () => {
    const screen = fullscreen();
    const hub = source("hub");
    presentInHub(hub.presents);
    h.send("p");
    // Nobody said yet that there is something new.
    hub.state.offered = document("spec");
    h.send(ESC);
    expect(screen.beside()).toBe(false);
    viewerChanged();
    expect(screen.beside()).toBe(false);
  });

  it("shows what is offered at once where what a key opened is gone", () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("spec");
    presentInHub(hub.presents);
    viewerChanged();
    h.send("p");
    hub.state.plan = document("another");
    viewerChanged();
    expect(screen.beside()).toBe(true);
  });

  it("opens nothing a second time: what was closed stays closed when it is offered again", () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("spec");
    presentInHub(hub.presents);
    viewerChanged();
    h.send(ESC);
    hub.state.offered = document("q1");
    viewerChanged();
    expect(screen.beside()).toBe(true);
    // The plan is answered, and the spec is what is left to offer.
    hub.state.offered = document("spec");
    viewerChanged();
    expect(screen.beside()).toBe(false);
  });

  it("opens and closes by the keys of normal mode, which never reach the draft", () => {
    const screen = fullscreen();
    const hub = source("hub");
    presentInHub(hub.presents);
    h.send("i", ..."pjs", ESC);
    expect(h.editor.getText()).toBe("pjs");
    expect(screen.beside()).toBe(false);
    h.send("p");
    expect(screen.beside()).toBe(true);
    h.send("j", "J", "k", "K");
    h.send("s");
    expect(screen.beside()).toBe(true);
    h.send("s");
    expect(screen.beside()).toBe(false);
    hub.state.plan = "It has no plan yet";
    h.send("p");
    expect(screen.beside()).toBe(false);
    expect(h.notes).toEqual(["It has no plan yet"]);
    expect(h.editor.getText()).toBe("pjs");
  });

  it("closes a plan a key opened once another took its place", () => {
    const screen = fullscreen();
    const hub = source("hub");
    presentInHub(hub.presents);
    h.send("p");
    expect(screen.beside()).toBe(true);
    // It was answered: what the key opens now is the installed one.
    hub.state.plan = document("installed");
    viewerChanged();
    expect(screen.beside()).toBe(false);
    h.send("p");
    expect(screen.beside()).toBe(true);
  });

  it("leaves Pi's selection to the chat while a draft is typed: an empty popup is no overlay", async () => {
    fullscreen();
    const shown = () =>
      h.overlays.filter(({ options }) => options?.visible?.(160, 30) !== false);
    h.send("i", "x");
    await frame();
    expect(shown()).toHaveLength(0);
    h.send(ESC, "/");
    expect(shown()).toHaveLength(1);
  });

  it("leaves the keys of the modes to them", () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("q1");
    presentInHub(hub.presents);
    viewerChanged();
    h.send("g");
    expect(h.screen()).toContain("GIT");
    h.send(ESC);
    expect(screen.beside()).toBe(true);
  });

  it("puts its column back after Pi put its own root back, and follows the width", async () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("q1");
    presentInHub(hub.presents);
    viewerChanged();
    screen.tui.setLayoutRoot(screen.pis);
    await frame();
    expect(screen.beside()).toBe(true);
    const wide = screen.tui.layoutRoot;
    screen.tui.terminal.columns = 130;
    await frame();
    expect(screen.beside()).toBe(true);
    expect(screen.tui.layoutRoot).not.toBe(wide);
    screen.tui.terminal.columns = 100;
    await frame();
    expect(screen.beside()).toBe(false);
    screen.tui.terminal.columns = 160;
    screen.tui.mode = "regular";
    await frame();
    expect(screen.beside()).toBe(false);
    screen.tui.mode = "fullscreen";
    await frame();
    expect(screen.beside()).toBe(true);
  });

  it("keeps what was open when another cannot be drawn, and draws it again with the room", async () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("q1");
    presentInHub(hub.presents);
    viewerChanged();
    screen.tui.terminal.columns = 100;
    await frame();
    h.send("s");
    expect(h.notes).toEqual([expect.stringContaining("no room beside")]);
    screen.tui.terminal.columns = 160;
    await frame();
    expect(screen.beside()).toBe(true);
  });

  it("asks a root that would not take its column again only once Pi has another", async () => {
    const screen = fullscreen();
    const other = { children: [], render: () => [], invalidate() {} };
    screen.tui.layoutRoot = other;
    const set = vi.spyOn(screen.tui, "setLayoutRoot");
    const hub = source("hub");
    hub.state.offered = document("q1");
    presentInHub(hub.presents);
    viewerChanged();
    await frame();
    await frame();
    expect(set).not.toHaveBeenCalled();
    expect(screen.tui.layoutRoot).toBe(other);
    screen.tui.layoutRoot = screen.pis;
    await frame();
    expect(screen.beside()).toBe(true);
  });

  it("gives Pi its root back when the editor goes", () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("q1");
    presentInHub(hub.presents);
    viewerChanged();
    h.dispose();
    expect(screen.beside()).toBe(false);
    viewerChanged();
    expect(screen.beside()).toBe(false);
  });

  it("draws a room's own beside its conversation, in the room's screen", () => {
    const screen = fullscreen();
    const hub = source("hub");
    hub.state.offered = document("q1");
    presentInHub(hub.presents);
    viewerChanged();
    const inside = source("a");
    const a = fakeRoom("a");
    enterRoom({ ...a.room, presents: inside.presents });
    expect(screen.beside()).toBe(false);
    expect(over(160)).not.toContain("Title of");
    inside.state.offered = document("a-q1");
    viewerChanged();
    expect(screen.beside()).toBe(false);
    const rows = over(160).split("\n");
    expect(rows[0]).toMatch(/^ROOM a +.*│.* Title of a-q1/);
    expect(rows[2]).toContain("a-q1 row 1");
    h.send("j", "j");
    expect(over(160).split("\n")[2]).toContain("a-q1 row 2");
    expect(a.sent).toEqual([]);
    leaveRoom();
    expect(screen.beside()).toBe(true);
  });

  it("gives the wheel to whatever it is over", () => {
    fullscreen();
    const inside = source("a");
    inside.state.offered = document("a-q1");
    const a = fakeRoom("a");
    enterRoom({ ...a.room, presents: inside.presents });
    over(160);
    const screenOverlay = h.overlays[0]?.component as Component & {
      handleMouse(event: object): unknown;
    };
    const wheel = (x: number) =>
      screenOverlay.handleMouse({ type: "wheel", wheelDelta: 2, x, y: 3 });
    wheel(120);
    expect(a.room.scroll).not.toHaveBeenCalled();
    expect(over(160).split("\n")[2]).toContain("a-q1 row 2");
    wheel(10);
    expect(a.room.scroll).toHaveBeenCalledTimes(1);
  });

  it("closes on the first esc in a room, and only the next one goes out", () => {
    fullscreen();
    const inside = source("a");
    inside.state.offered = document("a-q1");
    const a = fakeRoom("a");
    enterRoom({ ...a.room, presents: inside.presents });
    expect(over(160)).toContain("Title of a-q1");
    h.send(ESC);
    expect(over(160)).not.toContain("Title of a-q1");
    expect(currentRoom()?.id).toBe("a");
    h.send(ESC);
    expect(currentRoom()).toBeUndefined();
  });

  it("keeps a room in Pi's regular mode whole, however wide", () => {
    const screen = fullscreen();
    screen.tui.mode = "regular";
    const inside = source("a");
    inside.state.offered = document("a-q1");
    const a = fakeRoom("a");
    enterRoom({ ...a.room, presents: inside.presents });
    expect(over(160)).not.toContain("Title of a-q1");
    h.send("p");
    expect([...h.notes, ...a.said].join()).toContain("no room beside");
    h.send(ESC);
    expect(currentRoom()).toBeUndefined();
  });

  it("keeps a narrow room whole, and its keys out of the way", () => {
    fullscreen(100);
    const inside = source("a");
    inside.state.offered = document("a-q1");
    const a = fakeRoom("a");
    enterRoom({ ...a.room, presents: inside.presents });
    expect(over(100)).not.toContain("Title of a-q1");
    h.send(ESC);
    expect(currentRoom()).toBeUndefined();
  });
});

describe("a view's key, pressed in another view", () => {
  /**
   * A view as the modes make them: a list whose `X` acts on what its last
   * frame offered, `v` for its details, and whatever else is pressed
   * written down as it reaches the screen.
   */
  function view(name: string, entryKey: string, log: string[], inRoom = true) {
    const keys = () => [
      {
        title: "A row",
        keys: [
          {
            keys: ["X"],
            does: "end it",
            hint: "end",
            run: () => void log.push(`${name}: ended`),
          },
        ],
      },
    ];
    const def = createScreenMode({
      name,
      entryKey,
      inRoom,
      root: () => ({
        keys,
        onExit: () => void log.push(`${name}: list left`),
        handleInput(data, mode) {
          if (data === "v")
            def.screens.push(
              {
                keys: () => [],
                onExit: () => void log.push(`${name}: details left`),
                handleInput: (key) => void log.push(`${name} details: ${key}`),
                render: () => [`details of ${name}`],
              },
              mode,
            );
          else if (!runKey(keys(), data, mode, def.screens.offered))
            log.push(`${name}: ${data}`);
        },
        render: () => [`list of ${name}`],
      }),
      onEnter: () => void log.push(`${name}: entered`),
      onExit: () => void log.push(`${name}: exited`),
    });
    registerMode(def);
    return def;
  }

  it("opens that view from the list, the details and the keys, and leaves the first as esc does", () => {
    const log: string[] = [];
    view("obj", "o", log);
    view("notes", "n", log);
    // What leaving by esc does, from the details: the measure of a switch.
    h.send("o", "v", ESC, ESC);
    const byEsc = log.splice(0);
    expect(byEsc).toEqual([
      "obj: entered",
      "obj: details left",
      "obj: list left",
      "obj: exited",
    ]);
    expect(h.screen()).toContain("NORMAL");

    h.send("o", "v", "n");
    expect(log).toEqual([...byEsc, "notes: entered"]);
    expect(h.screen()).toContain("list of notes");
    // Back in the first view it is at its list, as on any entry.
    log.length = 0;
    h.send("o");
    expect(log).toEqual(["notes: list left", "notes: exited", "obj: entered"]);
    expect(h.screen()).toContain("list of obj");
    expect(h.screen()).not.toContain("details of obj");

    // From the keys of a screen too, which are a screen over it.
    h.send("v", "?");
    expect(h.screen()).toContain("Obj · keys");
    log.length = 0;
    h.send("n");
    expect(log).toEqual([
      "obj: details left",
      "obj: list left",
      "obj: exited",
      "notes: entered",
    ]);
    expect(h.screen()).toContain("list of notes");
  });

  it("goes to normal mode on esc, never back to the view before", () => {
    const log: string[] = [];
    view("obj", "o", log);
    view("notes", "n", log);
    h.send("o", "n", ESC);
    const screen = h.screen();
    expect(screen).toContain("NORMAL");
    expect(screen).not.toContain("list of");
    // Inside a view esc stays one step back.
    h.send("o", "n", "v", ESC);
    expect(h.screen()).toContain("list of notes");
    h.send(ESC);
    expect(h.screen()).toContain("NORMAL");
  });

  it("does nothing for the view's own key, and gives the screen every key that opens no view", () => {
    const log: string[] = [];
    view("obj", "o", log);
    view("notes", "n", log);
    h.send("o");
    log.length = 0;
    h.send("o");
    expect(log).toEqual([]);
    expect(h.screen()).toContain("list of obj");
    // Insert's key, and that of a mode that draws no screen: only normal mode opens those.
    h.send("i", "g", "x");
    expect(log).toEqual(["obj: i", "obj: g", "obj: x"]);
    h.send("v", "o", "i");
    expect(log.slice(3)).toEqual(["obj details: i"]);
    expect(h.screen()).toContain("details of obj");
  });

  it("is no key of a mode that is no view: what is typed there stays typed", () => {
    const log: string[] = [];
    view("obj", "o", log);
    h.send("i", ..."no");
    expect(h.editor.getText()).toBe("no");
    expect(log).toEqual([]);
    h.send(ESC, "/", ..."on");
    expect(h.screen()).not.toContain("list of obj");
    expect(log).toEqual([]);
  });

  it("acts in the view it opened on nothing that no frame of it drew", () => {
    const log: string[] = [];
    view("obj", "o", log);
    view("notes", "n", log);
    h.send("o");
    h.screen();
    h.send("X");
    expect(log).toContain("obj: ended");
    // The frame on screen is still the first view's: `X` is offered there, not here.
    log.length = 0;
    h.send("n", "X");
    expect(log).not.toContain("notes: ended");
    h.screen();
    h.send("X");
    expect(log).toContain("notes: ended");
    // Nor on what a frame of an earlier visit drew: back in the first view,
    // which has drawn and offered `X` before, nothing is offered until it draws again.
    log.length = 0;
    h.send("o", "X");
    expect(log).not.toContain("obj: ended");
    h.screen();
    h.send("X");
    expect(log).toContain("obj: ended");
  });

  it("follows the room's rules, as the key does in normal mode", () => {
    const log: string[] = [];
    view("obj", "o", log);
    view("hubs", "u", log, false);
    view("notes", "n", log);
    const a = fakeRoom("a");
    enterRoom(a.room);
    h.send("o");
    expect(h.screen()).toContain("list of obj");
    // A view that heeds rooms opens from another, there as in the hub, and the room stays.
    log.length = 0;
    h.send("n");
    expect(log).toEqual(["obj: list left", "obj: exited", "notes: entered"]);
    expect(h.screen()).toContain("list of notes");
    expect(a.said).toEqual([]);
    expect(currentRoom()?.id).toBe("a");
    h.send("o");
    expect(h.screen()).toContain("list of obj");
    log.length = 0;
    h.send("u");
    // The way to the hub is said from where they are: esc here closes the view.
    expect(a.said).toEqual([
      "warning: HUBS mode is about the hub: esc closes this view, and from normal mode it goes there",
    ]);
    expect(log).toEqual([]);
    expect(h.screen()).toContain("list of obj");
    // Out of the view it is the room again, not the hub, and there the key says the short way.
    h.send(ESC);
    expect(currentRoom()?.id).toBe("a");
    h.send("u");
    expect(a.said[1]).toBe(
      "warning: HUBS mode is about the hub: esc goes there",
    );
    h.send(ESC);
    expect(currentRoom()).toBeUndefined();
  });
});
