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
  visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCmdMode } from "./cmdline.ts";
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

/**
 * Colors default to identity spies: every geometry assertion reads visible
 * columns, so rendered output must stay free of escape sequences the widths
 * would not account for. Pass a marking `borderColor` to tell themed chrome
 * apart from raw glyphs.
 */
function createEditor(
  previous?: EditorFactory,
  borderColor = vi.fn((str: string) => str),
) {
  const requestRender = vi.fn();
  const fg = vi.fn((_color: string, text: string) => text);
  const appTheme = { fg } as unknown as Theme;
  const tui = {
    requestRender,
    terminal: { rows: 30, columns: 80 },
  } as unknown as TUI;
  const editorTheme = {
    borderColor,
    selectList: {},
  } as unknown as EditorTheme;
  const ctx = { ui: { theme: appTheme } } as unknown as ExtensionContext;
  const editor = modalEditorFactory(ctx, previous)(
    tui,
    editorTheme,
    makeKeybindings(),
  );
  return { editor, requestRender, fg, borderColor, appTheme };
}

/** Row 1 is always the box's `│ NAME │` middle row at widths >= 26. */
const labelRow = (editor: EditorComponent): string =>
  editor.render(80)[1] ?? "";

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
  it("starts active, named in the box left of the input", () => {
    const { editor } = createEditor();

    expect(labelRow(editor)).toContain("│ NORMAL │");
  });

  it("keeps the stock body beside a box that never stretches", () => {
    const { editor } = createEditor();
    editor.setText("one\ntwo");
    const lines = editor.render(80);

    // The box is 3 rows; the stock body is top rule + 2 draft lines + bottom.
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`╭────────╮ ${"─".repeat(69)}`);
    expect(lines[1]).toContain("│ NORMAL │");
    expect(lines[2]?.startsWith("╰────────╯ ")).toBe(true);
    // Rows past the box keep the input's columns with a blank stand-in.
    expect(lines[3]).toBe(`${" ".repeat(11)}${"─".repeat(69)}`);
  });

  it("swallows printables and pasted text instead of entering them", () => {
    const { editor } = createEditor();

    send(editor, "x", "hello", PASTE);

    expect(editor.getText()).toBe("");
    expect(labelRow(editor)).toContain("│ NORMAL │");
  });

  it("swallows chunks that mix printables with control chars", () => {
    const { editor } = createEditor();

    send(editor, "a\x01", "i\r", "hi\x7f");

    expect(editor.getText()).toBe("");
    expect(labelRow(editor)).toContain("│ NORMAL │");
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

    expect(labelRow(editor)).toContain("│ INSERT │");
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

    expect(labelRow(editor)).toContain("│ LATE │");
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
    expect(labelRow(editor)).toContain("│ OTHER │");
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
  it("pops insert to normal in one keystroke", () => {
    const { editor } = insertingEditor();
    send(editor, "a");

    send(editor, ESC);

    expect(labelRow(editor)).toContain("│ NORMAL │");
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
    expect(labelRow(editor)).toContain("│ NORMAL │");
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

    // FAKE box is 8 columns, so the input region is 80 - 8 - 1 = 71.
    expect(editor.render(80)).toEqual([
      `╭──────╮ ${"─".repeat(71)}`,
      `│ FAKE │ ${"surface".padEnd(71, " ")}`,
      `╰──────╯ ${"─".repeat(71)}`,
    ]);
    expect(render).toHaveBeenCalledWith(71, appTheme);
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
    expect(row.startsWith(`│ FAKE │ ${"x".repeat(71)}`)).toBe(true);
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

    // Two chrome rules against a 3-row box: the box's last row stands alone.
    expect(editor.render(80)).toEqual([
      `╭──────╮ ${"─".repeat(71)}`,
      `│ FAKE │ ${"─".repeat(71)}`,
      "╰──────╯",
    ]);
  });

  it("left-pads autocomplete popup rows to keep the input columns aligned", () => {
    const { base } = recordingBase();
    const render = vi.fn(() => [
      "top rule",
      "body",
      "bottom rule",
      "popup row",
    ]);
    base.render = render;
    const { editor } = createEditor(() => base);

    const lines = editor.render(80);

    expect(lines[0]).toBe("╭────────╮ top rule");
    expect(lines[1]).toBe("│ NORMAL │ body");
    expect(lines[2]).toBe("╰────────╯ bottom rule");
    expect(lines[3]).toBe(`${" ".repeat(11)}popup row`);
    expect(render).toHaveBeenCalledWith(69);
  });
});

describe("the mode box's chrome", () => {
  it("colors every box glyph with the editor's inherited border color", () => {
    const { editor, borderColor } = createEditor();

    editor.render(80);

    expect(borderColor).toHaveBeenCalledWith("╭────────╮");
    expect(borderColor).toHaveBeenCalledWith("│");
    expect(borderColor).toHaveBeenCalledWith("╰────────╯");
  });

  it("puts the box's borders and pipes through that color, not raw", () => {
    const mark = vi.fn((str: string) => `<${str}>`);
    const { editor } = createEditor(undefined, mark);

    const lines = editor.render(80);

    // A non-identity color proves the glyphs cannot reach the output unthemed.
    expect(lines[0]?.startsWith("<╭────────╮> ")).toBe(true);
    expect(lines[1]?.startsWith("<│> NORMAL <│> ")).toBe(true);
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

    const rule = `<${"─".repeat(71)}>`;
    expect(editor.render(80)).toEqual([
      `<╭──────╮> ${rule}`,
      `<│> FAKE <│> ${"surface".padEnd(71, " ")}`,
      `<╰──────╯> ${rule}`,
    ]);
  });
});

describe("the mode box's colors", () => {
  it("renders the built-in normal label dim", () => {
    const { editor, fg } = createEditor();

    editor.render(80);

    expect(fg).toHaveBeenCalledWith("dim", "NORMAL");
  });

  it("renders insert in the accent color it declares", () => {
    expect(createInsertMode().color).toBe("accent");

    const { editor, fg } = insertingEditor();
    editor.render(80);

    expect(fg).toHaveBeenCalledWith("accent", "INSERT");
  });

  it("renders a mode in whatever semantic color it declares", () => {
    registerMode({
      name: "fake",
      entryKey: "f",
      color: "success",
      handleInput: () => {},
    });
    const { editor, fg } = createEditor();

    send(editor, "f");
    editor.render(80);

    expect(fg).toHaveBeenCalledWith("success", "FAKE");
  });

  it("falls back to dim for a mode that declares no color", () => {
    registerMode({ name: "fake", entryKey: "f", handleInput: () => {} });
    const { editor, fg } = createEditor();

    send(editor, "f");
    editor.render(80);

    expect(fg).toHaveBeenCalledWith("dim", "FAKE");
  });
});

describe("narrow widths", () => {
  it("shrinks the box before the input region drops below 20 columns", () => {
    const { editor, fg } = createEditor();

    const lines = editor.render(26);
    const row = lines[1] ?? "";

    // A 5-column box, a gap, and exactly the 20 columns the input keeps.
    expect(lines[0]).toBe(`╭───╮ ${"─".repeat(20)}`);
    expect(row.startsWith("│ N")).toBe(true);
    expect(visibleWidth(row)).toBe(26);
    // The clipped label reaches `fg` closed by `truncateToWidth`'s reset.
    const [color, label] = fg.mock.calls[0] ?? [];
    expect(color).toBe("dim");
    expect(visibleWidth(label ?? "")).toBe(1);
  });

  it("drops the box entirely below 26 columns", () => {
    const { editor } = createEditor();

    const lines = editor.render(25);

    expect(lines[0]).toBe("─".repeat(25));
    expect(lines.some((line) => line.includes("│"))).toBe(false);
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

    expect(editor.render(25)).toEqual([
      "─".repeat(25),
      "surface".padEnd(25, " "),
      "─".repeat(25),
    ]);
    expect(render).toHaveBeenCalledWith(25, expect.anything());
  });
});

describe("the draft across a cmd round-trip", () => {
  it("leaves the text untouched and visible again after Esc", () => {
    registerMode(createInsertMode());
    registerMode(createCmdMode());
    const { editor } = createEditor();

    send(editor, "i", "h", "i", ESC);
    send(editor, ":", "a", "b", ESC);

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

  it("reads and writes the base's buffer through pi's optional members", () => {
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
      addToHistory(text: string): void;
    };

    editor.setText("draft");
    outer.insertTextAtCursor("!");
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
    // The mode box reads the property back, so its chrome follows the state.
    expect(editor.render(80)[1]).toContain("<│>");
  });

  it("draws the box with the theme's border when the base declares none", () => {
    const { base } = recordingBase();
    const { editor } = createEditor(
      () => base,
      vi.fn((str) => `[${str}]`),
    );

    expect(editor.render(80)[1]).toBe("[│] NORMAL [│] ────────");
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

  it("renders the base's body beside the mode box", () => {
    const { base } = recordingBase();
    const { editor } = createEditor(() => base);

    expect(editor.render(80)).toEqual([
      "╭────────╮ base body",
      "│ NORMAL │ ────────",
      "╰────────╯",
    ]);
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

    expect(editor.render(80)[1]).toBe("│ NORMAL │ ────────");
    send(editor, "i");

    expect(editor.render(80)[1]).toBe("│ INSERT │ ────────");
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
