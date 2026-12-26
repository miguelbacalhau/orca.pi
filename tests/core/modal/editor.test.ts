import type {
  CustomEditor,
  ExtensionContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteProvider,
  type Component,
  type Container,
  CURSOR_MARKER,
  Editor,
  type EditorComponent,
  type EditorTheme,
  type OverlayHandle,
  type OverlayOptions,
  renderFakeCursor,
  type TUI,
  TUI_KEYBINDINGS,
  KeybindingsManager as TuiKeybindingsManager,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCmdMode } from "../../../src/core/modal/cmdline.ts";
import {
  createInsertMode,
  type EditorFactory,
  modalEditorFactory,
} from "../../../src/core/modal/editor.ts";
import {
  registerCommand,
  registerMode,
} from "../../../src/core/modal/registry.ts";
import type {
  ModeContext,
  ModeDefinition,
} from "../../../src/core/modal/types.ts";
import { ONE_DARK } from "../../../src/core/theme/api.ts";
import { styleThrough } from "../theme/stub.ts";

const ESC = "\x1b";
const CTRL_P = "\x10";
const CTRL_D = "\x04";
const CTRL_N = "\x0e";
const ENTER = "\r";
const PASTE = `${ESC}[200~pasted${ESC}[201~`;
/** `text` as a terminal pastes it. */
const paste = (text: string) => `${ESC}[200~${text}${ESC}[201~`;

/** Lets every pending microtask and timer-less continuation run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A stand-in for a real panel mode such as `modes/git`: `w` focuses a
 * worktree list, the first Escape only clears that focus, the second leaves,
 * and a bordered panel is drawn above the input.
 */
function worktreePanelMode(): ModeDefinition {
  let focused = false;
  return {
    name: "git",
    entryKey: "g",
    color: "accent",
    onExit() {
      focused = false;
    },
    onEscape(mode) {
      if (!focused) return false;
      focused = false;
      mode.requestRender();
      return true;
    },
    handleInput(data) {
      if (data === "w") focused = true;
    },
    renderAbove(width) {
      const inner = Math.max(0, width - 2);
      const box = (text: string) => `│${text.padEnd(inner).slice(0, inner)}│`;
      return [
        `┌ Worktrees ${"─".repeat(Math.max(0, inner - 11))}┐`,
        box(focused ? " > main" : " * main"),
        box(" M file.ts"),
        `└${"─".repeat(inner)}┘`,
      ];
    },
  };
}

// The registry is anchored on globalThis, so it outlives module reloads and
// leaks between tests unless the anchor itself is cleared.
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/modal-registry")
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * A real pi-tui manager seeded with the `app.*` bindings these tests exercise.
 * `matches()` returns false for anything unseeded, so CustomEditor's full
 * action loop stays safe. The cast bridges pi-coding-agent's nominally
 * distinct (private-member-carrying) declaration of the same class.
 */
function makeKeybindings(): KeybindingsManager {
  return new TuiKeybindingsManager({
    ...TUI_KEYBINDINGS,
    "app.interrupt": { defaultKeys: "escape", description: "Cancel or abort" },
    "app.exit": { defaultKeys: "ctrl+d", description: "Exit" },
    "app.model.cycleForward": {
      defaultKeys: "ctrl+p",
      description: "Cycle to next model",
    },
  }) as unknown as KeybindingsManager;
}

/**
 * Colors default to identity spies: every geometry assertion reads visible
 * columns, so rendered output must stay free of escape sequences the widths
 * would not account for. Pass a marking `borderColor` to tell themed chrome
 * apart from raw glyphs.
 */
function createEditor(
  previous?: EditorFactory,
  borderColor = vi.fn((str: string) => str),
  mode: TUI["mode"] = "regular",
) {
  const requestRender = vi.fn();
  const fg = vi.fn((_color: string, text: string) => text);
  const inverse = vi.fn((text: string) => text);
  // A dark theme, under which a mode's own hue draws through `fg` by its
  // One Dark name; a test sets `appearance` to reach a color's fallback.
  const appTheme = {
    fg,
    inverse,
    style: styleThrough(fg),
    appearance: "dark",
  } as unknown as Theme;
  // Every handle also reports to the shared `overlay`, so a test showing one
  // overlay can assert on it directly; `handles` tells several apart.
  const overlay = { hide: vi.fn(), setHidden: vi.fn() };
  const handles: { hide: ReturnType<typeof vi.fn> }[] = [];
  const showOverlay = vi.fn(
    (_component: Component, _options?: OverlayOptions) => {
      const handle = {
        hide: vi.fn(() => overlay.hide()),
        setHidden: vi.fn((hidden: boolean) => overlay.setHidden(hidden)),
      };
      handles.push(handle);
      return handle as unknown as OverlayHandle;
    },
  );
  const children: Component[] = [];
  let hardwareCursor = false;
  const tui = {
    requestRender,
    terminal: { rows: 30, columns: 80, write: vi.fn() },
    getShowHardwareCursor: () => hardwareCursor,
    setShowHardwareCursor: vi.fn((value: boolean) => {
      hardwareCursor = value;
    }),
    mode,
    children,
    showOverlay,
  } as unknown as TUI;
  const identity = (text: string) => text;
  const selectList = {
    selectedPrefix: vi.fn(identity),
    selectedText: vi.fn(identity),
    description: vi.fn(identity),
    scrollInfo: vi.fn(identity),
    noMatch: vi.fn(identity),
  };
  const editorTheme = { borderColor, selectList } as unknown as EditorTheme;
  const notify = vi.fn();
  const ctx = {
    ui: { theme: appTheme, notify },
    // What a quit does first.
    abort: () => {},
  } as unknown as ExtensionContext;
  const factory = modalEditorFactory(ctx, previous);
  const editor = factory(tui, editorTheme, makeKeybindings());
  return {
    editor,
    dispose: factory.dispose,
    handles,
    tui,
    requestRender,
    fg,
    inverse,
    borderColor,
    appTheme,
    children,
    showOverlay,
    overlay,
    selectList,
    notify,
  };
}

/** A component `rows` lines tall, as a transcript or footer stand-in. */
function block(
  rows: number,
  render = vi.fn(),
): Component & { render: typeof render } {
  render.mockImplementation((): string[] =>
    Array.from({ length: rows }, () => "x"),
  );
  return { render, invalidate: () => {} };
}

/** A pi-style container: its rows are its children's, concatenated. */
function container(...children: Component[]): Container {
  return {
    children,
    render: (width: number) => children.flatMap((child) => child.render(width)),
    invalidate: () => {},
  } as unknown as Container;
}

/** Mounts the editor the way pi does: transcript, its container, below, footer. */
function mount(
  created: ReturnType<typeof createEditor>,
  transcriptRows: number,
) {
  const transcript = block(transcriptRows);
  const below = block(1);
  const footer = block(2);
  created.children.push(transcript, container(created.editor), below, footer);
  return { transcript, below, footer };
}

/** Captures the ModeContext a registered mode is handed. */
function captureContext(name = "fake", entryKey = "f") {
  let captured: ModeContext | undefined;
  registerMode({
    name,
    entryKey,
    onEnter: (mode) => {
      captured = mode;
    },
    handleInput: () => {},
  });
  return () => {
    if (captured === undefined) throw new Error("mode never entered");
    return captured;
  };
}

/** Registers a mode carrying a floating menu, entered with `m`. */
function registerMenuMode(
  items: { label: string; description?: string }[],
  selected = -1,
  render?: () => string[],
) {
  const menu = vi.fn(() => ({ items, selected }));
  registerMode({
    name: "menu",
    entryKey: "m",
    handleInput: () => {},
    menu,
    render,
  });
  return menu;
}

/** The component and options of the last overlay `pick` accepts. */
function shownOverlay(
  showOverlay: ReturnType<typeof createEditor>["showOverlay"],
  pick: (options: OverlayOptions) => boolean,
) {
  const call = showOverlay.mock.calls.findLast(
    ([, options]) => options !== undefined && pick(options),
  );
  if (call === undefined) throw new Error("no such overlay was shown");
  const [component, options] = call;
  if (options === undefined) throw new Error("overlay shown without options");
  return { component, options };
}

/** The menu overlay: the one anchored to the input's bottom-left. */
function shownMenu(
  showOverlay: ReturnType<typeof createEditor>["showOverlay"],
) {
  return shownOverlay(
    showOverlay,
    (options) => options.anchor === "bottom-left",
  );
}

/** The screen overlay: the one pinned to row 0. */
function shownScreen(
  showOverlay: ReturnType<typeof createEditor>["showOverlay"],
) {
  return shownOverlay(showOverlay, (options) => options.row === 0);
}

/** A provider that records what it is asked and answers with `items`. */
function fakeProvider(items: { value: string; label: string }[] = []) {
  const provider: AutocompleteProvider = {
    triggerCharacters: ["#"],
    getSuggestions: vi.fn(async () => ({ items, prefix: "" })),
    applyCompletion: vi.fn((lines, cursorLine, cursorCol) => ({
      lines,
      cursorLine,
      cursorCol,
    })),
    shouldTriggerFileCompletion: vi.fn(() => false),
  };
  return provider;
}

/** A real SGR-coloring border color, as a live theme hands the editor. */
const ansiDim = (text: string): string => `\x1b[90m${text}\x1b[39m`;

/** Row 1 is always the box's `│ NAME │` middle row at widths >= 33. */
const labelRow = (editor: EditorComponent): string =>
  editor.render(80)[1] ?? "";

/** The hidden-row count a rule carries after `arrow`, or 0 without one. */
const hiddenCount = (rule: string | undefined, arrow: "↑" | "↓"): number =>
  Number(new RegExp(`${arrow} (\\d+) more`).exec(rule ?? "")?.[1] ?? 0);

/** Types into the editor one chunk at a time, as the terminal would. */
function send(editor: EditorComponent, ...chunks: string[]): void {
  for (const chunk of chunks) editor.handleInput(chunk);
}

/** An editor already switched into insert mode, with insert registered. */
function insertingEditor(previous?: EditorFactory) {
  registerMode(createInsertMode());
  const created = createEditor(previous);
  send(created.editor, "i");
  return created;
}

describe("modal caret", () => {
  it("blinks during text entry and restores the cursor on Escape or blur", () => {
    const { editor, tui } = insertingEditor();
    const focused = editor as CustomEditor;
    expect(tui.terminal.write).not.toHaveBeenCalled();
    focused.focused = true;
    expect(tui.terminal.write).toHaveBeenLastCalledWith("\x1b[1 q");
    expect(tui.getShowHardwareCursor()).toBe(true);
    focused.focused = false;
    expect(tui.terminal.write).toHaveBeenLastCalledWith("\x1b[0 q");
    expect(tui.getShowHardwareCursor()).toBe(false);
    focused.focused = true;
    send(editor, ESC);
    expect(tui.getShowHardwareCursor()).toBe(false);
    expect(tui.terminal.write).toHaveBeenLastCalledWith("\x1b[0 q");
  });

  it("replaces the solid cursor without losing its grapheme or position marker", () => {
    const { editor } = insertingEditor();
    (editor as CustomEditor).focused = true;
    editor.setText("a海");
    send(editor, "\x1b[D");
    const output = editor.render(80).join("\n");
    expect(output).toContain(`${CURSOR_MARKER}海`);
    expect(output).not.toContain(`${CURSOR_MARKER}\x1b[7m`);
    expect(output).not.toContain(renderFakeCursor("海"));
    send(editor, ESC);
    const normal = editor.render(80).join("\n");
    // Pi's solid draft cursor, which the TUI paints inverse.
    expect(normal).toContain(renderFakeCursor("海"));
    expect(normal).not.toContain(CURSOR_MARKER);
  });

  it("positions the block at the command line even with the completion menu open", () => {
    registerMode(createCmdMode());
    const { editor, tui, showOverlay } = createEditor();
    (editor as CustomEditor).focused = true;
    send(editor, "/", "a", "b", "c");
    expect(showOverlay).toHaveBeenCalledOnce();
    expect(tui.terminal.write).toHaveBeenLastCalledWith("\x1b[1 q");
    for (const width of [20, 40, 80]) {
      const output = editor.render(width).join("\n");
      expect(output).toContain(`│ abc${CURSOR_MARKER} `);
      expect(output).not.toContain(`${CURSOR_MARKER}\x1b[7m`);
    }
    (editor as CustomEditor).focused = false;
    expect(editor.render(80).join("\n")).not.toContain(CURSOR_MARKER);
    expect(tui.getShowHardwareCursor()).toBe(false);
  });

  it("supports cursor markers in other registered modes", () => {
    registerMode({
      name: "search",
      entryKey: "s",
      textInput: true,
      handleInput() {},
      render: () => [`query${CURSOR_MARKER}\x1b[7m \x1b[0m`],
    });
    const { editor } = createEditor();
    (editor as CustomEditor).focused = true;
    send(editor, "s");
    expect(editor.render(80).join("\n")).toContain(`query${CURSOR_MARKER} `);
  });

  it("strips a themed inverse cursor cell, which ends its inverse alone", () => {
    registerMode({
      name: "search",
      entryKey: "s",
      textInput: true,
      handleInput() {},
      render: () => [
        `query${CURSOR_MARKER}\x1b[7m \x1b[27m\x1b[2mtail\x1b[22m`,
      ],
    });
    const { editor } = createEditor();
    (editor as CustomEditor).focused = true;
    send(editor, "s");
    const output = editor.render(80).join("\n");
    expect(output).toContain(`query${CURSOR_MARKER} \x1b[2mtail\x1b[22m`);
  });

  it("keeps the draft cursor steady in normal and navigation modes", () => {
    registerMode({ name: "navigation", entryKey: "n", handleInput() {} });
    const { editor, tui } = createEditor();
    (editor as CustomEditor).focused = true;
    for (const key of ["", "n"]) {
      if (key) send(editor, key);
      const output = editor.render(80).join("\n");
      expect(output).not.toContain(CURSOR_MARKER);
      expect(output).toContain(renderFakeCursor(" "));
    }
    expect(tui.terminal.write).not.toHaveBeenCalled();
    expect(tui.getShowHardwareCursor()).toBe(false);
  });

  it("forwards focus to a wrapped editor and preserves existing hardware-cursor settings", () => {
    let base: Editor | undefined;
    const { editor, tui } = insertingEditor((tui, theme) => {
      base = new Editor(tui, theme);
      return base;
    });
    tui.setShowHardwareCursor(true);
    (editor as CustomEditor).focused = true;
    editor.setText("draft");
    expect(base?.focused).toBe(true);
    expect(editor.render(80).join("\n")).toContain(`${CURSOR_MARKER} `);
    (editor as CustomEditor).focused = false;
    expect(base?.focused).toBe(false);
    expect(tui.getShowHardwareCursor()).toBe(true);
  });
});

/** A recording stand-in for an editor installed before the modal substrate. */
function recordingBase() {
  const inputs: string[] = [];
  let text = "";
  const base: EditorComponent = {
    getText: () => text,
    setText: (next: string) => {
      text = next;
    },
    handleInput: (data: string) => {
      inputs.push(data);
    },
    render: () => ["base body", "────────"],
    invalidate: () => {},
  };
  return { base, inputs };
}

describe("normal mode", () => {
  it("keeps the stock body beside a box anchored to the bottom rule", () => {
    const { editor } = createEditor();
    editor.setText("one\ntwo");
    const lines = editor.render(80);

    // The box is 3 rows; the stock body is top rule + 2 draft lines + bottom,
    // and the editor wraps that body in corners and side gutters of its own.
    // The box ends on the bottom rule, so a growing draft (which pi pushes
    // upward from the bottom of the screen) leaves the label where it was.
    expect(lines).toHaveLength(4);
    // Rows above the box keep the input's columns with a blank stand-in.
    expect(lines[0]).toBe(`${" ".repeat(11)}╭${"─".repeat(67)}╮`);
    // Content rows can carry the stock cursor's escape bytes, so match loosely.
    expect(lines[1]?.startsWith("╭────────╮ │")).toBe(true);
    expect(lines[1]).toContain("one");
    expect(lines[2]?.startsWith("│ NORMAL │ │")).toBe(true);
    expect(lines[2]).toContain("two");
    expect(lines[3]).toBe(`╰────────╯ ╰${"─".repeat(67)}╯`);
  });

  it("swallows printables, pastes, and chunks mixing them with controls", () => {
    const { editor } = createEditor();

    send(editor, "x", "hello", "a\x01", "i\r", "hi\x7f");

    expect(editor.getText()).toBe("");
    expect(labelRow(editor)).toContain("│ NORMAL │");
  });

  it("opens insert for a paste, with its text in the draft and nothing sent", () => {
    const { editor } = insertingEditor();
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;
    send(editor, ..."draft ", ESC);

    // Every letter of it is a key of normal mode, and its end a line break.
    send(editor, paste("i go\nto /x\n"));

    expect(editor.render(80).join("\n")).toContain("│ INSERT │");
    expect(editor.getText()).toBe("draft i go\nto /x\n");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("opens the command line for a pasted line that begins with `/`, and runs nothing before enter", () => {
    registerMode(createCmdMode());
    const execute = vi.fn();
    registerCommand({ name: "greet", execute });
    const { editor } = insertingEditor();
    send(editor, ..."kept", ESC);

    send(editor, paste("/greet all of you\n"));

    expect(labelRow(editor)).toContain("│  CMD   │");
    expect(editor.render(80).join("\n")).toContain("greet all of you");
    expect(execute).not.toHaveBeenCalled();
    send(editor, ENTER);
    expect(execute.mock.calls.map(([args]) => args)).toEqual(["all of you"]);
    expect(editor.getText()).toBe("kept");
  });

  it("takes pasted lines that begin with `/` into the draft when they are several", () => {
    registerMode(createCmdMode());
    const { editor } = insertingEditor();
    send(editor, ESC);

    send(editor, paste("/usr/bin\n/usr/lib"));

    expect(editor.render(80).join("\n")).toContain("│ INSERT │");
    expect(editor.getText()).toBe("/usr/bin\n/usr/lib");
  });

  it("opens nothing for an empty paste, and stays where no mode takes it", () => {
    const { editor } = createEditor();

    send(editor, paste(""), paste("text"));

    expect(editor.getText()).toBe("");
    expect(labelRow(editor)).toContain("│ NORMAL │");

    const inserting = insertingEditor().editor;
    send(inserting, ESC, paste(""));
    expect(labelRow(inserting)).toContain("│ NORMAL │");
  });

  it("takes a `/` line with lines around it into the draft", () => {
    registerMode(createCmdMode());
    const { editor } = insertingEditor();
    send(editor, ESC);

    send(editor, paste("\n/quit\n\n"));

    expect(editor.render(80).join("\n")).toContain("│ INSERT │");
    expect(editor.getText()).toBe("\n/quit\n\n");
  });

  it("takes a paste in insert mode, in one chunk or in several", () => {
    const { editor } = insertingEditor();

    send(editor, paste("one "), `${ESC}[200~tw`, `o${ESC}[201~`);

    expect(editor.getText()).toBe("one two");
    expect(labelRow(editor)).toContain("│ INSERT │");
  });

  it("opens the command line with `/`, and nothing with `:`", () => {
    registerMode(createCmdMode());
    const { editor } = createEditor();

    send(editor, ":");
    expect(labelRow(editor)).toContain("│ NORMAL │");
    send(editor, "/");
    expect(labelRow(editor)).toContain("│  CMD   │");
  });

  it("leaves the draft alone on backspace and the other editing keys", () => {
    const { editor } = insertingEditor();
    send(editor, "h", "i", ESC);

    // Backspace, delete, ctrl+w, ctrl+u, ctrl+k, ctrl+y, undo, shift+enter.
    send(
      editor,
      "\x7f",
      "\x1b[3~",
      "\x17",
      "\x15",
      "\x0b",
      "\x19",
      "\x1f",
      "\x1b\r",
      "\n",
    );

    expect(editor.getText()).toBe("hi");
  });

  it("passes app chords through to the action loop", () => {
    const { editor } = createEditor();
    const cycleModel = vi.fn();
    (editor as CustomEditor).onAction("app.model.cycleForward", cycleModel);

    send(editor, CTRL_P);

    expect(cycleModel).toHaveBeenCalledOnce();
  });

  it("submits the stock text on Enter", () => {
    const { editor } = insertingEditor();
    send(editor, "h", "i", ESC);
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;

    send(editor, ENTER);

    expect(onSubmit).toHaveBeenCalledWith("hi");
  });
});

describe("mode entry", () => {
  it("enters insert by its entry key, which never reaches the text, then types", () => {
    const { editor } = insertingEditor();

    expect(labelRow(editor)).toContain("│ INSERT │");
    expect(editor.getText()).toBe("");

    send(editor, "a", "b");

    expect(editor.getText()).toBe("ab");
  });

  it("honours modes registered after the editor was built", () => {
    const { editor } = createEditor();
    registerMode({ name: "late", entryKey: "m", handleInput: () => {} });

    send(editor, "m");

    expect(labelRow(editor)).toContain("│  LATE  │");
  });

  it("runs onEnter once and routes later keys to the mode's handler", () => {
    const onEnter = vi.fn();
    const seen: string[] = [];
    registerMode({
      name: "fake",
      entryKey: "f",
      onEnter,
      handleInput: (data) => {
        seen.push(data);
      },
    });
    const { editor } = createEditor();

    send(editor, "f", "a", "b");

    expect(onEnter).toHaveBeenCalledOnce();
    expect(seen).toEqual(["a", "b"]);
    expect(editor.getText()).toBe("");
  });

  it("hands modes a context that passes text through and switches modes", () => {
    let captured: ModeContext | undefined;
    registerMode({
      name: "fake",
      entryKey: "f",
      handleInput: (_data, mode) => {
        captured = mode;
      },
    });
    registerMode({ name: "other", entryKey: "o", handleInput: () => {} });
    const { editor, requestRender } = createEditor();

    send(editor, "f", "a");
    const mode = captured as ModeContext;
    mode.passthrough("q");

    expect(editor.getText()).toBe("q");

    mode.requestRender();
    expect(requestRender).toHaveBeenCalled();

    expect(() => mode.switchTo("missing")).toThrow(/unknown mode "missing"/);

    mode.switchTo("other");
    expect(labelRow(editor)).toContain("│ OTHER  │");
  });

  it("falls back to normal when the active mode leaves the registry", () => {
    registerMode({ name: "fake", entryKey: "f", handleInput: () => {} });
    const { editor } = createEditor();
    send(editor, "f");

    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    send(editor, "x");

    expect(labelRow(editor)).toContain("│ NORMAL │");
    expect(editor.getText()).toBe("");
  });
});

describe("the Esc contract", () => {
  it("lets a mode clear focus before leaving, without invoking stock Escape or abort", () => {
    const git = worktreePanelMode();
    const exit = vi.spyOn(git, "onExit");
    registerMode(git);
    const { editor } = createEditor();
    const abort = vi.fn();
    const stockEscape = vi.fn();
    (editor as CustomEditor).onAction("app.interrupt", abort);
    (editor as CustomEditor).onEscape = stockEscape;
    send(editor, "g");
    send(editor, "w");
    send(editor, ESC);
    expect(editor.render(80).join("\n")).toMatch(/│ +GIT +│/);
    expect(exit).not.toHaveBeenCalled();
    send(editor, ESC);
    expect(labelRow(editor)).toContain("│ NORMAL │");
    expect(exit).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalled();
    expect(stockEscape).not.toHaveBeenCalled();
  });

  it("calls the exit hook when a mode switches directly to another mode", () => {
    const onExit = vi.fn();
    registerMode({
      name: "first",
      entryKey: "f",
      onExit,
      handleInput: (_data, mode) => mode.switchTo("second"),
    });
    registerMode({ name: "second", handleInput: vi.fn() });
    const { editor } = createEditor();
    send(editor, "f");
    send(editor, "x");
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(labelRow(editor)).toContain("│ SECOND │");
  });

  it("never reaches abort or onEscape without an autocomplete popup", () => {
    const { editor } = insertingEditor();
    send(editor, "a");
    const stock = vi.spyOn(Editor.prototype, "handleInput");
    const onEscape = vi.fn();
    const abort = vi.fn();
    (editor as CustomEditor).onEscape = onEscape;
    (editor as CustomEditor).onAction("app.interrupt", abort);

    send(editor, ESC);

    // One keystroke pops insert to normal, and nothing else sees it.
    expect(onEscape).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(stock).not.toHaveBeenCalledWith(ESC);
    expect(labelRow(editor)).toContain("│ NORMAL │");
    send(editor, "z");
    expect(editor.getText()).toBe("a");
  });

  it("dismisses the autocomplete popup and pops, in the same keystroke", () => {
    const { editor } = insertingEditor();
    vi.spyOn(editor as Editor, "isShowingAutocomplete").mockReturnValue(true);
    const stock = vi.spyOn(Editor.prototype, "handleInput");
    const onEscape = vi.fn();
    (editor as CustomEditor).onEscape = onEscape;

    send(editor, ESC);

    expect(stock).toHaveBeenCalledWith(ESC);
    expect(onEscape).not.toHaveBeenCalled();
    expect(labelRow(editor)).toContain("│ NORMAL │");
  });

  it("pops from a custom mode without the mode ever seeing Esc", () => {
    const handleInput = vi.fn();
    registerMode({ name: "fake", entryKey: "f", handleInput });
    const { editor } = createEditor();
    send(editor, "f");

    send(editor, ESC);

    expect(handleInput).not.toHaveBeenCalled();
    expect(labelRow(editor)).toContain("│ NORMAL │");
  });
});

describe("the mode box", () => {
  it.each([25, 80])(
    "keeps a mode's panel above the draft and input chrome at width %i",
    (width) => {
      registerMode(worktreePanelMode());
      const { editor } = createEditor();
      editor.setText("draft stays here");
      send(editor, "g");
      const lines = editor.render(width);
      expect(lines[0]).toMatch(/^┌ Worktree/);
      const panelEnd = lines.findIndex((line) => line.startsWith("└"));
      const inputStart = lines.findIndex((line) => line.startsWith("╭"));
      expect(inputStart).toBeGreaterThan(panelEnd);
      expect(lines.slice(inputStart).join("\n")).toContain("draft stays here");
      expect(lines.slice(0, inputStart).join("\n")).not.toContain("GIT");
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      send(editor, "w");
      send(editor, ESC);
      send(editor, ESC);
      expect(editor.getText()).toBe("draft stays here");
      expect(editor.render(width).join("\n")).not.toContain("Worktrees");
    },
  );

  it("draws a mode's surface as content inside editor-style chrome", () => {
    const render = vi.fn((): string[] => ["surface"]);
    registerMode({
      name: "fake",
      entryKey: "f",
      handleInput: () => {},
      render,
    });
    const { editor, appTheme } = createEditor();

    send(editor, "f");

    // The box is a fixed 10 columns, so the input region is 80 - 10 - 1 = 69
    // outer, minus 2 borders and 2 padding columns: 65 for content.
    expect(editor.render(80)).toEqual([
      `╭────────╮ ╭${"─".repeat(67)}╮`,
      `│  FAKE  │ │ ${"surface".padEnd(65, " ")} │`,
      `╰────────╯ ╰${"─".repeat(67)}╯`,
    ]);
    expect(render).toHaveBeenCalledWith(65, appTheme);
  });

  it("truncates surface content that overruns the input region", () => {
    registerMode({
      name: "fake",
      entryKey: "f",
      handleInput: () => {},
      render: () => ["x".repeat(200)],
    });
    const { editor } = createEditor();

    send(editor, "f");

    const row = editor.render(80)[1] ?? "";
    // `truncateToWidth` closes a clipped line with a reset, so compare widths.
    expect(row).toContain("FAKE");
    expect(row).toContain("xxxx");
    expect(visibleWidth(row)).toBe(80);
  });

  it("keeps its chrome and box around a surface that renders nothing", () => {
    registerMode({
      name: "fake",
      entryKey: "f",
      handleInput: () => {},
      render: () => [],
    });
    const { editor } = createEditor();

    send(editor, "f");

    // Two chrome rules against a 3-row box: the box still ends on the bottom
    // rule, so its first row stands alone above the chrome.
    const lines = editor.render(80);
    expect(lines).toHaveLength(3);
    expect(visibleWidth(lines[0] ?? "")).toBe(10);
    expect(lines[1]).toContain("FAKE");
    expect(lines[1]?.endsWith("╮")).toBe(true);
    expect(lines[2]?.endsWith("╯")).toBe(true);
  });

  it("keeps popup rows outside the box where the mode does not float them", () => {
    const { base } = recordingBase();
    const render = vi.fn(() => [
      "─".repeat(67),
      "body".padEnd(67, " "),
      "─".repeat(67),
      "popup row",
    ]);
    base.render = render;
    const { editor } = createEditor(() => base);

    const lines = editor.render(80);

    // The box anchors to the input's bottom rule, not to the last row, so an
    // opening popup never drags it down.
    expect(lines[1]).toContain("NORMAL");
    expect(lines[1]).toContain("body");
    expect(lines[2]?.startsWith("╰────────╯ ╰")).toBe(true);
    // 11 columns of blank box stand-in, then the region's own one-column pad.
    expect(lines[3]?.trimStart()).toBe("popup row");
    expect(lines[3]?.indexOf("popup row")).toBe(12);
    expect(render).toHaveBeenCalledWith(67);
  });

  it("classifies rules that carry the theme's real escape sequences", () => {
    // The stock editor colors its rules, so classification only works because
    // the row is stripped of escape sequences before it is matched.
    const { base } = recordingBase();
    const top = ansiDim("─".repeat(67));
    const bottom = ansiDim("─".repeat(67));
    const body = `body${" ".repeat(62)}\x1b[7m \x1b[0m`;
    base.render = () => [top, body, bottom];
    const { editor } = createEditor(() => base, vi.fn(ansiDim));

    const lines = editor.render(80);

    // Inactive input uses the editor theme, leaving body styling untouched.
    expect(lines[0]?.endsWith(`${ansiDim("╭")}${top}${ansiDim("╮")}`)).toBe(
      true,
    );
    expect(lines[1]?.endsWith(`${ansiDim("│")}${body}${ansiDim("│")}`)).toBe(
      true,
    );
    expect(lines[2]?.endsWith(`${ansiDim("╰")}${bottom}${ansiDim("╯")}`)).toBe(
      true,
    );
    for (const line of lines) expect(visibleWidth(line)).toBe(80);
  });

  it("classifies themed `N more` scroll rules on both edges", () => {
    const { base } = recordingBase();
    const top = ansiDim(`─── ↑ 3 more ${"─".repeat(54)}`);
    const bottom = ansiDim(`─── ↓ 12 more ${"─".repeat(53)}`);
    base.render = () => [top, "body".padEnd(67, " "), bottom];
    const { editor } = createEditor(() => base, vi.fn(ansiDim));

    const lines = editor.render(80);

    expect(lines[0]?.endsWith(`${ansiDim("╭")}${top}${ansiDim("╮")}`)).toBe(
      true,
    );
    expect(lines[2]?.endsWith(`${ansiDim("╰")}${bottom}${ansiDim("╯")}`)).toBe(
      true,
    );
    for (const line of lines) expect(visibleWidth(line)).toBe(80);
  });

  it("passes a body through untouched when it holds no second rule", () => {
    const { base } = recordingBase();
    base.render = () => ["─".repeat(67), "content"];
    const { editor } = createEditor(() => base);

    const lines = editor.render(80);

    // With no bottom rule to anchor to, the body's last row stands in, and
    // the input region gets no chrome of its own.
    expect(lines).toHaveLength(3);
    expect(lines[2]?.endsWith(" content")).toBe(true);
    // Past the 10-column box and its gap, no corner glyph is drawn.
    for (const line of lines) expect(line.slice(11)).not.toMatch(/[╭╮╰╯]/);
  });
});

describe("the mode box's chrome", () => {
  // A colored mode's box is a solid chip block with no glyphs, so the bordered
  // chrome path is exercised through a colorless mode.
  it("puts the box's borders and pipes through that color, not raw", () => {
    registerMode({ name: "fake", entryKey: "f", handleInput: () => {} });
    const mark = vi.fn((str: string) => `<${str}>`);
    const { editor } = createEditor(undefined, mark);

    send(editor, "f");
    const lines = editor.render(80);

    // A non-identity color proves the glyphs cannot reach the output unthemed.
    // Only the box is asserted here: a marking color turns the stock editor's
    // rules into `<─><─>…`, which `isRuleRow` cannot classify, so the input
    // region takes its defensive pass-through — a test-double artifact.
    expect(lines[0]?.startsWith("<╭────────╮> ")).toBe(true);
    expect(lines[1]?.startsWith("<│>  FAKE  <│> ")).toBe(true);
    expect(lines[2]?.startsWith("<╰────────╯> ")).toBe(true);
  });

  it("colors a surface's own chrome rules the same way", () => {
    registerMode({
      name: "fake",
      entryKey: "f",
      handleInput: () => {},
      render: () => ["surface"],
    });
    const mark = vi.fn((str: string) => `<${str}>`);
    const { editor } = createEditor(undefined, mark);

    send(editor, "f");

    const [top, middle, bottom] = editor.render(80);
    expect(top).toMatch(/ <╭─+╮>$/);
    expect(middle).toMatch(/ <│> surface +<│>$/);
    expect(bottom).toMatch(/ <╰─+╯>$/);
  });
});

describe("a colored surface mode's chrome", () => {
  it("tints the surface box in the mode's color only while focused", () => {
    registerMode({
      name: "tinted",
      entryKey: "t",
      color: "error",
      handleInput: () => {},
      render: () => ["surface"],
    });
    const { editor, fg, borderColor } = createEditor();
    send(editor, "t");

    editor.render(80);

    // Unfocused, it keeps pi's border.
    expect(borderColor).toHaveBeenCalledWith(`╭${"─".repeat(67)}╮`);
    expect(fg).not.toHaveBeenCalledWith("error", "│");

    (editor as CustomEditor).focused = true;
    borderColor.mockClear();
    editor.render(80);

    expect(fg).toHaveBeenCalledWith("error", `╭${"─".repeat(67)}╮`);
    expect(fg).toHaveBeenCalledWith("error", "│");
    expect(fg).toHaveBeenCalledWith("error", `╰${"─".repeat(67)}╯`);
    expect(borderColor).not.toHaveBeenCalledWith("│");
  });
});

describe("the mode box's colors", () => {
  it("renders the built-in normal box tinted success, border and label", () => {
    const { editor, fg, inverse } = createEditor();

    editor.render(80);

    // Whole raw rows are the coloring unit: border glyphs and label together.
    expect(fg).toHaveBeenCalledWith("success", "╭────────╮");
    expect(fg).toHaveBeenCalledWith("success", "│ NORMAL │");
    expect(fg).toHaveBeenCalledWith("success", "╰────────╯");
    expect(fg).not.toHaveBeenCalledWith("success", "─".repeat(67));
    expect(fg).not.toHaveBeenCalledWith("success", "│");
    expect(inverse).not.toHaveBeenCalled();
  });

  it("renders insert tinted its own color, border and label", () => {
    expect(createInsertMode().color).toEqual({
      hue: ONE_DARK.blue,
      fallback: "mdLink",
    });

    const { editor, fg, inverse } = insertingEditor();
    (editor as CustomEditor).focused = true;
    editor.render(80);

    expect(fg).toHaveBeenCalledWith("blue", "│ INSERT │");
    expect(fg).toHaveBeenCalledWith("blue", "─".repeat(67));
    expect(fg).toHaveBeenCalledWith("blue", "│");
    expect(inverse).not.toHaveBeenCalled();
    fg.mockClear();
    (editor as CustomEditor).focused = false;
    editor.render(80);
    expect(fg).not.toHaveBeenCalledWith("blue", "─".repeat(67));
    expect(fg).not.toHaveBeenCalledWith("blue", "│");
  });

  it("falls back to plain dim text for a mode that declares no color", () => {
    registerMode({ name: "fake", entryKey: "f", handleInput: () => {} });
    const { editor, fg, inverse } = createEditor();

    send(editor, "f");
    editor.render(80);

    expect(fg).toHaveBeenCalledWith("dim", "  FAKE  ");
    expect(inverse).not.toHaveBeenCalled();
  });
});

describe("fixed box geometry", () => {
  it("clips a long mode name into the same 10 columns", () => {
    registerMode({ name: "workflows", entryKey: "w", handleInput: () => {} });
    const { editor } = createEditor();

    send(editor, "w");
    const lines = editor.render(80);
    const row = lines[1] ?? "";

    // The clip leaves no escape sequence behind, so the cell is exactly its
    // eight raw columns.
    expect(row.startsWith("│WORKFLOW│")).toBe(true);
    expect(visibleWidth(row)).toBe(80);
    expect(lines[0]?.startsWith("╭────────╮ ╭")).toBe(true);
  });

  it("chips the whole cell of a clipped colored name, reset-free", () => {
    registerMode({
      name: "subagents",
      entryKey: "s",
      color: "accent",
      handleInput: () => {},
    });
    const { editor, fg, inverse } = createEditor();

    send(editor, "s");
    editor.render(80);

    // A `\x1b[0m` anywhere in the row would end the tinted span mid-row.
    expect(fg).toHaveBeenCalledWith("accent", "│SUBAGENT│");
    expect(inverse).not.toHaveBeenCalled();
  });

  it("draws a mode's own hue under a dark theme, else its fallback", () => {
    registerMode({
      name: "own",
      entryKey: "o",
      color: { hue: ONE_DARK.pink, fallback: "error" },
      handleInput: () => {},
    });
    const { editor, fg, appTheme } = createEditor();

    send(editor, "o");
    editor.render(80);
    expect(fg).toHaveBeenCalledWith("pink", "│  OWN   │");

    fg.mockClear();
    (appTheme as { appearance: string }).appearance = "light";
    editor.render(80);
    expect(fg).toHaveBeenCalledWith("error", "│  OWN   │");
    expect(fg).not.toHaveBeenCalledWith("pink", expect.anything());
  });

  it("never moves the input region's width or left edge across switches", () => {
    registerMode(createInsertMode());
    registerMode(createCmdMode());
    const { editor } = createEditor();

    const inNormal = editor.render(80)[0];
    send(editor, "i");
    const inInsert = editor.render(80)[0];
    send(editor, ESC, "/");
    const inCmd = editor.render(80)[0];

    expect(inInsert).toBe(inNormal);
    expect(inCmd).toBe(inNormal);
  });
});

describe("narrow widths", () => {
  it("keeps the fixed box down to 33 columns and drops it below", () => {
    const { editor } = createEditor();

    const atMinimum = editor.render(33);
    expect(atMinimum[1]?.startsWith("│ NORMAL │ │")).toBe(true);
    expect(visibleWidth(atMinimum[1] ?? "")).toBe(33);

    const below = editor.render(32);
    expect(below.some((line) => line.includes("NORMAL"))).toBe(false);
    // The input takes the whole width.
    expect(below[0]?.startsWith("╭")).toBe(true);
    expect(visibleWidth(below[0] ?? "")).toBe(32);
  });

  it("gives a boxless surface the full width", () => {
    const render = vi.fn((): string[] => ["surface"]);
    registerMode({
      name: "fake",
      entryKey: "f",
      handleInput: () => {},
      render,
    });
    const { editor } = createEditor();

    send(editor, "f");

    const lines = editor.render(25);
    expect(lines).toHaveLength(3);
    expect(lines[0]?.startsWith("╭─")).toBe(true);
    expect(lines[1]).toContain("surface");
    expect(lines[1]).not.toContain("FAKE");
    for (const line of lines) expect(visibleWidth(line)).toBe(25);
    expect(render).toHaveBeenCalledWith(21, expect.anything());
  });
});

describe("the draft across a cmd round-trip", () => {
  it("leaves the text untouched and visible again after Esc", () => {
    registerMode(createInsertMode());
    registerMode(createCmdMode());
    const { editor } = createEditor();

    send(editor, "i", "h", "i", ESC);
    send(editor, "/", "a", "b", ESC);

    expect(editor.getText()).toBe("hi");
    expect(editor.render(80).some((line) => line.includes("hi"))).toBe(true);
  });
});

describe("wrapping a previously installed editor", () => {
  it("routes insert-mode input to the base instead of the stock chain", () => {
    const { base, inputs } = recordingBase();
    const { editor } = insertingEditor(() => base);

    send(editor, "a");

    expect(inputs).toEqual(["a"]);
    expect(editor.getText()).toBe("");
  });

  it("keeps normal mode text-proof while passing controls to the base", () => {
    const { base, inputs } = recordingBase();
    const { editor } = createEditor(() => base);

    send(editor, "x", "\x7f", ENTER);

    expect(inputs).toEqual([ENTER]);
    // No insert mode is registered here: a paste then goes nowhere.
    send(editor, PASTE);
    expect(inputs).toEqual([ENTER]);
  });

  it("proxies the text state and pi's optional buffer members to the base", () => {
    // Pi submits what `getExpandedText()` returns and drops file mentions in
    // through `insertTextAtCursor()`, both on this component; `Editor`
    // implements them, so unforwarded they would silently address the wrong
    // buffer and submit an empty message.
    const { base } = recordingBase();
    const history: string[] = [];
    const expanded = Object.assign(base, {
      getExpandedText: () => `${base.getText()} (expanded)`,
      insertTextAtCursor: (text: string) => base.setText(base.getText() + text),
      addToHistory: (text: string) => {
        history.push(text);
      },
    });
    const { editor } = createEditor(() => expanded);
    const outer = editor as unknown as {
      getExpandedText(): string;
      insertTextAtCursor(text: string): void;
      onExtensionShortcut(): boolean;
      addToHistory(text: string): void;
    };

    editor.setText("draft");
    expect(base.getText()).toBe("draft");
    expect(editor.getText()).toBe("draft");
    // Pi pastes for a key.
    outer.onExtensionShortcut = () => {
      outer.insertTextAtCursor("!");
      return true;
    };
    send(editor, "\x16");
    outer.addToHistory("sent");

    expect(outer.getExpandedText()).toBe("draft! (expanded)");
    expect(base.getText()).toBe("draft!");
    expect(history).toEqual(["sent"]);
  });

  it("lands padding and border-color updates on the base body", () => {
    // Pi sets the padding at setup and on resize, and reassigns borderColor for
    // its bash and thinking states, both on this component; the base draws the
    // body those shape, so unforwarded they would style an invisible editor.
    const { base } = recordingBase();
    const setPaddingX = vi.fn();
    base.setPaddingX = setPaddingX;
    const bashBorder = vi.fn((str: string) => `<${str}>`);
    const { editor } = createEditor(() => base);

    editor.setPaddingX?.(2);
    editor.borderColor = bashBorder;

    expect(setPaddingX).toHaveBeenCalledWith(2);
    expect(base.borderColor).toBe(bashBorder);
    expect(editor.borderColor).toBe(bashBorder);
    // The bordered (colorless-mode) box reads the property back, so its
    // chrome follows the state; normal's solid block carries no glyphs.
    registerMode({ name: "fake", entryKey: "f", handleInput: () => {} });
    send(editor, "f");
    expect(editor.render(80)[1]).toContain("<│>");
  });

  it("draws the box with the theme's border when the base declares none", () => {
    registerMode({ name: "fake", entryKey: "f", handleInput: () => {} });
    const { base } = recordingBase();
    const { editor } = createEditor(
      () => base,
      vi.fn((str) => `[${str}]`),
    );

    send(editor, "f");
    expect(editor.render(80)[1]).toBe("[│]  FAKE  [│] base body");
  });

  it("lands the change handler on the base and the submit gate before pi's", () => {
    const { base } = recordingBase();
    const { editor } = createEditor(() => base);
    const onSubmit = vi.fn();
    const onChange = vi.fn();

    editor.onSubmit = onSubmit;
    editor.onChange = onChange;

    expect(base.onChange).toBe(onChange);
    expect(editor.onChange).toBe(onChange);
    // The base holds the gate, which is also what pi reads back; the handler
    // pi assigned is what the gate forwards to.
    expect(base.onSubmit).toBe(editor.onSubmit);
    expect(base.onSubmit).not.toBe(onSubmit);
    base.onSubmit?.("hello");
    expect(onSubmit).toHaveBeenCalledWith("hello");
  });

  it("runs the app actions wired onto it before the base sees the key", () => {
    const { base, inputs } = recordingBase();
    const { editor } = insertingEditor(() => base);
    const cycleModel = vi.fn();
    (editor as CustomEditor).onAction("app.model.cycleForward", cycleModel);

    send(editor, CTRL_P);

    expect(cycleModel).toHaveBeenCalledOnce();
    expect(inputs).toEqual([]);
  });

  it("gives extension shortcuts the first refusal on every keystroke", () => {
    const { base, inputs } = recordingBase();
    const { editor } = insertingEditor(() => base);
    (editor as CustomEditor).onExtensionShortcut = (data) => data === CTRL_N;

    send(editor, CTRL_N, "a");

    expect(inputs).toEqual(["a"]);
  });

  it("exits on ctrl+d only while the base editor is empty", () => {
    const { base, inputs } = recordingBase();
    const { editor } = insertingEditor(() => base);
    const onCtrlD = vi.fn();
    (editor as CustomEditor).onCtrlD = onCtrlD;

    send(editor, CTRL_D);
    expect(onCtrlD).toHaveBeenCalledOnce();
    expect(inputs).toEqual([]);

    base.setText("hi");
    send(editor, CTRL_D);

    expect(onCtrlD).toHaveBeenCalledOnce();
    expect(inputs).toEqual([CTRL_D]);
  });

  it("installs the autocomplete surface on the base that holds the text", () => {
    const { base } = recordingBase();
    const setProvider = vi.fn();
    const setMaxVisible = vi.fn();
    base.setAutocompleteProvider = setProvider;
    base.setAutocompleteMaxVisible = setMaxVisible;
    const { editor } = createEditor(() => base);
    const provider = fakeProvider();

    editor.setAutocompleteProvider?.(provider);
    editor.setAutocompleteMaxVisible?.(5);

    // The base gets the gated provider, which completes through the raw one.
    expect(setProvider).toHaveBeenCalledOnce();
    const installed = setProvider.mock.calls[0]?.[0] as AutocompleteProvider;
    installed.applyCompletion(["a"], 0, 1, { value: "a", label: "a" }, "a");
    expect(provider.applyCompletion).toHaveBeenCalledOnce();
    expect(setMaxVisible).toHaveBeenCalledWith(5);
  });

  it("forwards Esc to dismiss the base's popup, then pops to normal", () => {
    const { base, inputs } = recordingBase();
    const showing = Object.assign(base, { isShowingAutocomplete: () => true });
    const { editor } = insertingEditor(() => showing);
    const onEscape = vi.fn();
    const abort = vi.fn();
    (editor as CustomEditor).onEscape = onEscape;
    (editor as CustomEditor).onAction("app.interrupt", abort);

    send(editor, ESC);

    expect(inputs).toEqual([ESC]);
    expect(onEscape).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(labelRow(editor)).toContain("│ NORMAL │");
  });

  it("keeps Esc from the base when no popup is showing", () => {
    const { base, inputs } = recordingBase();
    const { editor } = insertingEditor(() => base);

    send(editor, ESC);

    expect(inputs).toEqual([]);
    expect(labelRow(editor)).toContain("│ NORMAL │");
  });

  it("composes without writing into the array the base handed back", () => {
    registerMode(createInsertMode());
    const body = ["base body", "────────"];
    const { base } = recordingBase();
    // A base that keeps and reuses one array, as a caching editor would.
    base.render = () => body;
    const { editor } = createEditor(() => base);

    expect(editor.render(80)[1]).toBe("│ NORMAL │ base body");
    send(editor, "i");

    expect(editor.render(80)[1]).toBe("│ INSERT │ base body");
    expect(body).toEqual(["base body", "────────"]);
  });
});

describe("the submit gate", () => {
  it("refuses `/` and `!` lines typed in insert mode, restoring them with a hint", () => {
    const { editor, notify } = insertingEditor();
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;

    send(editor, "/", "r", "e", "l", "o", "a", "d", ENTER);

    expect(onSubmit).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("/reload");
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("press esc, then /reload"),
      "warning",
    );

    editor.setText("");
    send(editor, "!", "l", "s", ENTER);

    expect(onSubmit).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("!ls");
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining("then !ls"),
      "warning",
    );
  });

  it("refuses them on Enter from normal mode as well", () => {
    const { editor, notify } = insertingEditor();
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;
    send(editor, "/", "x", ESC);

    send(editor, ENTER);

    expect(onSubmit).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("/x");
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("shell mode: type /x"),
      "warning",
    );
  });

  it("lets every other line reach pi's handler untouched", () => {
    const { editor, notify } = insertingEditor();
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;

    send(editor, "h", "i", " ", "/", "x", ENTER);

    expect(onSubmit).toHaveBeenCalledWith("hi /x");
    expect(editor.getText()).toBe("");
    expect(notify).not.toHaveBeenCalled();
  });

  it("returns insert to normal on submit, but keeps it when a line is refused", () => {
    const { editor } = insertingEditor();
    editor.onSubmit = vi.fn();

    send(editor, "/", "x", ENTER);
    expect(labelRow(editor)).toContain("│ INSERT │");

    editor.setText("");
    send(editor, "h", "i", ENTER);
    expect(labelRow(editor)).toContain("│ NORMAL │");
  });

  it("gates pi's own direct call through the property it reads back", () => {
    const { editor, notify } = createEditor();
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;

    // Pi's Alt+Enter path: setText("") then editor.onSubmit(text).
    editor.setText("");
    editor.onSubmit?.(" /reload");

    expect(onSubmit).not.toHaveBeenCalled();
    expect(editor.getText()).toBe(" /reload");
    expect(notify).toHaveBeenCalledOnce();

    editor.onSubmit?.("plain");
    expect(onSubmit).toHaveBeenCalledWith("plain");
  });

  it("gates a wrapped base's own submit", () => {
    const { base } = recordingBase();
    const { editor, notify } = createEditor(() => base);
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;

    base.onSubmit?.("!ls");

    expect(onSubmit).not.toHaveBeenCalled();
    expect(base.getText()).toBe("!ls");
    expect(notify).toHaveBeenCalledOnce();
  });

  it("drops a refused line silently when pi has no handler yet", () => {
    const { editor, notify } = insertingEditor();

    send(editor, "h", "i", ENTER);

    expect(editor.getText()).toBe("");
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("a line a mode delivers", () => {
  it("bypasses the gate", () => {
    const context = captureContext();
    const { editor, notify } = createEditor();
    const onSubmit = vi.fn();
    editor.onSubmit = onSubmit;
    send(editor, "f");

    context().target.deliver("/reload");

    expect(onSubmit).toHaveBeenCalledWith("/reload");
    expect(notify).not.toHaveBeenCalled();
  });

  it("quits by the editor where it is Pi's /quit, which would wait for the turn's tool", () => {
    const context = captureContext();
    const { editor } = createEditor();
    const onSubmit = vi.fn();
    const exit = vi.fn();
    editor.onSubmit = onSubmit;
    (editor as unknown as { onCtrlD: () => void }).onCtrlD = exit;
    send(editor, "f");

    context().target.deliver("/quit");

    expect(exit).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps the draft while pi takes the line, which a reload carries over", async () => {
    const context = captureContext();
    const { editor } = createEditor();
    editor.onSubmit = vi.fn(async () => {
      editor.setText("");
      expect(editor.getExpandedText?.()).toBe("draft");
      await flush();
      editor.setText("");
    });
    editor.setText("draft");
    send(editor, "f");

    context().target.deliver("/reload");

    expect(editor.getText()).toBe("draft");
    await flush();
    await flush();
    expect(editor.getText()).toBe("draft");
  });

  it("leaves a newer draft alone", async () => {
    const context = captureContext();
    const { editor } = createEditor();
    editor.onSubmit = vi.fn(async () => {
      editor.setText("");
      await flush();
      editor.setText("newer");
    });
    editor.setText("draft");
    send(editor, "f");

    context().target.deliver("/reload");
    await flush();
    await flush();

    expect(editor.getText()).toBe("newer");
  });

  it("reports a rejected promise as an error and still restores", async () => {
    const context = captureContext();
    const { editor, notify } = createEditor();
    editor.onSubmit = vi.fn(async () => {
      editor.setText("");
      throw new Error("boom");
    });
    editor.setText("draft");
    send(editor, "f");

    context().target.deliver("/reload");
    await flush();

    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("boom"),
      "error",
    );
    expect(editor.getText()).toBe("draft");
  });

  it("reports a handler that throws synchronously", () => {
    const context = captureContext();
    const { editor, notify } = createEditor();
    editor.onSubmit = () => {
      throw new Error("boom");
    };
    send(editor, "f");

    expect(() => context().target.deliver("/reload")).not.toThrow();
    // Bare: pi's error display adds the `Error: ` itself.
    expect(notify).toHaveBeenCalledWith("boom", "error");
  });

  it("reports when pi has installed no handler", () => {
    const context = captureContext();
    const { editor, notify } = createEditor();
    send(editor, "f");

    context().target.deliver("/reload");

    expect(notify).toHaveBeenCalledWith(expect.any(String), "error");
  });
});

describe("the provider gate", () => {
  const signal = new AbortController().signal;

  /** The provider the editor installs on its base for a raw one. */
  function installed(raw: AutocompleteProvider) {
    const { base } = recordingBase();
    const setProvider = vi.fn();
    base.setAutocompleteProvider = setProvider;
    const { editor } = createEditor(() => base);
    editor.setAutocompleteProvider?.(raw);
    return {
      editor,
      gated: setProvider.mock.calls[0]?.[0] as AutocompleteProvider,
    };
  }

  it("yields nothing for `/` text unless forced", async () => {
    const raw = fakeProvider([{ value: "reload", label: "reload" }]);
    const { gated } = installed(raw);

    expect(await gated.getSuggestions(["/re"], 0, 3, { signal })).toBeNull();
    expect(raw.getSuggestions).not.toHaveBeenCalled();

    await gated.getSuggestions(["/usr/li"], 0, 7, { signal, force: true });
    expect(raw.getSuggestions).toHaveBeenCalledOnce();
  });

  it("looks only at the current line before the cursor", async () => {
    const raw = fakeProvider();
    const { gated } = installed(raw);

    await gated.getSuggestions(["/x", "src/"], 1, 4, { signal });
    await gated.getSuggestions(["a /x"], 0, 4, { signal });

    expect(raw.getSuggestions).toHaveBeenCalledTimes(2);
  });

  it("delegates `@` mentions and plain text", async () => {
    const raw = fakeProvider();
    const { gated } = installed(raw);

    await gated.getSuggestions(["@src"], 0, 4, { signal });
    await gated.getSuggestions(["hello"], 0, 5, { signal });

    expect(raw.getSuggestions).toHaveBeenCalledTimes(2);
    expect(raw.getSuggestions).toHaveBeenLastCalledWith(["hello"], 0, 5, {
      signal,
    });
  });

  it("passes completion, trigger characters, and the file check through", () => {
    const raw = fakeProvider();
    const { gated } = installed(raw);
    const item = { value: "a", label: "a" };

    gated.applyCompletion(["a"], 0, 1, item, "a");
    gated.shouldTriggerFileCompletion?.(["a"], 0, 1);

    expect(raw.applyCompletion).toHaveBeenCalledWith(["a"], 0, 1, item, "a");
    expect(raw.shouldTriggerFileCompletion).toHaveBeenCalledWith(["a"], 0, 1);
    expect(gated.triggerCharacters).toEqual(["#"]);

    // A raw provider without a file check gets none declared.
    const bare = fakeProvider();
    bare.shouldTriggerFileCompletion = undefined;
    expect(installed(bare).gated.shouldTriggerFileCompletion).toBeUndefined();
  });

  it("keeps `/` from popping the stock menu without a base too", async () => {
    const raw = fakeProvider([{ value: "reload", label: "reload" }]);
    const { editor } = insertingEditor();
    editor.setAutocompleteProvider?.(raw);

    send(editor, "/");
    await flush();

    expect(raw.getSuggestions).not.toHaveBeenCalled();
    expect((editor as Editor).isShowingAutocomplete()).toBe(false);
  });

  it("exposes the raw provider to modes, undefined until installed", () => {
    const context = captureContext();
    const { editor } = createEditor();
    send(editor, "f");
    expect(context().autocomplete).toBeUndefined();

    const raw = fakeProvider();
    editor.setAutocompleteProvider?.(raw);

    expect(context().autocomplete).toBe(raw);
  });
});

describe("the menu overlay", () => {
  it("floats non-capturing over the input while a menu mode is active", () => {
    registerMenuMode([{ label: "abort" }]);
    const { editor, showOverlay, overlay } = createEditor();

    send(editor, "m");

    expect(showOverlay).toHaveBeenCalledOnce();
    const { options } = shownMenu(showOverlay);
    expect(options.nonCapturing).toBe(true);
    expect(options.anchor).toBe("bottom-left");
    expect(overlay.hide).not.toHaveBeenCalled();

    send(editor, ESC);

    expect(overlay.hide).toHaveBeenCalledOnce();
    expect(showOverlay).toHaveBeenCalledOnce();
  });

  it("shows nothing for a mode without a menu", () => {
    registerMode({ name: "fake", entryKey: "f", handleInput: () => {} });
    const { editor, showOverlay } = createEditor();

    send(editor, "f", ESC);

    expect(showOverlay).not.toHaveBeenCalled();
  });

  it("hides it when the active mode leaves the registry", () => {
    registerMenuMode([{ label: "abort" }]);
    const { editor, overlay } = createEditor();
    send(editor, "m");

    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    send(editor, "x");

    expect(overlay.hide).toHaveBeenCalledOnce();
    expect(labelRow(editor)).toContain("│ NORMAL │");
  });

  it("keeps the one overlay across a switch between two menu modes", () => {
    registerMenuMode([{ label: "abort" }]);
    let captured: ModeContext | undefined;
    registerMode({
      name: "other",
      entryKey: "o",
      onEnter: (mode) => {
        captured = mode;
      },
      handleInput: () => {},
      menu: () => ({ items: [{ label: "x" }], selected: -1 }),
    });
    const { editor, showOverlay, overlay } = createEditor();

    send(editor, "o");
    captured?.switchTo("menu");

    expect(showOverlay).toHaveBeenCalledOnce();
    expect(overlay.hide).not.toHaveBeenCalled();
  });

  it("never touches the overlay stack from render()", () => {
    registerMenuMode([{ label: "abort" }]);
    const { editor, showOverlay } = createEditor();

    editor.render(80);
    send(editor, "m");
    editor.render(80);
    editor.render(80);

    expect(showOverlay).toHaveBeenCalledOnce();
  });
});

describe("the floating insert popup", () => {
  const RULE = "─".repeat(67);
  const BODY = "body".padEnd(67, " ");

  /** An insert-mode editor over a base drawing `popup` under its input. */
  function popupEditor(popup: string[], transcriptRows = 20) {
    // Several editors per test: each starts from an empty registry.
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    const { base } = recordingBase();
    base.render = () => [RULE, BODY, RULE, ...popup];
    const created = insertingEditor(() => base);
    mount(created, transcriptRows);
    const frame = created.editor.render(80);
    const { component } = shownMenu(created.showOverlay);
    return { ...created, frame, lines: component.render(69) };
  }

  const files = (names: string[], selected: number) =>
    names.map((name, index) =>
      ` ${index === selected ? "→ " : "  "}${name}`.padEnd(67, " "),
    );

  it("mounts the menu overlay for the whole of insert mode", () => {
    const { editor, showOverlay, overlay } = insertingEditor();

    expect(showOverlay).toHaveBeenCalledOnce();
    expect(shownMenu(showOverlay).options.anchor).toBe("bottom-left");
    // Nothing to show yet: a mounted, empty overlay draws nothing.
    editor.render(80);
    expect(shownMenu(showOverlay).component.render(69)).toEqual([]);

    send(editor, ESC);

    expect(overlay.hide).toHaveBeenCalledOnce();
  });

  it("renders a mode's label in place of its name, centered", () => {
    registerMode({
      ...createInsertMode(),
      name: "discuss",
      label: "disc",
      entryKey: "d",
    });
    const { editor } = insertingEditor();
    send(editor, ESC, "d");
    expect(labelRow(editor)).toContain("│  DISC  │");
  });

  it("lifts the popup rows out of the frame into the insert-colored box", () => {
    const { frame, lines, fg } = popupEditor(files(["a.ts", "b.ts"], 0));

    expect(frame).toEqual([
      `╭────────╮ ╭${RULE}╮`,
      `│ INSERT │ │${BODY}│`,
      `╰────────╯ ╰${RULE}╯`,
    ]);
    expect(lines).toEqual([
      `╭${RULE}╮`,
      `│${" → a.ts".padEnd(67, " ")}│`,
      `│${"   b.ts".padEnd(67, " ")}│`,
      `╰${RULE}╯`,
    ]);
    expect(fg).toHaveBeenCalledWith("blue", `╭${RULE}╮`);
    expect(fg).toHaveBeenCalledWith("blue", "│");
  });

  it("leaves the editor's height alone, so the menu sits where it did", () => {
    const closed = popupEditor([]);
    const open = popupEditor(files(["a.ts", "b.ts"], 0));

    expect(open.frame).toHaveLength(closed.frame.length);
    expect(shownMenu(open.showOverlay).options.margin).toEqual(
      shownMenu(closed.showOverlay).options.margin,
    );
  });

  it("turns pi's scroll line into the rules' hidden counts", () => {
    const five = ["a", "b", "c", "d", "e"];

    const top = popupEditor([...files(five, 2), "   (3/20)"]).lines;
    expect(top).toHaveLength(7);
    expect(hiddenCount(top[0], "↑")).toBe(0);
    expect(hiddenCount(top[6], "↓")).toBe(15);

    const middle = popupEditor([...files(five, 2), "   (10/20)"]).lines;
    expect(hiddenCount(middle[0], "↑")).toBe(7);
    expect(hiddenCount(middle[6], "↓")).toBe(8);
  });

  it("keeps a last row that is no scroll line", () => {
    const { lines } = popupEditor([...files(["a", "b"], 0), "   (no/pe)"]);

    expect(lines).toHaveLength(5);
    expect(lines[3]).toContain("(no/pe)");
    expect(lines.some((line) => line.includes("more"))).toBe(false);
  });

  it("windows around pi's selected row when the room is short", () => {
    // Four transcript rows leave room for two rows plus the box's rules.
    const { lines } = popupEditor(
      [...files(["a", "b", "c", "d", "e"], 3), "   (9/20)"],
      4,
    );

    expect(lines).toHaveLength(4);
    expect(hiddenCount(lines[0], "↑")).toBe(8);
    expect(lines[1]).toMatch(/│ {3}c /);
    expect(lines[2]).toMatch(/│ → d /);
    expect(hiddenCount(lines[3], "↓")).toBe(10);
  });

  it("fits rows of another width to the box", () => {
    const { lines } = popupEditor([" → short", `   ${"x".repeat(90)}`]);

    for (const line of lines) expect(visibleWidth(line)).toBe(69);
  });

  it("keeps the popup in the frame of a base without rule rows", () => {
    const { base } = recordingBase();
    base.render = () => ["base body", "popup row"];
    const created = insertingEditor(() => base);

    const frame = created.editor.render(80);

    expect(frame.some((line) => line.includes("popup row"))).toBe(true);
    expect(shownMenu(created.showOverlay).component.render(69)).toEqual([]);
  });
});

describe("the menu's position", () => {
  const surface = () => ["surface"];

  it("aligns with the input region's width and left edge", () => {
    registerMenuMode([{ label: "abort" }], -1, surface);
    const created = createEditor();
    const { editor, showOverlay } = created;
    send(editor, "m");
    const { options } = shownMenu(showOverlay);

    editor.render(80);
    expect(options.width).toBe(69);
    expect(options.margin).toMatchObject({ left: 11 });

    // Below the minimum width the box is dropped and the input takes it all.
    editor.render(32);
    expect(options.width).toBe(32);
    expect(options.margin).toMatchObject({ left: 0 });
  });

  it("sits on the dock pinned to the bottom in fullscreen mode", () => {
    registerMenuMode([{ label: "abort" }], -1, surface);
    const created = createEditor(undefined, undefined, "fullscreen");
    const { transcript } = mount(created, 5);
    const { editor, showOverlay } = created;
    send(editor, "m");
    editor.render(80);
    const { options } = shownMenu(showOverlay);

    // 30 rows, minus the editor (3), widgets below (1), and the footer (2).
    expect(options.margin).toMatchObject({ bottom: 6 });
    expect(options.maxHeight).toBe(24);
    // The transcript never needs re-rendering there.
    expect(transcript.render).not.toHaveBeenCalled();
  });

  it("sits on the bottom rows once a regular-mode transcript fills the screen", () => {
    registerMenuMode([{ label: "abort" }], -1, surface);
    const created = createEditor();
    mount(created, 40);
    const { editor, showOverlay } = created;
    send(editor, "m");
    editor.render(80);
    const { options } = shownMenu(showOverlay);

    expect(options.margin).toMatchObject({ bottom: 6 });
    expect(options.maxHeight).toBe(24);
  });

  it("follows the editor up the screen while the transcript is short", () => {
    registerMenuMode([{ label: "abort" }], -1, surface);
    const created = createEditor();
    mount(created, 5);
    const { editor, showOverlay } = created;
    send(editor, "m");
    editor.render(80);
    const { options } = shownMenu(showOverlay);

    // The editor's first row is row 5, so the room above is 5 rows.
    expect(options.margin).toMatchObject({ bottom: 25 });
    expect(options.maxHeight).toBe(5);
  });

  it("counts siblings inside the editor's own container", () => {
    registerMenuMode([{ label: "abort" }], -1, surface);
    const created = createEditor();
    const { editor, showOverlay } = created;
    created.children.push(
      block(5),
      container(block(2), editor, block(4)),
      block(2),
    );
    send(editor, "m");
    editor.render(80);
    const { options } = shownMenu(showOverlay);

    // Above: 5 + 2 = 7. From the bottom: 3 + 4 + 2 = 9.
    expect(options.margin).toMatchObject({ bottom: 23 });
  });

  it("falls back to two footer rows when the editor is not among the children", () => {
    registerMenuMode([{ label: "abort" }], -1, surface);
    const created = createEditor();
    created.children.push(block(5), block(2));
    const { editor, showOverlay } = created;
    send(editor, "m");
    editor.render(80);
    const { options } = shownMenu(showOverlay);

    expect(options.margin).toMatchObject({ bottom: 5 });
    expect(options.maxHeight).toBe(25);
  });

  it("re-renders the tree once per editor frame, however often it is read", () => {
    registerMenuMode([{ label: "abort" }], -1, surface);
    const created = createEditor();
    const { transcript, footer } = mount(created, 5);
    const { editor, showOverlay } = created;
    send(editor, "m");
    const { options } = shownMenu(showOverlay);

    editor.render(80);
    void options.margin;
    void options.maxHeight;
    void options.margin;
    expect(transcript.render).toHaveBeenCalledOnce();
    expect(footer.render).toHaveBeenCalledOnce();

    editor.render(80);
    void options.margin;
    expect(transcript.render).toHaveBeenCalledTimes(2);
  });
});

describe("the menu's rows", () => {
  const items = [
    { label: "abort", description: "Abort the current agent operation" },
    { label: "quit", description: "Gracefully shut down pi" },
  ];

  /** The overlay's rendered lines at the input region's width. */
  function renderMenu(
    rows: { label: string; description?: string }[],
    selected: number,
    width = 69,
  ) {
    // Several renders per test: each starts from an empty registry.
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    registerMenuMode(rows, selected);
    const created = createEditor();
    const { editor, showOverlay } = created;
    send(editor, "m");
    editor.render(80);
    const { component } = shownMenu(showOverlay);
    return { ...created, lines: component.render(width) };
  }

  it("boxes the rows in the input's chrome, styled like pi's popup", () => {
    const { lines, selectList, borderColor } = renderMenu(items, 0);

    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`╭${"─".repeat(67)}╮`);
    expect(lines[1]).toBe(
      `│→ abort  Abort the current agent operation${" ".repeat(25)}│`,
    );
    expect(lines[2]).toBe(
      `│  quit   Gracefully shut down pi${" ".repeat(35)}│`,
    );
    expect(lines[3]).toBe(`╰${"─".repeat(67)}╯`);
    expect(selectList.selectedPrefix).toHaveBeenCalledWith("→ ");
    expect(selectList.selectedText).toHaveBeenCalledWith(
      "abort  Abort the current agent operation",
    );
    expect(selectList.description).toHaveBeenCalledWith(
      "  Gracefully shut down pi",
    );
    expect(borderColor).toHaveBeenCalledWith(`╭${"─".repeat(67)}╮`);
    expect(borderColor).toHaveBeenCalledWith("│");
    for (const line of lines) expect(visibleWidth(line)).toBe(69);
  });

  it("tints the border in the mode's own color, like its mode box", () => {
    registerMode({
      name: "tinted",
      entryKey: "t",
      color: "error",
      handleInput: () => {},
      menu: () => ({ items, selected: 0 }),
    });
    const { editor, showOverlay, fg, borderColor } = createEditor();
    send(editor, "t");
    editor.render(80);
    borderColor.mockClear();
    const { component } = shownMenu(showOverlay);

    const lines = component.render(69);

    expect(fg).toHaveBeenCalledWith("error", `╭${"─".repeat(67)}╮`);
    expect(fg).toHaveBeenCalledWith("error", "│");
    expect(fg).toHaveBeenCalledWith("error", `╰${"─".repeat(67)}╯`);
    expect(borderColor).not.toHaveBeenCalled();
    for (const line of lines) expect(visibleWidth(line)).toBe(69);
  });

  it("draws nothing without rows, and no arrow without a selection", () => {
    expect(renderMenu([], -1).lines).toEqual([]);

    const { lines } = renderMenu(items, -1);
    expect(lines[1]?.startsWith("│  abort")).toBe(true);
    expect(lines.some((line) => line.includes("→"))).toBe(false);
  });

  it("windows the rows around the selection, counting the hidden ones on the rules", () => {
    const many = "abcdefgh".split("").map((label) => ({ label }));

    const bottom = renderMenu(many, 6).lines;
    // Five visible by pi's default; centred on the selection, clamped to the end.
    expect(bottom).toHaveLength(7);
    expect(hiddenCount(bottom[0], "↑")).toBe(3);
    expect(bottom[1]).toMatch(/^│ {2}d /);
    expect(bottom[4]).toMatch(/^│→ g /);
    expect(hiddenCount(bottom[6], "↓")).toBe(0);

    const top = renderMenu(many, 0).lines;
    expect(hiddenCount(top[0], "↑")).toBe(0);
    expect(top[1]).toMatch(/^│→ a /);
    expect(hiddenCount(top[6], "↓")).toBe(3);
  });

  it("caps the window by pi's popup size", () => {
    const many = "abcdefgh".split("").map((label) => ({ label }));
    registerMenuMode(many, 0);
    const { editor, showOverlay } = createEditor();
    editor.setAutocompleteMaxVisible?.(3);
    send(editor, "m");
    editor.render(80);
    const { component } = shownMenu(showOverlay);

    const lines = component.render(69);

    expect(lines).toHaveLength(5);
    expect(hiddenCount(lines[4], "↓")).toBe(5);
  });

  it("caps the window by the room above the editor", () => {
    const many = "abcdefgh".split("").map((label) => ({ label }));
    registerMenuMode(many, 0, () => ["surface"]);
    const created = createEditor();
    const { editor, showOverlay } = created;
    // A four-row transcript leaves room for two rows plus the box's rules.
    created.children.push(block(4), container(editor), block(2));
    send(editor, "m");
    editor.render(80);
    const { component } = shownMenu(showOverlay);

    const lines = component.render(69);

    expect(lines).toHaveLength(4);
    expect(hiddenCount(lines[3], "↓")).toBe(6);

    // No room at all draws nothing rather than a box over the editor.
    created.children.splice(0, 1, block(1));
    editor.render(80);
    expect(component.render(69)).toEqual([]);
  });

  it("respects the width it is given, truncating, then dropping descriptions", () => {
    const { lines } = renderMenu(
      [{ label: "x".repeat(40), description: "y".repeat(80) }, { label: "z" }],
      0,
      40,
    );

    for (const line of lines) expect(visibleWidth(line)).toBe(40);
    // The label column keeps half the row for descriptions.
    expect(lines[1]?.startsWith(`│→ ${"x".repeat(18)}`)).toBe(true);
    expect(lines[1]).toContain("yyyy");
    expect(lines[2]?.startsWith("│  z")).toBe(true);

    // Too narrow for descriptions: they are dropped, never styled.
    const narrow = renderMenu(items, -1, 14);
    expect(narrow.lines[1]).toContain("abort");
    expect(narrow.lines[1]).not.toContain("Abort");
    expect(narrow.selectList.description).not.toHaveBeenCalled();
  });
});

describe("a mode's screen", () => {
  /** A screen mode entered with `s`, drawing `height` numbered rows by default. */
  function registerScreenMode(
    renderScreen = vi.fn((_width: number, height: number): string[] =>
      Array.from({ length: height }, (_, i) => `row ${i}`),
    ),
    extra: Partial<ModeDefinition> = {},
    name = "screen",
    entryKey = "s",
  ) {
    registerMode({
      name,
      entryKey,
      handleInput: () => {},
      renderScreen,
      ...extra,
    });
    return renderScreen;
  }

  /** A fullscreen editor mounted under a 5-row chat, in the screen mode. */
  function screenEditor() {
    const created = createEditor(undefined, undefined, "fullscreen");
    const mounted = mount(created, 5);
    send(created.editor, "s");
    return { ...created, ...mounted };
  }

  /**
   * One frame as pi-tui draws it: the component tree first, then the
   * overlays composited over it.
   */
  function drawFrame(created: ReturnType<typeof createEditor>, width = 80) {
    const editor = created.editor.render(width);
    const { component, options } = shownScreen(created.showOverlay);
    return { editor, screen: component.render(width), options };
  }

  it("is one non-capturing, full-width overlay pinned to row 0", () => {
    registerScreenMode();
    const { editor, showOverlay, handles } = createEditor();

    send(editor, "s");

    expect(showOverlay).toHaveBeenCalledOnce();
    const { options } = shownScreen(showOverlay);
    expect(options).toMatchObject({
      row: 0,
      col: 0,
      width: "100%",
      nonCapturing: true,
    });
    expect(handles[0]?.hide).not.toHaveBeenCalled();

    send(editor, ESC);

    expect(handles[0]?.hide).toHaveBeenCalledOnce();
    expect(showOverlay).toHaveBeenCalledOnce();
  });

  it("keeps the one overlay across a switch between two screen modes", () => {
    let captured: ModeContext | undefined;
    registerScreenMode();
    registerScreenMode(
      undefined,
      {
        onEnter: (mode) => {
          captured = mode;
        },
      },
      "other",
      "o",
    );
    const { editor, showOverlay, overlay } = createEditor();

    send(editor, "o");
    captured?.switchTo("screen");

    expect(showOverlay).toHaveBeenCalledOnce();
    expect(overlay.hide).not.toHaveBeenCalled();
  });

  it("hides it when the active mode leaves the registry", () => {
    registerScreenMode();
    const { editor, overlay } = createEditor();
    send(editor, "s");

    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    send(editor, "x");

    expect(overlay.hide).toHaveBeenCalledOnce();
  });

  it("never touches the overlay stack from render()", () => {
    registerScreenMode();
    const created = screenEditor();

    drawFrame(created);
    drawFrame(created);

    expect(created.showOverlay).toHaveBeenCalledOnce();
    expect(created.overlay.hide).not.toHaveBeenCalled();
  });

  it("leaves the editor drawing only its input region", () => {
    const renderAbove = vi.fn(() => ["never"]);
    const renderScreen = registerScreenMode(undefined, { renderAbove });
    const created = screenEditor();

    const lines = created.editor.render(80);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^╭────────╮ ╭/);
    expect(renderScreen).not.toHaveBeenCalled();
    expect(renderAbove).not.toHaveBeenCalled();
  });

  it("covers every row above the dock, the chat's included", () => {
    const renderScreen = registerScreenMode();
    const created = screenEditor();

    const { screen, options } = drawFrame(created);

    // 30 rows, minus the input (3), the widget below (1), and the footer (2).
    expect(renderScreen).toHaveBeenCalledExactlyOnceWith(
      80,
      24,
      created.appTheme,
    );
    expect(screen).toHaveLength(24);
    expect(screen[0]).toBe("row 0");
    expect(screen[23]).toBe("row 23");
    expect(options.maxHeight).toBe(24);
    expect(created.transcript.render).not.toHaveBeenCalled();
  });

  it("counts pi's dock rows and widgets above the editor, siblings in its container included", () => {
    const renderScreen = registerScreenMode();
    const created = createEditor(undefined, undefined, "fullscreen");
    const { editor } = created;
    created.children.push(
      block(5),
      block(2),
      container(block(1), editor),
      block(2),
    );
    send(editor, "s");

    const { options } = drawFrame(created);

    // Above: 2 + 1 (never the first child). Below: 2. Input: 3.
    expect(renderScreen).toHaveBeenCalledWith(80, 22, created.appTheme);
    expect(options.maxHeight).toBe(22);
  });

  it("gives a growing draft its rows back from the screen", () => {
    const renderScreen = registerScreenMode();
    const created = screenEditor();
    created.editor.setText("one\ntwo\nthree\nfour");

    const { editor, options } = drawFrame(created);

    expect(editor).toHaveLength(6);
    expect(renderScreen).toHaveBeenLastCalledWith(80, 21, created.appTheme);
    expect(options.maxHeight).toBe(21);
  });

  it("gives autocomplete popup rows their rows too", () => {
    const { base } = recordingBase();
    base.render = () => [
      "─".repeat(67),
      "body".padEnd(67, " "),
      "─".repeat(67),
      "popup row",
    ];
    const renderScreen = registerScreenMode();
    const created = createEditor(() => base, undefined, "fullscreen");
    mount(created, 5);
    send(created.editor, "s");

    drawFrame(created);

    expect(renderScreen).toHaveBeenCalledWith(80, 23, created.appTheme);
  });

  it("follows a resize on the next frame", () => {
    const renderScreen = registerScreenMode();
    const created = screenEditor();
    drawFrame(created);
    expect(renderScreen).toHaveBeenLastCalledWith(80, 24, created.appTheme);

    (created.tui.terminal as { rows: number }).rows = 20;
    const { screen, options } = drawFrame(created);

    expect(screen).toHaveLength(14);
    expect(options.maxHeight).toBe(14);
    expect(renderScreen).toHaveBeenLastCalledWith(80, 14, created.appTheme);
  });

  it("fits the screen to its rows and width: padding, clipping, truncating", () => {
    const drawn = (rows: string[]) => {
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for("orca.pi/modal-registry")
      ];
      registerScreenMode(vi.fn(() => rows));
      return drawFrame(screenEditor()).screen;
    };

    const short = drawn(["one", "x".repeat(200)]);
    expect(short).toHaveLength(24);
    expect(short[0]).toBe("one");
    expect(visibleWidth(short[1] ?? "")).toBe(80);
    expect(short.slice(2).every((line) => line === "")).toBe(true);

    const tall = drawn(Array.from({ length: 100 }, (_, i) => `row ${i}`));
    expect(tall).toHaveLength(24);
    expect(tall[23]).toBe("row 23");
  });

  it("draws nothing when no row is left for the screen, and has the mode know it", () => {
    const renderScreen = registerScreenMode();
    const created = screenEditor();
    drawFrame(created);
    renderScreen.mockClear();
    (created.tui.terminal as { rows: number }).rows = 5;

    const { editor, screen } = drawFrame(created);

    // A frame of no rows: what the mode drew before is on screen no more,
    // and a key acts only on what its last frame showed.
    expect(renderScreen).toHaveBeenCalledExactlyOnceWith(
      80,
      0,
      created.appTheme,
    );
    expect(screen).toEqual([]);
    expect(editor).toHaveLength(3);
  });

  it("stacks a screen mode's menu above the screen, on the bottom rows", () => {
    registerScreenMode(undefined, {
      menu: () => ({ items: [{ label: "x" }], selected: -1 }),
    });
    const created = screenEditor();
    const { showOverlay } = created;
    drawFrame(created);

    expect(showOverlay).toHaveBeenCalledTimes(2);
    expect(showOverlay.mock.calls[0]?.[1]?.row).toBe(0);
    const { options } = shownMenu(showOverlay);
    expect(showOverlay.mock.calls[1]?.[1]).toBe(options);
    expect(options.margin).toMatchObject({ bottom: 6 });
    expect(options.maxHeight).toBe(24);
    expect(created.transcript.render).not.toHaveBeenCalled();
  });

  it("re-shows a menu already up above a newly shown screen", () => {
    let captured: ModeContext | undefined;
    registerMenuMode([{ label: "abort" }]);
    registerMode({
      name: "picker",
      entryKey: "p",
      onEnter: (mode) => {
        captured = mode;
      },
      handleInput: () => {},
      menu: () => ({ items: [{ label: "x" }], selected: -1 }),
    });
    registerScreenMode(undefined, {
      menu: () => ({ items: [{ label: "y" }], selected: -1 }),
    });
    const { editor, showOverlay, handles } = createEditor();

    send(editor, "p");
    captured?.switchTo("screen");

    const shown = showOverlay.mock.calls.map(([, options]) =>
      options?.row === 0 ? "screen" : "menu",
    );
    expect(shown).toEqual(["menu", "screen", "menu"]);
    expect(handles[0]?.hide).toHaveBeenCalledOnce();
    expect(handles[1]?.hide).not.toHaveBeenCalled();
    expect(handles[2]?.hide).not.toHaveBeenCalled();
  });

  it("is hidden when the editor is disposed", () => {
    registerScreenMode();
    const created = screenEditor();

    created.dispose();

    expect(created.handles[0]?.hide).toHaveBeenCalledOnce();
  });
});
