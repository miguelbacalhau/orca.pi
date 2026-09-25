import type {
  ExtensionContext,
  KeybindingsManager,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type EditorComponent,
  type EditorTheme,
  type TUI,
  TUI_KEYBINDINGS,
  KeybindingsManager as TuiKeybindingsManager,
} from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerCommand, registerMode } from "../../../src/core/modal/api.ts";
import type { EditorFactory } from "../../../src/core/modal/editor.ts";
import modalExtension from "../../../src/core/modal/index.ts";
import { modalRegistry } from "../../../src/core/modal/registry.ts";
import type { ModeDefinition } from "../../../src/core/modal/types.ts";

const ESC = "\x1b";
const ENTER = "\r";
const PASTE = `${ESC}[200~pasted${ESC}[201~`;

const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");
const PREVIOUS_KEY = Symbol.for("orca.pi/modal-previous-factory");
const SEED_KEY: unique symbol = Symbol.for("orca.pi/modal-substrate-seed");

/** Stamps a definition the way the substrate stamps the ones it seeds. */
function brandAsSeed<T extends object>(def: T): T {
  (def as T & { [K in typeof SEED_KEY]?: true })[SEED_KEY] = true;
  return def;
}

// Both anchors live on globalThis, so they outlive module reloads and leak
// between tests unless the anchors themselves are cleared.
beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[REGISTRY_KEY];
  delete holder[PREVIOUS_KEY];
});

const previousAnchorSet = (): boolean => PREVIOUS_KEY in globalThis;

type SessionStartHandler = (
  event: SessionStartEvent,
  ctx: ExtensionContext,
) => void;

/** Runs the extension and hands back the `session_start` handler it registers. */
function wire(): SessionStartHandler {
  let handler: SessionStartHandler | undefined;
  const pi = {
    on: (event: string, registered: unknown) => {
      if (event === "session_start") {
        handler = registered as SessionStartHandler;
      }
    },
  };
  modalExtension(pi as never);
  if (handler === undefined) {
    throw new Error("the extension registered no session_start handler");
  }
  return handler;
}

const start = (
  handler: SessionStartHandler,
  ctx: ExtensionContext,
  reason: SessionStartEvent["reason"] = "startup",
): void => {
  handler({ type: "session_start", reason }, ctx);
};

// The identity `fg` and `inverse` keep rendered output free of escape
// sequences; without them every editor render throws, since the mode box
// colors its label through both — `inverse` for a mode that declares a color.
const appTheme = {
  name: "test",
  fg: (_color: string, text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

/** Pi has one editor slot per session; every context here shares this one. */
interface Slot {
  factory: EditorFactory | undefined;
}

const emptySlot = (): Slot => ({ factory: undefined });

/** A context whose editor slot behaves like pi's: what you set is what you get. */
function fakeCtx(mode: "tui" | "print", slot: Slot) {
  const setEditorComponent = vi.fn((next: EditorFactory | undefined) => {
    slot.factory = next;
  });
  const abort = vi.fn();
  const shutdown = vi.fn();
  const notify = vi.fn();
  const ctx = {
    mode,
    ui: {
      theme: appTheme,
      notify,
      getEditorComponent: () => slot.factory,
      setEditorComponent,
    },
    abort,
    shutdown,
  };
  return {
    ctx: ctx as unknown as ExtensionContext,
    setEditorComponent,
    abort,
    shutdown,
    notify,
  };
}

/**
 * A real pi-tui manager seeded with the `app.*` bindings the editor consults.
 * Pi's own `KeybindingsManager` subclass — the one whose no-arg constructor
 * seeds these — is exported from the package root as a type only, so this
 * rebuilds the two definitions verbatim (`dist/core/keybindings.js:28-30`).
 * The cast bridges pi-coding-agent's nominally distinct declaration.
 */
function makeKeybindings(): KeybindingsManager {
  return new TuiKeybindingsManager({
    ...TUI_KEYBINDINGS,
    "app.interrupt": { defaultKeys: "escape", description: "Cancel or abort" },
    "app.exit": {
      defaultKeys: "ctrl+d",
      description: "Exit when editor is empty",
    },
  }) as unknown as KeybindingsManager;
}

/** Instantiates the factory currently sitting in the shared editor slot. */
function installedEditor(slot: Slot): EditorComponent {
  if (slot.factory === undefined) {
    throw new Error("no factory was installed");
  }
  const tui = {
    requestRender: vi.fn(),
    terminal: { rows: 30, columns: 80 },
    mode: "regular",
    children: [],
    showOverlay: vi.fn(() => ({ hide: vi.fn(), setHidden: vi.fn() })),
  } as unknown as TUI;
  const identity = (str: string) => str;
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
  return slot.factory(tui, editorTheme, makeKeybindings());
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
      text += data;
    },
    render: () => ["base body", "────────"],
    invalidate: () => {},
  };
  return { base, inputs };
}

/** Types into the editor one chunk at a time, as the terminal would. */
function send(editor: EditorComponent, ...chunks: string[]): void {
  for (const chunk of chunks) editor.handleInput(chunk);
}

/** Row 1 is the mode box's `│ NAME │` middle row, joined to the input region. */
const labelRow = (editor: EditorComponent): string =>
  editor.render(80)[1] ?? "";

describe("session_start wiring", () => {
  it("installs nothing outside a TUI session", () => {
    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("print", slot);

    start(wire(), ctx);

    expect(setEditorComponent).not.toHaveBeenCalled();
    expect(slot.factory).toBeUndefined();
    expect(modalRegistry().modes.size).toBe(0);
    expect(modalRegistry().commands.size).toBe(0);
  });

  it("registers the substrate's modes and commands, and installs the editor", () => {
    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("tui", slot);

    start(wire(), ctx);

    expect(modalRegistry().modes.get("insert")?.entryKey).toBe("i");
    expect(modalRegistry().modes.get("cmd")?.entryKey).toBe(":");
    expect(modalRegistry().modes.get("sh")?.entryKey).toBe("!");
    expect(modalRegistry().commands.get("abort")).toBeDefined();
    expect(modalRegistry().commands.get("quit")).toBeDefined();
    expect(setEditorComponent).toHaveBeenCalledOnce();
    expect(slot.factory).toBeTypeOf("function");
  });

  it("re-installs a fresh factory and refreshes its own seeds", () => {
    const handler = wire();
    const slot = emptySlot();
    const first = fakeCtx("tui", slot);
    const second = fakeCtx("tui", slot);

    start(handler, first.ctx);
    const firstFactory = slot.factory;
    const seededInsert = modalRegistry().modes.get("insert");

    expect(() => start(handler, second.ctx, "reload")).not.toThrow();

    expect(slot.factory).toBeTypeOf("function");
    expect(slot.factory).not.toBe(firstFactory);
    // Its own earlier seed is replaced, not kept and not read as a conflict.
    expect(modalRegistry().modes.get("insert")).not.toBe(seededInsert);
    expect(modalRegistry().modes.get("insert")?.color).toBe("accent");
    expect(modalRegistry().modes.size).toBe(3);
    expect(modalRegistry().commands.size).toBe(2);
  });

  it("replaces stale branded seeds with the current definitions", () => {
    // Survivors of an earlier evaluation: branded like the substrate's own
    // seeds, but colorless — the shape older code left behind in the registry.
    const staleInsert: ModeDefinition = brandAsSeed({
      name: "insert",
      entryKey: "i",
      handleInput: () => {},
    });
    const staleCmd: ModeDefinition = brandAsSeed({
      name: "cmd",
      entryKey: ":",
      handleInput: () => {},
    });
    const staleAbort = brandAsSeed({ name: "abort", execute: vi.fn() });
    const staleQuit = brandAsSeed({ name: "quit", execute: vi.fn() });
    registerMode(staleInsert);
    registerMode(staleCmd);
    registerCommand(staleAbort);
    registerCommand(staleQuit);

    const slot = emptySlot();

    expect(() => start(wire(), fakeCtx("tui", slot).ctx)).not.toThrow();

    expect(modalRegistry().modes.get("insert")?.color).toBe("accent");
    expect(modalRegistry().modes.get("cmd")?.color).toBe("error");
    expect(modalRegistry().modes.get("insert")).not.toBe(staleInsert);
    expect(modalRegistry().modes.get("cmd")).not.toBe(staleCmd);
    expect(modalRegistry().commands.get("abort")).not.toBe(staleAbort);
    expect(modalRegistry().commands.get("quit")).not.toBe(staleQuit);
    expect(modalRegistry().modes.size).toBe(3);
    expect(modalRegistry().commands.size).toBe(2);
    expect(slot.factory).toBeTypeOf("function");
  });

  it("replaces a stale branded seed that survived under an older name", () => {
    // An earlier build's seed, still holding the `i` entry key under a name
    // this build no longer uses. Clearing only the builtin names would leave it
    // to reject the fresh insert mode — after the other seeds were already gone.
    const legacyInsert: ModeDefinition = brandAsSeed({
      name: "legacy-insert",
      entryKey: "i",
      handleInput: () => {},
    });
    registerMode(legacyInsert);

    const slot = emptySlot();

    expect(() => start(wire(), fakeCtx("tui", slot).ctx)).not.toThrow();

    expect(modalRegistry().modes.get("legacy-insert")).toBeUndefined();
    expect(modalRegistry().modes.get("insert")?.entryKey).toBe("i");
    expect(modalRegistry().modes.get("insert")?.color).toBe("accent");
    expect(modalRegistry().modes.get("cmd")?.color).toBe("error");
    expect(modalRegistry().modes.size).toBe(3);
    expect(modalRegistry().commands.size).toBe(2);
    expect(slot.factory).toBeTypeOf("function");
  });

  it("leaves a stale branded key holder alone when a sibling conflict aborts wiring", () => {
    const legacyCmd: ModeDefinition = brandAsSeed({
      name: "legacy-cmd",
      entryKey: ":",
      handleInput: () => {},
    });
    registerMode(legacyCmd);
    const sibling = { name: "abort", execute: vi.fn() };
    registerCommand(sibling);

    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("tui", slot);

    expect(() => start(wire(), ctx)).toThrow(/cannot wire/);

    // Displacing a key holder is a write like any other: it waits for a clean
    // conflict check that never came.
    expect(modalRegistry().modes.get("legacy-cmd")).toBe(legacyCmd);
    expect(modalRegistry().modes.size).toBe(1);
    expect(modalRegistry().commands.get("abort")).toBe(sibling);
    expect(modalRegistry().commands.size).toBe(1);
    expect(setEditorComponent).not.toHaveBeenCalled();
    expect(previousAnchorSet()).toBe(false);
  });

  it("leaves stale branded seeds untouched when a sibling conflict aborts wiring", () => {
    // The mixed state: this substrate's own surviving seeds alongside a
    // sibling's claim on one builtin name. Replacing a seed is a write, so it
    // must wait behind the conflict check like every other write does.
    const staleInsert: ModeDefinition = brandAsSeed({
      name: "insert",
      entryKey: "i",
      handleInput: () => {},
    });
    const staleCmd: ModeDefinition = brandAsSeed({
      name: "cmd",
      entryKey: ":",
      handleInput: () => {},
    });
    const staleAbort = brandAsSeed({ name: "abort", execute: vi.fn() });
    registerMode(staleInsert);
    registerMode(staleCmd);
    registerCommand(staleAbort);
    // The conflict surfaces on a command, i.e. after every mode was cleared to
    // replace — the case an eager delete would get wrong.
    const sibling = { name: "quit", execute: vi.fn() };
    registerCommand(sibling);

    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("tui", slot);

    expect(() => start(wire(), ctx)).toThrow(/cannot wire/);

    // Every original entry, seed and sibling alike, survives by identity.
    expect(modalRegistry().modes.get("insert")).toBe(staleInsert);
    expect(modalRegistry().modes.get("cmd")).toBe(staleCmd);
    expect(modalRegistry().commands.get("abort")).toBe(staleAbort);
    expect(modalRegistry().commands.get("quit")).toBe(sibling);
    expect(modalRegistry().modes.size).toBe(2);
    expect(modalRegistry().commands.size).toBe(2);
    expect(setEditorComponent).not.toHaveBeenCalled();
    expect(slot.factory).toBeUndefined();
    expect(previousAnchorSet()).toBe(false);
  });

  it("leaves no editor closed over a superseded context", () => {
    const handler = wire();
    const slot = emptySlot();
    const first = fakeCtx("tui", slot);
    const second = fakeCtx("tui", slot);

    start(handler, first.ctx);
    start(handler, second.ctx, "new");
    const editor = installedEditor(slot);

    send(editor, ":", "a", "b", "o", "r", "t", ENTER);

    expect(second.abort).toHaveBeenCalledOnce();
    expect(first.abort).not.toHaveBeenCalled();
  });

  it("never wraps itself when it re-installs", () => {
    const handler = wire();
    const slot = emptySlot();

    start(handler, fakeCtx("tui", slot).ctx);
    start(handler, fakeCtx("tui", slot).ctx, "resume");
    const editor = installedEditor(slot);

    send(editor, "i", "a");

    // A self-wrapped factory would nest a normal-mode editor that eats the "a".
    expect(editor.getText()).toBe("a");
  });

  it("keeps the pre-substrate factory as the delegation base across re-installs", () => {
    const handler = wire();
    const { base, inputs } = recordingBase();
    const slot: Slot = { factory: () => base };

    start(handler, fakeCtx("tui", slot).ctx);
    start(handler, fakeCtx("tui", slot).ctx, "fork");
    const editor = installedEditor(slot);

    send(editor, "i", "a");

    expect(inputs).toEqual(["a"]);
    expect(editor.getText()).toBe("a");
    expect(editor.render(80).some((line) => line.includes("base body"))).toBe(
      true,
    );
  });

  it("adopts an editor another extension installed after the first wire", () => {
    const handler = wire();
    const slot = emptySlot();
    start(handler, fakeCtx("tui", slot).ctx);

    // A later extension takes the slot; it becomes the new delegation base.
    const later = recordingBase();
    slot.factory = () => later.base;
    start(handler, fakeCtx("tui", slot).ctx, "reload");
    const editor = installedEditor(slot);

    send(editor, "i", "a");

    expect(later.inputs).toEqual(["a"]);
  });

  it("refuses to wire when a sibling holds a builtin mode's name", () => {
    const sibling: ModeDefinition = {
      name: "insert",
      entryKey: "n",
      handleInput: () => {},
    };
    registerMode(sibling);
    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("tui", slot);

    expect(() => start(wire(), ctx)).toThrow(/cannot wire/);

    // All or nothing: the sibling keeps its mode and nothing else is seeded.
    expect(setEditorComponent).not.toHaveBeenCalled();
    expect(slot.factory).toBeUndefined();
    expect(previousAnchorSet()).toBe(false);
    expect(modalRegistry().modes.get("insert")).toBe(sibling);
    expect(modalRegistry().modes.size).toBe(1);
    expect(modalRegistry().commands.size).toBe(0);
  });

  it("refuses to wire when a sibling holds a builtin mode's entry key", () => {
    const sibling: ModeDefinition = {
      name: "jump",
      entryKey: ":",
      handleInput: () => {},
    };
    registerMode(sibling);
    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("tui", slot);

    expect(() => start(wire(), ctx)).toThrow(/cannot wire/);

    expect(setEditorComponent).not.toHaveBeenCalled();
    expect(previousAnchorSet()).toBe(false);
    expect(modalRegistry().modes.get("jump")).toBe(sibling);
    expect(modalRegistry().modes.size).toBe(1);
    expect(modalRegistry().commands.size).toBe(0);
  });

  it("reports a builtin mode's name and entry key together when siblings split them", () => {
    // Two siblings, one claim each: neither claim may mask the other.
    registerMode({ name: "insert", entryKey: "n", handleInput: () => {} });
    registerMode({ name: "jump", entryKey: "i", handleInput: () => {} });
    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("tui", slot);

    let thrown: unknown;
    try {
      start(wire(), ctx);
    } catch (error) {
      thrown = error;
    }

    const message = (thrown as Error | undefined)?.message ?? "";
    expect(message).toContain("cannot wire");
    expect(message).toContain('mode name "insert"');
    expect(message).toContain('entry key "i", held by mode "jump"');
    expect(setEditorComponent).not.toHaveBeenCalled();
    expect(previousAnchorSet()).toBe(false);
    expect(modalRegistry().modes.size).toBe(2);
    expect(modalRegistry().commands.size).toBe(0);
  });

  it("refuses to wire when a sibling holds a builtin command's name", () => {
    const sibling = { name: "quit", execute: vi.fn() };
    registerCommand(sibling);
    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("tui", slot);

    expect(() => start(wire(), ctx)).toThrow(/cannot wire/);

    expect(setEditorComponent).not.toHaveBeenCalled();
    expect(previousAnchorSet()).toBe(false);
    expect(modalRegistry().commands.get("quit")).toBe(sibling);
    expect(modalRegistry().commands.size).toBe(1);
    expect(modalRegistry().modes.size).toBe(0);
  });

  it("wires around a sibling that registered before session_start", () => {
    const sibling: ModeDefinition = {
      name: "sub",
      entryKey: "s",
      handleInput: () => {},
    };
    registerMode(sibling);
    const slot = emptySlot();
    const { ctx, setEditorComponent } = fakeCtx("tui", slot);

    expect(() => start(wire(), ctx)).not.toThrow();

    expect(setEditorComponent).toHaveBeenCalledOnce();
    expect(modalRegistry().modes.get("insert")?.entryKey).toBe("i");
    expect(modalRegistry().modes.get("cmd")?.entryKey).toBe(":");
    expect(modalRegistry().modes.get("sub")).toBe(sibling);
    expect(modalRegistry().modes.size).toBe(4);
  });
});

describe("the installed editor, driven for real", () => {
  it("runs the whole modal keystroke script", () => {
    const slot = emptySlot();
    start(wire(), fakeCtx("tui", slot).ctx);
    const editor = installedEditor(slot);

    // Normal mode is where the session opens, and it says so.
    expect(labelRow(editor)).toContain("│ NORMAL │");

    // Nothing there enters text — not a keypress, not a paste.
    send(editor, "x", PASTE);
    expect(editor.getText()).toBe("");

    // `i` reaches insert, where the stock editor takes the keys.
    send(editor, "i");
    expect(labelRow(editor)).toContain("│ INSERT │");
    send(editor, "a", "b");
    expect(editor.getText()).toBe("ab");

    // Esc pops back in a single keystroke.
    send(editor, ESC);
    expect(labelRow(editor)).toContain("│ NORMAL │");

    // `:` reaches cmd mode, whose command line is the box's content region.
    send(editor, ":");
    const cmdRow = labelRow(editor);
    expect(cmdRow).toContain("│  CMD   │");
    expect(cmdRow).not.toContain(":");
    send(editor, ESC);

    // `!` reaches shell mode, labelled SH so the box centers it.
    send(editor, "!");
    expect(labelRow(editor)).toContain("│   SH   │");
    send(editor, ESC);

    // And a mode registered through api.ts mid-session is reachable too.
    registerMode({ name: "sub", entryKey: "s", handleInput: () => {} });
    send(editor, "s");
    expect(labelRow(editor)).toContain("│  SUB   │");
  });
});
