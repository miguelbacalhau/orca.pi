import {
  CustomEditor,
  type ExtensionContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteProvider,
  type Component,
  type Container,
  CURSOR_MARKER,
  type EditorComponent,
  type EditorTheme,
  type OverlayHandle,
  type OverlayOptions,
  stripTerminalSequences,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { errorMessage } from "../notice/api.ts";
import { type Ink, ONE_DARK, paint, themeColor } from "../theme/api.ts";
import { attachPickHost, detachPickHost, PICK, type PickHost } from "./pick.ts";
import { modeByEntryKey, modeByName } from "./registry.ts";
import { routeNormal } from "./router.ts";
import type { ModeContext, ModeDefinition, ModeMenuItem } from "./types.ts";

/**
 * Pi's editor-factory shape. Structurally identical to pi's own
 * `EditorFactory`, redeclared because the package root does not export that
 * type and its `exports` map forbids the deep import.
 */
export type EditorFactory = (
  tui: TUI,
  theme: EditorTheme,
  keybindings: KeybindingsManager,
) => EditorComponent;

/** The hub mode, built into the editor rather than registered. */
const NORMAL = "normal";

/** Fixed outer box width: longest built-in name (NORMAL/INSERT = 6) + 4. */
const BOX_WIDTH = 10;

/**
 * Outer input-region minimum: the 20-column inner content floor plus the 2
 * side-border columns of the bordered input.
 */
const MIN_INPUT_WIDTH = 22;

/**
 * The stock editor's bindings normal mode lets through: submitting, moving,
 * and recalling history. Everything else the stock editor binds edits the
 * draft — backspace, the kill and yank family, undo, the many newline
 * spellings — and editing belongs to insert mode.
 */
const NORMAL_STOCK_BINDINGS = [
  "tui.input.submit",
  "tui.input.copy",
  "tui.editor.cursorUp",
  "tui.editor.cursorDown",
  "tui.editor.cursorLeft",
  "tui.editor.cursorRight",
  "tui.editor.cursorWordLeft",
  "tui.editor.cursorWordRight",
  "tui.editor.cursorLineStart",
  "tui.editor.cursorLineEnd",
  "tui.editor.pageUp",
  "tui.editor.pageDown",
  "tui.editor.historyPrevious",
  "tui.editor.historyNext",
] as const;

/** A small horizontal gutter between the input and its border. */
const MIN_INPUT_PADDING = 1;

/** Below this the box is omitted: BOX_WIDTH + 1 gap + MIN_INPUT_WIDTH. */
const MIN_WIDTH = BOX_WIDTH + 1 + MIN_INPUT_WIDTH;

/** Pi's own default for its popup (`pi-tui/components/editor.js` line 216). */
const DEFAULT_MENU_MAX_VISIBLE = 5;

/** A menu row's description column is dropped below this many columns. */
const MIN_DESCRIPTION_WIDTH = 8;

/** Columns between a menu row's label column and its description. */
const MENU_COLUMN_GAP = 2;

/** The `→ ` / `  ` selection prefix of a menu row. */
const MENU_PREFIX_WIDTH = 2;

/**
 * The cursor cell pi draws right after its cursor marker: an inverse cell
 * before pi 1.10, a fake-cursor span since (whose end a clipped line drops).
 */
const CURSOR_CELL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a cursor cell is exactly these escape sequences.
  /^(?:\x1b\[7m(.*?)\x1b\[(?:0|27)m|\x1b_pi:fc\x07(.*?)(?:\x1b_pi:\/fc\x07|$))/su;

/**
 * An input region's rows plus the index of its bottom rule, the row the mode
 * box anchors to. A body passed through unboxed has no rule, so its last row
 * stands in.
 */
interface InputRegion {
  rows: string[];
  anchor: number;
}

/**
 * A row of the stock editor's body is one of its horizontal border rules iff
 * its stripped text is non-empty and either consists solely of `─` or is a
 * `─── ↑|↓ N more ───` scroll border (pi-tui `components/editor.js` lines
 * 181-189, 407-414, 457-465). Content and popup rows are space-padded to the
 * full width and always keep at least one space after stripping — trailing
 * padding, or the end-of-line inverse cursor cell, which strips to a space — so
 * neither can satisfy either form.
 */
function isRuleRow(row: string): boolean {
  const text = stripTerminalSequences(row);
  if (text.length === 0) {
    return false;
  }
  // `createScrollBorder` fills the remaining columns with `─`, and the
  // remainder can legitimately be zero.
  return /^─+$/.test(text) || /^─+ [↑↓] \d+ more ─*$/.test(text);
}

/**
 * `EditorComponent` does not declare the autocomplete query, but every editor
 * pi itself builds derives from pi-tui's `Editor`, which does.
 */
interface AutocompleteHost {
  isShowingAutocomplete(): boolean;
}

/** Whether a wrapped editor is currently showing an autocomplete popup. */
function showsAutocomplete(component: EditorComponent): boolean {
  const host = component as Partial<AutocompleteHost>;
  return host.isShowingAutocomplete?.() === true;
}

/** Pi's trailing `(n/m)` row under a windowed popup (`select-list.js`). */
const POPUP_SCROLL_INFO = /^\s*\((\d+)\/(\d+)\)\s*$/;

/**
 * The stock popup's rows, split into its item rows and how many items pi's
 * own window hides past either edge. Pi windows with the formula `renderMenu`
 * uses, so the `(n/m)` row and the item count give the window's start back. A
 * last row that does not parse — or parses into an impossible window — stays
 * an item row.
 */
function readPopup(
  rows: string[],
  maxVisible: number,
): { items: string[]; above: number; below: number } {
  const last = rows[rows.length - 1];
  const info =
    last === undefined
      ? null
      : POPUP_SCROLL_INFO.exec(stripTerminalSequences(last));
  const position = Number(info?.[1]);
  const total = Number(info?.[2]);
  const count = rows.length - 1;
  if (info === null || count < 1 || total <= count || position < 1) {
    return { items: rows, above: 0, below: 0 };
  }
  const start = Math.max(
    0,
    Math.min(position - 1 - Math.floor(maxVisible / 2), total - count),
  );
  return {
    items: rows.slice(0, count),
    above: start,
    below: total - start - count,
  };
}

/** Whether a popup row carries pi's `→ ` selection prefix. */
function isSelectedPopupRow(row: string): boolean {
  return stripTerminalSequences(row).trimStart().startsWith("→ ");
}

/**
 * Whether a mode draws the stock buffer and declares no menu of its own, so
 * the stock editor's autocomplete popup floats in the menu box instead.
 */
function floatsPopup(def: ModeDefinition | undefined): boolean {
  return (
    def?.textInput === true &&
    def.render === undefined &&
    def.menu === undefined
  );
}

/** Whether a mounted component holds children of its own, as pi's containers do. */
function isContainer(component: Component): component is Container {
  return Array.isArray((component as Partial<Container>).children);
}

/** Whether `text` is a line pi would dispatch as a `/` or `!` command. */
function isCommandLine(text: string): boolean {
  const first = text.trimStart()[0];
  return first === "/" || first === "!";
}

/** The normal-mode keys for a refused line: `/reload` → `:reload`, `!ls` → `!ls` (shell mode). */
function cmdHint(text: string): string {
  const line = text.trim();
  return line.startsWith("/") ? `:${line.slice(1)}` : line;
}

/**
 * The provider pi installed, with its `/` command branch closed: text before
 * the cursor that starts with `/` yields no suggestions unless `force` is set
 * (Tab on a path such as `/usr/…`, which pi's own provider also treats as a
 * path under `force`). Everything else — `@` mentions, plain paths, trigger
 * characters, completion application — reaches the real provider unchanged.
 * Methods are invoked on the provider itself, which relies on its `this`.
 */
function gateSlashCommands(
  provider: AutocompleteProvider,
): AutocompleteProvider {
  const gated: AutocompleteProvider = {
    get triggerCharacters() {
      return provider.triggerCharacters;
    },
    getSuggestions: (lines, cursorLine, cursorCol, options) => {
      const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
      if (options.force !== true && before.startsWith("/")) {
        return Promise.resolve(null);
      }
      return provider.getSuggestions(lines, cursorLine, cursorCol, options);
    },
    applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
      provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
  };
  if (provider.shouldTriggerFileCompletion !== undefined) {
    gated.shouldTriggerFileCompletion = (lines, cursorLine, cursorCol) =>
      provider.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ??
      true;
  }
  return gated;
}

/**
 * A menu box rule. With rows hidden past that edge it carries the same
 * `─── ↑ N more ───` form as the stock editor's scroll border, so no row is
 * spent on the indicator; a rule too narrow for the text stays plain.
 */
function menuRule(direction: "↑" | "↓", hidden: number, width: number): string {
  if (hidden > 0) {
    const indicator = `─── ${direction} ${hidden} more `;
    const remaining = width - visibleWidth(indicator);
    if (remaining >= 0) {
      return indicator + "─".repeat(remaining);
    }
  }
  return "─".repeat(width);
}

/**
 * Every row of a screen truncated to `width`, padded with blank rows or
 * clipped to exactly `height` rows: the screen owns all of them.
 */
function fitScreen(rows: string[], width: number, height: number): string[] {
  const out = rows
    .slice(0, height)
    .map((row) => truncateToWidth(row, Math.max(0, width), ""));
  while (out.length < height) out.push("");
  return out;
}

/**
 * The rows pi's own components take around this editor: `above` is what
 * renders before it and `below` what renders after, the transcript excluded.
 * `transcript` is pi's first child when the editor sits after it, left
 * unrendered here because it can be arbitrarily long.
 */
interface Dock {
  above: number;
  below: number;
  transcript: Component | undefined;
  /** False when the editor is not among the TUI's children at all. */
  found: boolean;
}

/** The geometry of the last frame the editor drew. */
interface EditorLayout {
  /** Rows above the input inside this component, including its separating gap. */
  inputTop: number;
  /** Column of the input region's left edge within the editor's width. */
  inputLeft: number;
  /** Outer width of the input region. */
  inputWidth: number;
  /** Rows the editor rendered. */
  height: number;
}

/** Insert mode: the stock editor, reached from normal with `i`. */
export function createInsertMode(): ModeDefinition {
  return {
    name: "insert",
    textInput: true,
    entryKey: "i",
    // Blue, else pi's link blue: pi's own accent is violet in its built-in
    // themes, orca's color.
    color: { hue: ONE_DARK.blue, fallback: "mdLink" },
    handleInput(data, mode) {
      mode.passthrough(data);
    },
  };
}

/**
 * The editor that owns mode state. Every keystroke is claimed by Esc, routed
 * by `routeNormal`, or handed to the active mode's handler, and every render
 * draws a bordered box holding the uppercased mode name left of the input.
 *
 * Modes are looked up in the registry per keypress and per render, so sibling
 * modules may register modes before or after this component exists.
 */
class ModalEditor extends CustomEditor {
  private modeName = NORMAL;
  /** `CustomEditor.keybindings` is TS-private, so keep our own reference. */
  private readonly kb: KeybindingsManager;
  private readonly ctx: ExtensionContext;
  /** `Editor.theme` is TS-private too; the menu rows are styled from it. */
  private readonly editorTheme: EditorTheme;
  /** A previously installed editor; when present it supplies stock behavior. */
  private readonly base: EditorComponent | undefined;
  private readonly modeContext: ModeContext;
  /** Pi's submit handler, kept here so the gate decides what reaches it. */
  private submitHandler: EditorComponent["onSubmit"];
  /** The provider pi installed, before the insert-mode gate wraps it. */
  private provider: AutocompleteProvider | undefined;
  private menuMaxVisible = DEFAULT_MENU_MAX_VISIBLE;
  /**
   * The floating menu, shown while the active mode declares `menu` or floats
   * the stock popup in it.
   */
  private menuOverlay: OverlayHandle | undefined;
  /**
   * The stock popup's rows, lifted out of the last frame for the menu box to
   * draw; replaced on every frame and empty when there are none.
   */
  private popupRows: string[] = [];
  private readonly menuComponent: Component;
  private readonly menuOptions: OverlayOptions;
  /**
   * The full-height screen, shown exactly while the active mode declares
   * `renderScreen`. It covers every row above pi's dock, the chat included.
   */
  private screenOverlay: OverlayHandle | undefined;
  private readonly screenComponent: Component;
  private readonly screenOptions: OverlayOptions;
  /** Bumped by every `render()`; the placement memo is keyed on it. */
  private frame = 0;
  private layout: EditorLayout = {
    inputTop: 0,
    inputLeft: 0,
    inputWidth: 0,
    height: 0,
  };
  private placement: { frame: number; editorTop: number } | undefined;
  private dock: { frame: number; value: Dock } | undefined;
  private previousHardwareCursor: boolean | undefined;
  private inputPadding = MIN_INPUT_PADDING;
  /** The mode a pick interrupted, which its end returns to. */
  private pickReturn: string | undefined;
  /** How the pick queue switches this editor into pick mode and back. */
  readonly pickHost: PickHost = {
    hasFocus: () => this.modeName !== NORMAL,
    open: () => {
      if (this.modeName === PICK) {
        this.tui.requestRender();
        return;
      }
      this.pickReturn = this.modeName;
      this.switchTo(PICK);
    },
    close: () => {
      if (this.modeName !== PICK) return;
      const back = this.pickReturn ?? NORMAL;
      this.pickReturn = undefined;
      this.switchTo(back === NORMAL || modeByName(back) ? back : NORMAL);
    },
    requestRender: () => this.tui.requestRender(),
  };

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    ctx: ExtensionContext,
    base: EditorComponent | undefined,
  ) {
    super(tui, theme, keybindings);
    this.kb = keybindings;
    this.ctx = ctx;
    this.editorTheme = theme;
    this.base = base;
    this.setPaddingX(MIN_INPUT_PADDING);
    // Focus follows Pi's dialogs/overlays and editor replacement. Use the
    // terminal's blinking block only for active text input, restoring its
    // default when navigating or losing focus.
    let focused = this.focused;
    Object.defineProperty(this, "focused", {
      configurable: true,
      get: () => focused,
      set: (value: boolean) => {
        focused = value;
        if (base && "focused" in base) base.focused = value;
        this.syncCursor();
      },
    });
    // The getters below run on the compositor's and a mode's behalf, outside
    // any method of this class, so they close over the instance by name.
    const editor = this;
    this.modeContext = {
      ctx,
      switchTo: (name) => this.switchTo(name),
      passthrough: (data) => this.passthroughInput(data),
      requestRender: () => this.tui.requestRender(),
      submit: (text) => this.submitToPi(text),
      get autocomplete() {
        return editor.provider;
      },
    };
    this.menuComponent = {
      render: (width) => this.renderMenu(width),
      invalidate: () => {},
    };
    this.screenComponent = {
      render: (width) => this.renderScreen(width),
      invalidate: () => {},
    };
    // Evaluated by the compositor on every frame, after this editor's own
    // render has recorded where the input region sits.
    this.screenOptions = {
      row: 0,
      col: 0,
      width: "100%",
      nonCapturing: true,
      get maxHeight() {
        return Math.max(0, editor.screenHeight());
      },
    };
    this.menuOptions = {
      anchor: "bottom-left",
      nonCapturing: true,
      get width() {
        return editor.layout.inputWidth;
      },
      get maxHeight() {
        return editor.placeMenu().editorTop;
      },
      get margin() {
        return {
          left: editor.layout.inputLeft,
          bottom: editor.tui.terminal.rows - editor.placeMenu().editorTop,
        };
      },
    };
    // `Editor` declares onSubmit/onChange/borderColor as instance fields, so
    // the properties created during super() shadow any prototype accessor.
    // Redefining them here lets the app's later assignments land where they
    // belong. Pi assigns its submit handler to this property and reads it
    // back before calling it directly (`interactive-mode.js` lines 2098,
    // 3376-3378); what it reads back is the gate, and what it assigned is
    // what the gate forwards to.
    Object.defineProperty(this, "onSubmit", {
      configurable: true,
      enumerable: true,
      get: () => this.submitGate,
      set: (handler: EditorComponent["onSubmit"]) => {
        this.submitHandler = handler;
      },
    });
    if (base !== undefined) {
      // The base empties its own buffer and calls its own `onSubmit`
      // (`pi-tui/components/editor.js` lines 1069-1081), so the gate has to
      // be what it holds.
      base.onSubmit = this.submitGate;
      this.forwardProperty("onChange", base);
      // Pi reassigns `borderColor` for its bash and thinking states
      // (`interactive-mode.js` lines 3392-3396) on the component the factory
      // returned; the wrapped base draws the visible input chrome, so the
      // assignment has to reach it. The mode box reads the same property back,
      // so its chrome keeps matching the input's look. A base that declares no
      // `borderColor` of its own falls back to the theme's, which is what the
      // box was drawing before any assignment.
      this.forwardProperty("borderColor", base, this.borderColor);
    }
    attachPickHost(this.pickHost);
  }

  /** Make `this[key]` an alias of `base[key]`, for reads and writes alike. */
  private forwardProperty<K extends "onChange" | "borderColor">(
    key: K,
    base: EditorComponent,
    fallback?: EditorComponent[K],
  ) {
    Object.defineProperty(this, key, {
      configurable: true,
      enumerable: true,
      get: () => base[key] ?? fallback,
      set: (value: EditorComponent[K]) => {
        base[key] = value;
      },
    });
  }

  /**
   * Every submit goes through here, wherever it originates: the stock editor
   * on Enter in insert or normal mode, a wrapped base, or pi's own Alt+Enter
   * call. A line pi would dispatch as a `/` or `!` command is refused and put
   * back — both callers emptied the buffer before calling — with a hint at
   * its cmd- or shell-mode spelling; anything else reaches pi's handler untouched, and
   * a submit from insert mode drops back to normal mode.
   */
  private readonly submitGate = (text: string): void => {
    if (isCommandLine(text)) {
      this.setText(text);
      this.ctx.ui.notify(
        `"/" commands run from cmd mode and "!" from shell mode: press esc, then ${cmdHint(text)}`,
        "warning",
      );
      return;
    }
    if (this.modeName === "insert") {
      this.switchTo(NORMAL);
    }
    this.submitHandler?.(text);
  };

  /**
   * Hand `text` to pi's handler past the gate, preserving the insert draft.
   * Pi clears the buffer on its way through, so the draft is put back once
   * pi's promise settles — unless the buffer is no longer empty by then, in
   * which case a newer draft wins. A session-replacing command restores into
   * an editor pi has already discarded, which is harmless.
   */
  private submitToPi(text: string): void {
    const handler = this.submitHandler;
    if (handler === undefined) {
      this.ctx.ui.notify(
        "pi has not installed its submit handler yet",
        "error",
      );
      return;
    }
    const draft = this.getText();
    const restore = () => {
      if (draft !== "" && this.getText() === "") {
        this.setText(draft);
      }
    };
    const report = (error: unknown) => {
      this.ctx.ui.notify(errorMessage(error), "error");
    };
    let outcome: unknown;
    try {
      outcome = handler(text);
    } catch (error) {
      report(error);
      restore();
      return;
    }
    // Promise.resolve adopts any thenable, including one from another realm.
    Promise.resolve(outcome).then(restore, (error: unknown) => {
      report(error);
      restore();
    });
  }

  private switchTo(name: string): void {
    const def = name === NORMAL ? undefined : modeByName(name);
    if (name !== NORMAL && def === undefined) {
      throw new Error(`unknown mode "${name}"`);
    }
    modeByName(this.modeName)?.onExit?.(this.modeContext);
    // The screen syncs before the menu, so a newly shown menu stacks above it.
    if (name === NORMAL) {
      this.modeName = NORMAL;
      this.syncCursor();
      this.syncScreen();
      this.syncMenu();
    } else {
      this.modeName = name;
      this.syncCursor();
      def?.onEnter?.(this.modeContext);
      this.syncScreen();
      this.syncMenu();
    }
    this.tui.requestRender();
  }

  private get inputActive(): boolean {
    return this.focused && modeByName(this.modeName)?.textInput === true;
  }

  private syncCursor(): void {
    const blinking = this.inputActive;
    if (blinking && this.previousHardwareCursor === undefined) {
      this.previousHardwareCursor = this.tui.getShowHardwareCursor();
      this.tui.terminal.write("\x1b[1 q");
      this.tui.setShowHardwareCursor(true);
    } else if (!blinking && this.previousHardwareCursor !== undefined) {
      this.tui.terminal.write("\x1b[0 q");
      this.tui.setShowHardwareCursor(this.previousHardwareCursor);
      this.previousHardwareCursor = undefined;
    }
  }

  /**
   * Show the menu overlay iff the active mode declares `menu` or floats the
   * stock popup. The popup opens asynchronously, so its overlay stays mounted
   * for the whole mode and draws nothing while there are no rows. Never
   * called from `render()`: the overlay stack is the renderer's, and a frame
   * must not change it mid-composite.
   */
  private syncMenu(): void {
    const def = modeByName(this.modeName);
    const wanted = def?.menu !== undefined || floatsPopup(def);
    if (wanted === (this.menuOverlay !== undefined)) {
      return;
    }
    if (wanted) {
      this.menuOverlay = this.tui.showOverlay(
        this.menuComponent,
        this.menuOptions,
      );
      return;
    }
    this.menuOverlay?.hide();
    this.menuOverlay = undefined;
  }

  /**
   * Show the screen overlay iff the active mode declares `renderScreen`,
   * under the same never-from-`render()` rule as `syncMenu`. The menu has to
   * stay on top, and a handle's `focus()` would reorder the stack, so a menu
   * already up is hidden and shown again above a newly shown screen.
   */
  private syncScreen(): void {
    const wanted = modeByName(this.modeName)?.renderScreen !== undefined;
    if (wanted === (this.screenOverlay !== undefined)) {
      return;
    }
    if (!wanted) {
      this.screenOverlay?.hide();
      this.screenOverlay = undefined;
      return;
    }
    this.screenOverlay = this.tui.showOverlay(
      this.screenComponent,
      this.screenOptions,
    );
    if (this.menuOverlay !== undefined) {
      this.menuOverlay.hide();
      this.menuOverlay = this.tui.showOverlay(
        this.menuComponent,
        this.menuOptions,
      );
    }
  }

  /** Hide both overlays, so a replaced editor leaves nothing on screen. */
  hideOverlays(): void {
    this.screenOverlay?.hide();
    this.screenOverlay = undefined;
    this.menuOverlay?.hide();
    this.menuOverlay = undefined;
  }

  /** Hand `data` to the stock editor path: the wrapped base, else `super`. */
  private passthroughInput(data: string): void {
    if (this.base === undefined) {
      // `super` is CustomEditor: it runs the app-action layer itself.
      super.handleInput(data);
      return;
    }
    if (this.handleAppAction(data)) {
      return;
    }
    this.forwardToStockEditor(data);
  }

  /**
   * Run the app-action layer pi wired onto *this* component, since a wrapped
   * base never receives those handlers. Mirrors `CustomEditor.handleInput`'s
   * dispatch (custom-editor.js lines 24-72), which cannot be reused here: its
   * fall-through edits this component's own buffer rather than the base's.
   * Returns true when a handler consumed the keystroke.
   *
   * The `app.interrupt` branch is deliberately absent — Esc belongs to the
   * mode contract and must never reach an abort handler.
   */
  private handleAppAction(data: string): boolean {
    if (this.onExtensionShortcut?.(data) === true) {
      return true;
    }
    if (this.kb.matches(data, "app.clipboard.pasteImage")) {
      this.onPasteImage?.();
      return true;
    }
    // Ctrl+D exits only on an empty editor; otherwise it deletes forward.
    if (this.kb.matches(data, "app.exit") && this.getText().length === 0) {
      const exit = this.onCtrlD ?? this.actionHandlers.get("app.exit");
      exit?.();
      return true;
    }
    // Explicit history bindings outrank app actions while the editor is
    // focused, and are the base editor's own business.
    if (
      this.kb.matches(data, "tui.editor.historyPrevious") ||
      this.kb.matches(data, "tui.editor.historyNext")
    ) {
      return false;
    }
    for (const [action, handler] of this.actionHandlers) {
      if (action === "app.interrupt" || action === "app.exit") {
        continue;
      }
      if (this.kb.matches(data, action)) {
        handler();
        return true;
      }
    }
    return false;
  }

  /**
   * Normal mode's passthrough: app actions always run, but the stock editor
   * sees only the bindings that leave the draft as it is. A bare `\n` matches
   * the submit binding too, yet the stock editor reads it as a newline first,
   * so the newline binding outranks the list.
   */
  private passthroughNormal(data: string): void {
    if (
      !this.kb.matches(data, "tui.input.newLine") &&
      NORMAL_STOCK_BINDINGS.some((id) => this.kb.matches(data, id))
    ) {
      this.passthroughInput(data);
      return;
    }
    this.handleAppAction(data);
  }

  /** Hand `data` straight to the stock editor, past the app-action layer. */
  private forwardToStockEditor(data: string): void {
    if (this.base !== undefined) {
      this.base.handleInput(data);
      return;
    }
    super.handleInput(data);
  }

  handleInput(data: string): void {
    // The Esc contract is the editor's, applied before any mode handler sees
    // the keystroke: a mode may consume Esc; otherwise it pops to normal.
    // Neither path ever aborts an agent.
    if (this.kb.matches(data, "app.interrupt")) {
      if (modeByName(this.modeName)?.onEscape?.(this.modeContext) === true) {
        this.tui.requestRender();
        return;
      }
      if (this.modeName === "insert" && this.isShowingAutocomplete()) {
        // With a popup open, the stock editor routes Esc to dismissal rather
        // than to the abort handler, so forwarding is safe and both effects
        // land in this one keystroke. It bypasses the app-action layer: no
        // Esc of ours may ever reach an abort handler.
        this.forwardToStockEditor(data);
      }
      this.switchTo(NORMAL);
      return;
    }

    if (this.modeName === NORMAL) {
      const action = routeNormal(data, modeByEntryKey);
      if (action.kind === "enter") {
        this.switchTo(action.mode);
      } else if (action.kind === "passthrough") {
        this.passthroughNormal(data);
      }
      return;
    }

    const def = modeByName(this.modeName);
    if (def === undefined) {
      // The active mode left the registry mid-session: degrade to the hub
      // rather than crash the input loop, and re-route the keystroke there.
      this.modeName = NORMAL;
      this.syncScreen();
      this.syncMenu();
      this.handleInput(data);
      return;
    }
    def.handleInput(data, this.modeContext);
  }

  /**
   * The mode box and the input region, joined line by line: the box's three
   * rows sit left of the input box's last three rows, ending on its bottom
   * rule, and every other input row keeps its columns with a blank stand-in
   * for the box. Pi pins the editor to the bottom of the screen, so a growing
   * draft pushes the input's top edge up while its bottom rule stays put —
   * anchoring the box there keeps the label on the same screen row.
   * Autocomplete popup rows never move it: they float in the menu box, or
   * hang below the input where the active mode does not float them.
   *
   * The box is a fixed `BOX_WIDTH` columns wide, so the input region's width
   * and left edge never move as modes switch. Below `MIN_WIDTH` there is no
   * room for both, so the box is dropped and the input takes the full width —
   * an accepted degradation with no indicator.
   */
  render(width: number): string[] {
    this.frame++;
    const frame = this.renderFrame(width);
    // Pi draws a cursor cell after its hardware cursor marker — an inverse
    // cell before pi 1.10, a fake-cursor span since — and cmd mode an inverse
    // one, through the theme. Remove only that cell's styling, keeping its
    // grapheme and the marker (including IME placement). Other inverse text
    // and wrapped editors stay intact: the rest of the line keeps its
    // styling, so the cell is cut out rather than the line stripped.
    const out = this.inputActive
      ? frame.map((line) =>
          line
            .split(CURSOR_MARKER)
            .map((part, index) =>
              index === 0 ? part : part.replace(CURSOR_CELL, "$1$2"),
            )
            .join(CURSOR_MARKER),
        )
      : frame.map((line) => line.replaceAll(CURSOR_MARKER, ""));
    this.layout.height = out.length;
    return out;
  }

  private renderFrame(width: number): string[] {
    // Normal is built into the editor and never registered, so this is
    // undefined for it — as it is for a mode that left the registry.
    const def = modeByName(this.modeName);
    const theme = this.ctx.ui.theme;
    const { rows: region, offset } = this.renderInputRegion(def, width);
    if (def?.renderScreen !== undefined) {
      // The screen is an overlay of its own over the chat; `renderAbove`
      // stays unused beside it.
      this.layout.inputTop = offset;
      return region;
    }
    const above = (def?.renderAbove?.(width, theme) ?? []).map((line) =>
      truncateToWidth(line, Math.max(0, width), ""),
    );
    if (above.length > 0) above.push("");
    this.layout.inputTop = above.length + offset;
    return [...above, ...region];
  }

  /**
   * Rows the screen overlay covers: everything above pi's dock and this
   * editor's frame, the chat included. Read while the compositor runs, after
   * this frame's `render()` has recorded the editor's height.
   */
  private screenHeight(): number {
    const { above, below } = this.dockRows();
    return this.tui.terminal.rows - above - this.layout.height - below;
  }

  /** The active mode's screen rows, fitted to the screen overlay's height. */
  private renderScreen(width: number): string[] {
    const def = modeByName(this.modeName);
    const height = this.screenHeight();
    if (def?.renderScreen === undefined || height <= 0) {
      return [];
    }
    return fitScreen(
      def.renderScreen(width, height, this.ctx.ui.theme),
      width,
      height,
    );
  }

  /**
   * The input region with the mode box beside it, plus how many rows a
   * short input moved down to meet the box (the menu placement tracks it).
   */
  private renderInputRegion(
    def: ModeDefinition | undefined,
    width: number,
  ): { rows: string[]; offset: number } {
    const boxWidth = width < MIN_WIDTH ? 0 : BOX_WIDTH;
    const inputWidth = boxWidth === 0 ? width : width - boxWidth - 1;
    this.layout.inputLeft = boxWidth === 0 ? 0 : boxWidth + 1;
    this.layout.inputWidth = inputWidth;
    // The input region is a full box, so its content is two columns narrower.
    const innerWidth = Math.max(0, inputWidth - 2);
    const padding = Math.min(
      this.inputPadding,
      Math.max(0, Math.floor((innerWidth - 1) / 2)),
    );

    this.popupRows = [];
    const surface = def?.render;
    const { rows: input, anchor } =
      surface !== undefined
        ? this.chromeAround(
            surface(innerWidth - padding * 2, this.ctx.ui.theme),
            innerWidth,
            padding,
          )
        : this.boxAround(
            this.base !== undefined
              ? this.base.render(innerWidth)
              : super.render(innerWidth),
            floatsPopup(def),
          );

    if (boxWidth === 0) {
      // Never hand back `input` itself: a wrapped editor may hand back an
      // array it keeps and reuses, so the output is always a fresh array.
      return { rows: [...input], offset: 0 };
    }

    const box = this.modeBox(this.modeColor);
    const blank = " ".repeat(BOX_WIDTH);
    // An input shorter than the box moves down so the box's last row still
    // meets the anchor; the menu placement tracks the same offset.
    const offset = Math.max(0, box.length - 1 - anchor);
    const boxTop = anchor + offset - (box.length - 1);
    const rows = Math.max(input.length + offset, boxTop + box.length);
    const out: string[] = [];
    for (let i = 0; i < rows; i++) {
      const left = box[i - boxTop] ?? blank;
      const right = input[i - offset];
      out.push(right === undefined ? left : `${left} ${right}`);
    }
    return { rows: out, offset };
  }

  /**
   * The three rows of the fixed-width bordered box holding the uppercased mode
   * name. A mode that carries a color — normal, though built-in and
   * definition-less, counts as "success" — renders the whole box in that
   * color: border glyphs and label alike through `theme.fg`, no inverse fill
   * (a filled block loses the borders; a middle-row chip leaves the border
   * rows reading as unfilled background — the tinted outline keeps both).
   * Colorless registered modes keep the `borderColor` chrome with plain dim
   * text. Every row is built raw — clipped, centered, padded — and only then
   * colored, so no escape sequence disturbs the geometry.
   */
  private modeBox(color: Ink | undefined): string[] {
    const cellWidth = BOX_WIDTH - 2;
    // `truncateToWidth` closes a real clip with a `\x1b[0m`, which would end the
    // tinted span mid-row and leave the padding past the clip uncolored. The
    // cell has to be raw before it is colored, so the reset comes straight back
    // off; a mode name is plain text, so this strips nothing else.
    const clipped = stripTerminalSequences(
      truncateToWidth(this.modeName.toUpperCase(), BOX_WIDTH - 4, ""),
    );
    const labelWidth = visibleWidth(clipped);
    const leftPad = Math.floor((cellWidth - labelWidth) / 2);
    const cell = `${" ".repeat(leftPad)}${clipped}${" ".repeat(cellWidth - labelWidth - leftPad)}`;
    const rule = "─".repeat(cellWidth);
    const theme = this.ctx.ui.theme;
    if (color !== undefined) {
      const tint = (text: string) => paint(theme, color, text);
      return [tint(`╭${rule}╮`), tint(`│${cell}│`), tint(`╰${rule}╯`)];
    }
    const pipe = this.borderColor("│");
    return [
      this.borderColor(`╭${rule}╮`),
      `${pipe}${theme.fg("dim", cell)}${pipe}`,
      this.borderColor(`╰${rule}╯`),
    ];
  }

  /**
   * Wrap the stock body's rows into a full box: the top and bottom rules gain
   * corners and content rows gain side gutters. Autocomplete popup rows — every
   * row after the bottom rule — leave the region for `popupRows` when
   * `liftPopup` is set; otherwise they stay outside the box, indented by one
   * column so their text lines up with the box's content column. Rules retain
   * scroll indicators while taking the active input color, or the editor
   * theme's muted border when inactive.
   *
   * A wrapped base whose output does not start with a rule row, or holds no
   * second one, is emitted unmodified, popup included — up to two columns
   * narrower than the region, an accepted degradation rather than a throw.
   */
  private boxAround(rows: readonly string[], liftPopup: boolean): InputRegion {
    const top = rows[0];
    if (top === undefined || !isRuleRow(top)) {
      return { rows: [...rows], anchor: rows.length - 1 };
    }
    const bottom = rows.findIndex((row, index) => index > 0 && isRuleRow(row));
    if (bottom === -1) {
      return { rows: [...rows], anchor: rows.length - 1 };
    }
    const rule = (line: string) =>
      this.inputBorder(stripTerminalSequences(line));
    const pipe = this.inputBorder("│");
    const out = [
      `${this.inputBorder("╭")}${rule(top)}${this.inputBorder("╮")}`,
    ];
    for (let i = 1; i < bottom; i++) {
      out.push(`${pipe}${rows[i]}${pipe}`);
    }
    out.push(
      `${this.inputBorder("╰")}${rule(rows[bottom] ?? "")}${this.inputBorder("╯")}`,
    );
    if (liftPopup) {
      this.popupRows = rows.slice(bottom + 1);
      return { rows: out, anchor: bottom };
    }
    for (let i = bottom + 1; i < rows.length; i++) {
      out.push(` ${rows[i]}`);
    }
    return { rows: out, anchor: bottom };
  }

  private get modeColor(): Ink | undefined {
    if (this.modeName === NORMAL) return "success";
    const color = modeByName(this.modeName)?.color;
    return color === undefined
      ? undefined
      : themeColor(this.ctx.ui.theme, color);
  }

  /**
   * A focused registered mode's color tints the input box and a surface's
   * chrome alike, text input or not, so the box reads as that mode's. Normal
   * mode and an unfocused editor keep pi's own border colors.
   */
  private inputBorder(text: string): string {
    const color =
      this.focused && this.modeName !== NORMAL ? this.modeColor : undefined;
    if (color !== undefined) return paint(this.ctx.ui.theme, color, text);
    return this.inputActive
      ? this.borderColor(text)
      : this.editorTheme.borderColor(text);
  }

  /** The same bordered box, around a mode surface's content lines. */
  private chromeAround(
    content: string[],
    innerWidth: number,
    padding: number,
  ): InputRegion {
    const rule = "─".repeat(innerWidth);
    const pipe = this.inputBorder("│");
    const gutter = " ".repeat(padding);
    const contentWidth = innerWidth - padding * 2;
    const body = content.map(
      (line) =>
        `${pipe}${gutter}${truncateToWidth(line, contentWidth, "", true)}${gutter}${pipe}`,
    );
    const rows = [
      this.inputBorder(`╭${rule}╮`),
      ...body,
      this.inputBorder(`╰${rule}╯`),
    ];
    return { rows, anchor: rows.length - 1 };
  }

  /**
   * The screen row of this editor's first line, computed once per frame from
   * the public component tree: the TUI child holding this editor (pi's editor
   * container), what is rendered after it (widgets below, the footer), and
   * in regular mode what is rendered before it. Their `render` is pure and
   * their leaves cache by width, so re-rendering them out of band costs the
   * frame nothing it has not already paid.
   */
  private placeMenu(): { frame: number; editorTop: number } {
    if (this.placement?.frame !== this.frame) {
      this.placement = {
        frame: this.frame,
        editorTop: this.editorTop() + this.layout.inputTop,
      };
    }
    return this.placement;
  }

  private editorTop(): number {
    const rows = this.tui.terminal.rows;
    const { above, below, transcript, found } = this.dockRows();
    const fromBottom = this.layout.height + below;
    if (!found || this.tui.mode === "fullscreen") {
      // In fullscreen the dock is pinned to the bottom by pi's layout root.
      return rows - fromBottom;
    }
    // Regular mode writes the frame from the top of the screen until the
    // transcript fills it; from then on the bottom rows are the viewport.
    const chat =
      transcript === undefined
        ? 0
        : transcript.render(this.tui.terminal.columns).length;
    return above + chat + fromBottom >= rows ? rows - fromBottom : above + chat;
  }

  /**
   * Pi's dock measured once per frame from the public component tree: pi's
   * tree is `[transcript, pendingMessages, status, widgetAbove,
   * editorContainer, widgetBelow, footer]`, so `above` is everything from
   * the second child up to this editor (siblings inside its own container
   * included) and `below` everything after it. The first child is the
   * transcript, which is returned unrendered. Their `render` is pure and
   * their leaves cache by width, so re-rendering them out of band costs the
   * frame nothing it has not already paid. When the editor is not among the
   * children — another extension wrapped it in a component of its own — the
   * two footer rows below are guessed, which holds in fullscreen mode and in
   * a filled regular-mode screen.
   */
  private dockRows(): Dock {
    if (this.dock?.frame !== this.frame) {
      this.dock = { frame: this.frame, value: this.measureDock() };
    }
    return this.dock.value;
  }

  private measureDock(): Dock {
    const width = this.tui.terminal.columns;
    const children = this.tui.children;
    const index = children.findIndex(
      (child) => isContainer(child) && child.children.includes(this),
    );
    const held = children[index];
    if (held === undefined || !isContainer(held)) {
      return { above: 0, below: 2, transcript: undefined, found: false };
    }
    const mine = held.children.indexOf(this);
    const heightOf = (list: Component[]) =>
      list.reduce(
        (total, component) => total + component.render(width).length,
        0,
      );
    return {
      above:
        heightOf(children.slice(1, index)) +
        heightOf(held.children.slice(0, mine)),
      below:
        heightOf(held.children.slice(mine + 1)) +
        heightOf(children.slice(index + 1)),
      transcript: index > 0 ? children[0] : undefined,
      found: true,
    };
  }

  /**
   * The floating menu: a bordered box in the input's chrome holding a window
   * of the active mode's rows, the window following the selection and capped
   * by pi's popup size and by the room above the editor. Rows are styled with
   * the select-list functions pi's own popup uses.
   */
  private renderMenu(width: number): string[] {
    const def = modeByName(this.modeName);
    if (def?.menu === undefined) {
      return this.renderPopup(def, width);
    }
    const menu = def.menu();
    if (menu === undefined || menu.items.length === 0) {
      return [];
    }
    const border = this.menuBorder(def);
    const inner = width - 2;
    // The box's two rules take rows of their own from the room above.
    const room = this.placeMenu().editorTop - 2;
    const visible = Math.min(menu.items.length, this.menuMaxVisible, room);
    if (visible <= 0 || inner < MENU_PREFIX_WIDTH + 1) {
      return [];
    }
    const { items, selected } = menu;
    const start =
      selected < 0
        ? 0
        : Math.max(
            0,
            Math.min(
              selected - Math.floor(visible / 2),
              items.length - visible,
            ),
          );
    const end = start + visible;

    const labelRoom = inner - MENU_PREFIX_WIDTH;
    const widest = Math.max(...items.map((item) => visibleWidth(item.label)));
    const described = items.some((item) => item.description !== undefined);
    // Leave descriptions at least half the row while any item carries one.
    const labelWidth = Math.max(
      1,
      Math.min(widest, described ? Math.floor(labelRoom / 2) : labelRoom),
    );
    const descriptionWidth = labelRoom - labelWidth - MENU_COLUMN_GAP;

    const pipe = border("│");
    const rows = [border(`╭${menuRule("↑", start, inner)}╮`)];
    for (let i = start; i < end; i++) {
      const item = items[i];
      if (item === undefined) {
        continue;
      }
      const row = this.menuRow(
        item,
        i === selected,
        labelWidth,
        descriptionWidth,
      );
      const pad = " ".repeat(Math.max(0, inner - visibleWidth(row)));
      rows.push(`${pipe}${row}${pad}${pipe}`);
    }
    rows.push(border(`╰${menuRule("↓", items.length - end, inner)}╯`));
    return rows;
  }

  /**
   * The box follows the mode box: a mode's color tints the border, so the
   * menu reads as that mode's, and stands out from the input below it.
   */
  private menuBorder(
    def: ModeDefinition | undefined,
  ): (text: string) => string {
    const theme = this.ctx.ui.theme;
    const color = def?.color;
    if (color === undefined) return this.borderColor;
    const ink = themeColor(theme, color);
    return (text: string) => paint(theme, ink, text);
  }

  /**
   * The same box around the stock popup's lifted rows, which pi has already
   * styled, windowed, and padded to the input's content width. With less room
   * than rows, the window kept is the one around pi's selected row.
   */
  private renderPopup(
    def: ModeDefinition | undefined,
    width: number,
  ): string[] {
    if (this.popupRows.length === 0) {
      return [];
    }
    const { items, above, below } = readPopup(
      this.popupRows,
      this.menuMaxVisible,
    );
    const inner = width - 2;
    const room = this.placeMenu().editorTop - 2;
    const visible = Math.min(items.length, room);
    if (visible <= 0 || inner < MENU_PREFIX_WIDTH + 1) {
      return [];
    }
    const selected = items.findIndex(isSelectedPopupRow);
    const start =
      selected < 0
        ? 0
        : Math.max(
            0,
            Math.min(
              selected - Math.floor(visible / 2),
              items.length - visible,
            ),
          );
    const end = start + visible;

    const border = this.menuBorder(def);
    const pipe = border("│");
    const rows = [border(`╭${menuRule("↑", above + start, inner)}╮`)];
    for (const item of items.slice(start, end)) {
      const row = truncateToWidth(item, inner, "");
      const pad = " ".repeat(Math.max(0, inner - visibleWidth(row)));
      rows.push(`${pipe}${row}${pad}${pipe}`);
    }
    rows.push(border(`╰${menuRule("↓", below + items.length - end, inner)}╯`));
    return rows;
  }

  /** One menu row: prefix, label column, and the dimmed description. */
  private menuRow(
    item: ModeMenuItem,
    selected: boolean,
    labelWidth: number,
    descriptionWidth: number,
  ): string {
    const list = this.editorTheme.selectList;
    const label = truncateToWidth(item.label, labelWidth, "");
    const labelPad = " ".repeat(Math.max(0, labelWidth - visibleWidth(label)));
    const description =
      item.description !== undefined &&
      descriptionWidth >= MIN_DESCRIPTION_WIDTH
        ? truncateToWidth(
            item.description.replace(/\s+/g, " ").trim(),
            descriptionWidth,
            "",
          )
        : "";
    const gap = description === "" ? "" : " ".repeat(MENU_COLUMN_GAP);
    if (selected) {
      return (
        list.selectedPrefix("→ ") +
        list.selectedText(`${label}${labelPad}${gap}${description}`)
      );
    }
    const dimmed =
      description === "" ? "" : list.description(gap + description);
    return `  ${label}${labelPad}${dimmed}`;
  }

  /**
   * Autocomplete belongs wherever the text is. Pi installs the provider on
   * this component, but a wrapped base owns the buffer the provider completes
   * and the popup Esc dismisses, so the whole autocomplete surface follows it.
   * Pi's popup size is recorded too: the floating menu is capped by it.
   */
  setAutocompleteProvider(provider: AutocompleteProvider): void {
    // Modes read the raw provider; the text surface gets it gated, so `/`
    // never pops the stock command menu in insert mode.
    this.provider = provider;
    const gated = gateSlashCommands(provider);
    if (this.base !== undefined) {
      this.base.setAutocompleteProvider?.(gated);
      return;
    }
    super.setAutocompleteProvider(gated);
  }

  setAutocompleteMaxVisible(maxVisible: number): void {
    this.menuMaxVisible = maxVisible;
    if (this.base !== undefined) {
      this.base.setAutocompleteMaxVisible?.(maxVisible);
      return;
    }
    super.setAutocompleteMaxVisible(maxVisible);
  }

  isShowingAutocomplete(): boolean {
    return this.base !== undefined
      ? showsAutocomplete(this.base)
      : super.isShowingAutocomplete();
  }

  getText(): string {
    return this.base !== undefined ? this.base.getText() : super.getText();
  }

  setText(text: string): void {
    if (this.base !== undefined) {
      this.base.setText(text);
      return;
    }
    super.setText(text);
  }

  /**
   * Pi reads the text it submits through `getExpandedText()` and writes file
   * mentions and pasted paths through `insertTextAtCursor()`
   * (`interactive-mode.js` lines 2348-2354, 3351, 3466), both on the component
   * the factory returned. `Editor` implements them, so without these overrides
   * a wrapped base would hold the text the user sees while pi read and wrote
   * this component's own empty buffer.
   */
  getExpandedText(): string {
    return this.base !== undefined
      ? (this.base.getExpandedText?.() ?? this.base.getText())
      : super.getExpandedText();
  }

  insertTextAtCursor(text: string): void {
    if (this.base !== undefined) {
      this.base.insertTextAtCursor?.(text);
      return;
    }
    super.insertTextAtCursor(text);
  }

  /**
   * Pi sets the horizontal padding on the component the factory returned, both
   * at setup and on every terminal resize (`interactive-mode.js` lines 1542,
   * 3897). The padding shapes the body being drawn, so with a wrapped base it
   * belongs to the base rather than to this outer shell, whose own body is
   * never rendered.
   */
  setPaddingX(padding: number): void {
    this.inputPadding = Math.max(MIN_INPUT_PADDING, Math.floor(padding));
    if (this.base !== undefined) {
      this.base.setPaddingX?.(this.inputPadding);
      return;
    }
    super.setPaddingX(this.inputPadding);
  }

  /** History follows the buffer it replays into, for the same reason. */
  addToHistory(text: string): void {
    if (this.base !== undefined) {
      this.base.addToHistory?.(text);
      return;
    }
    super.addToHistory(text);
  }
}

/**
 * The editor factory to install with `ctx.ui.setEditorComponent()`. Pass the
 * factory captured from `ctx.ui.getEditorComponent()` as `previous` so an
 * already-installed editor keeps providing the stock behavior insert mode
 * delegates to.
 */
export function modalEditorFactory(
  ctx: ExtensionContext,
  previous: EditorFactory | undefined,
): EditorFactory & { dispose(): void } {
  let editor: ModalEditor | undefined;
  // A replaced editor hands waiting picks to its successor; a disposed
  // factory means the session is ending, so they resolve as cancelled.
  const retire = (decline: boolean) => {
    if (editor) {
      editor.focused = false;
      editor.hideOverlays();
      detachPickHost(editor.pickHost, decline);
    }
  };
  const dispose = () => retire(true);
  const factory: EditorFactory = (tui, theme, keybindings) => {
    retire(false);
    editor = new ModalEditor(
      tui,
      theme,
      keybindings,
      ctx,
      previous?.(tui, theme, keybindings),
    );
    return editor;
  };
  return Object.assign(factory, { dispose });
}
