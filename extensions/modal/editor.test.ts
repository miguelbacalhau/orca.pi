import type {
  CustomEditor,
  ExtensionContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteProvider,
  Editor,
  type EditorComponent,
  type EditorTheme,
  type TUI,
  TUI_KEYBINDINGS,
  KeybindingsManager as TuiKeybindingsManager,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInsertMode,
  type EditorFactory,
  modalEditorFactory,
} from "./editor.ts";
import { registerMode } from "./registry.ts";
import type { ModeContext, ModeDefinition } from "./types.ts";

const ESC = "\x1b";
const CTRL_P = "\x10";
const CTRL_D = "\x04";
const CTRL_N = "\x0e";
const ENTER = "\r";
const PASTE = `${ESC}[200~pasted${ESC}[201~`;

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

const appTheme = { name: "test" } as unknown as Theme;

function createEditor(previous?: EditorFactory) {
  const requestRender = vi.fn();
  const tui = {
    requestRender,
    terminal: { rows: 30, columns: 80 },
  } as unknown as TUI;
  const editorTheme = {
    borderColor: (str: string) => str,
    selectList: {},
  } as unknown as EditorTheme;
  const ctx = { ui: { theme: appTheme } } as unknown as ExtensionContext;
  const editor = modalEditorFactory(ctx, previous)(
    tui,
    editorTheme,
    makeKeybindings(),
  );
  return { editor, requestRender };
}

const lastLine = (editor: EditorComponent): string =>
  editor.render(80).at(-1) ?? "";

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

describe("createInsertMode", () => {
  it("is the stock editor reached with `i`, with no surface of its own", () => {
    const insert = createInsertMode();

    expect(insert.name).toBe("insert");
    expect(insert.entryKey).toBe("i");
    expect(insert.render).toBeUndefined();
  });

  it("forwards every keystroke to the stock editor path", () => {
    const forwarded: string[] = [];
    const mode = {
      passthrough: (data: string) => {
        forwarded.push(data);
      },
    } as unknown as ModeContext;

    createInsertMode().handleInput("a", mode);

    expect(forwarded).toEqual(["a"]);
  });
});

describe("normal mode", () => {
  it("starts active, labelled on the last rendered line", () => {
    const { editor } = createEditor();

    expect(lastLine(editor)).toContain(" NORMAL ");
  });

  it("keeps the stock body and stamps the label on its bottom border", () => {
    const { editor } = createEditor();
    const lines = editor.render(80);

    expect(lines.length).toBeGreaterThan(1);
    expect(lines.at(-1)?.startsWith("─")).toBe(true);
    expect(lines.at(-1)?.endsWith(" NORMAL ")).toBe(true);
  });

  it("swallows printables and pasted text instead of entering them", () => {
    const { editor } = createEditor();

    send(editor, "x", "hello", PASTE);

    expect(editor.getText()).toBe("");
    expect(lastLine(editor)).toContain(" NORMAL ");
  });

  it("swallows chunks that mix printables with control chars", () => {
    const { editor } = createEditor();

    send(editor, "a\x01", "i\r", "hi\x7f");

    expect(editor.getText()).toBe("");
    expect(lastLine(editor)).toContain(" NORMAL ");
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
  it("enters a mode by its entry key without the key reaching the text", () => {
    const { editor } = insertingEditor();

    expect(lastLine(editor)).toContain(" INSERT ");
    expect(editor.getText()).toBe("");
  });

  it("types normally once insert mode is active", () => {
    const { editor } = insertingEditor();

    send(editor, "a", "b");

    expect(editor.getText()).toBe("ab");
  });

  it("honours modes registered after the editor was built", () => {
    const { editor } = createEditor();
    registerMode({ name: "late", entryKey: "m", handleInput: () => {} });

    send(editor, "m");

    expect(lastLine(editor)).toContain(" LATE ");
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
    expect(lastLine(editor)).toContain(" OTHER ");
  });

  it("falls back to normal when the active mode leaves the registry", () => {
    registerMode({ name: "fake", entryKey: "f", handleInput: () => {} });
    const { editor } = createEditor();
    send(editor, "f");

    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    send(editor, "x");

    expect(lastLine(editor)).toContain(" NORMAL ");
    expect(editor.getText()).toBe("");
  });
});

describe("the Esc contract", () => {
  it("pops insert to normal in one keystroke", () => {
    const { editor } = insertingEditor();
    send(editor, "a");

    send(editor, ESC);

    expect(lastLine(editor)).toContain(" NORMAL ");
    send(editor, "z");
    expect(editor.getText()).toBe("a");
  });

  it("never reaches abort or onEscape without an autocomplete popup", () => {
    const stock = vi.spyOn(Editor.prototype, "handleInput");
    const { editor } = insertingEditor();
    const onEscape = vi.fn();
    const abort = vi.fn();
    (editor as CustomEditor).onEscape = onEscape;
    (editor as CustomEditor).onAction("app.interrupt", abort);

    send(editor, ESC);

    expect(onEscape).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(stock).not.toHaveBeenCalledWith(ESC);
    expect(lastLine(editor)).toContain(" NORMAL ");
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
    expect(lastLine(editor)).toContain(" NORMAL ");
  });

  it("pops from a custom mode without the mode ever seeing Esc", () => {
    const handleInput = vi.fn();
    registerMode({ name: "fake", entryKey: "f", handleInput });
    const { editor } = createEditor();
    send(editor, "f");

    send(editor, ESC);

    expect(handleInput).not.toHaveBeenCalled();
    expect(lastLine(editor)).toContain(" NORMAL ");
  });
});

describe("the mode indicator", () => {
  it("appends its own line beneath a mode's surface", () => {
    const render = vi.fn((): string[] => ["surface"]);
    registerMode({
      name: "fake",
      entryKey: "f",
      handleInput: () => {},
      render,
    });
    const { editor } = createEditor();

    send(editor, "f");

    expect(editor.render(80)).toEqual(["surface", " FAKE "]);
    expect(render).toHaveBeenCalledWith(80, appTheme);
  });

  it("survives a surface that renders nothing", () => {
    registerMode({
      name: "fake",
      entryKey: "f",
      handleInput: () => {},
      render: () => [],
    });
    const { editor } = createEditor();

    send(editor, "f");

    expect(editor.render(80)).toEqual([" FAKE "]);
  });

  it("takes its own line when the body's last line is too narrow", () => {
    const { base } = recordingBase();
    base.render = () => ["─"];
    const { editor } = createEditor(() => base);

    expect(editor.render(80)).toEqual(["─", " NORMAL "]);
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

    send(editor, "x", PASTE, ENTER);

    expect(inputs).toEqual([ENTER]);
  });

  it("proxies the text state to the base", () => {
    const { base } = recordingBase();
    const { editor } = createEditor(() => base);

    editor.setText("from the app");

    expect(base.getText()).toBe("from the app");
    expect(editor.getText()).toBe("from the app");
  });

  it("lands submit and change handlers on the base", () => {
    const { base } = recordingBase();
    const { editor } = createEditor(() => base);
    const onSubmit = vi.fn();
    const onChange = vi.fn();

    editor.onSubmit = onSubmit;
    editor.onChange = onChange;

    expect(base.onSubmit).toBe(onSubmit);
    expect(base.onChange).toBe(onChange);
    expect(editor.onSubmit).toBe(onSubmit);
    expect(editor.onChange).toBe(onChange);
  });

  it("renders the base's body with the label stamped on it", () => {
    const { base } = recordingBase();
    const { editor } = createEditor(() => base);

    expect(editor.render(80)).toEqual(["base body", "──────── NORMAL "]);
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
    const provider = {} as AutocompleteProvider;

    editor.setAutocompleteProvider?.(provider);
    editor.setAutocompleteMaxVisible?.(5);

    expect(setProvider).toHaveBeenCalledWith(provider);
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
    expect(lastLine(editor)).toContain(" NORMAL ");
  });

  it("keeps Esc from the base when no popup is showing", () => {
    const { base, inputs } = recordingBase();
    const { editor } = insertingEditor(() => base);

    send(editor, ESC);

    expect(inputs).toEqual([]);
    expect(lastLine(editor)).toContain(" NORMAL ");
  });

  it("stamps without writing into the array the base handed back", () => {
    registerMode(createInsertMode());
    const body = ["base body", "────────"];
    const { base } = recordingBase();
    // A base that keeps and reuses one array, as a caching editor would.
    base.render = () => body;
    const { editor } = createEditor(() => base);

    expect(editor.render(80)).toEqual(["base body", "──────── NORMAL "]);
    send(editor, "i");

    expect(editor.render(80)).toEqual(["base body", "──────── INSERT "]);
    expect(body).toEqual(["base body", "────────"]);
  });
});

describe("modalEditorFactory", () => {
  it("builds the base with the same tui, theme, and keybindings", () => {
    const { base } = recordingBase();
    const previous = vi.fn((): EditorComponent => base);
    const { editor } = createEditor(previous);

    expect(previous).toHaveBeenCalledOnce();
    expect(editor).toBeInstanceOf(Editor);
  });

  it("builds a stock-backed editor when nothing was installed before", () => {
    const definition: ModeDefinition = createInsertMode();
    registerMode(definition);
    const { editor } = createEditor();

    send(editor, "i", "a");

    expect(editor.getText()).toBe("a");
  });
});
