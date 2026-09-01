import {
  CustomEditor,
  type ExtensionContext,
  type KeybindingsManager,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteProvider,
  type EditorComponent,
  type EditorTheme,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { modeByEntryKey, modeByName } from "./registry.ts";
import { routeNormal } from "./router.ts";
import type { ModeContext, ModeDefinition } from "./types.ts";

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

/** Columns the input region keeps for itself; the mode box shrinks first. */
const MIN_INPUT_WIDTH = 20;

/** Below this the box is dropped entirely: 5-column box + gap + input. */
const MIN_WIDTH = MIN_INPUT_WIDTH + 6;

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

/** Insert mode: the stock editor, reached from normal with `i`. */
export function createInsertMode(): ModeDefinition {
  return {
    name: "insert",
    entryKey: "i",
    color: "accent",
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
 * extensions may register modes before or after this component exists.
 */
class ModalEditor extends CustomEditor {
  private modeName = NORMAL;
  /** `CustomEditor.keybindings` is TS-private, so keep our own reference. */
  private readonly kb: KeybindingsManager;
  private readonly ctx: ExtensionContext;
  /** A previously installed editor; when present it supplies stock behavior. */
  private readonly base: EditorComponent | undefined;
  private readonly modeContext: ModeContext;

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
    this.base = base;
    this.modeContext = {
      ctx,
      switchTo: (name) => this.switchTo(name),
      passthrough: (data) => this.passthroughInput(data),
      requestRender: () => this.tui.requestRender(),
    };
    if (base !== undefined) {
      // `Editor` declares onSubmit/onChange/borderColor as instance fields, so
      // the properties created during super() shadow any prototype accessor.
      // Redefining them here lets the app's later assignments land on the base.
      this.forwardProperty("onSubmit", base);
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
  }

  /** Make `this[key]` an alias of `base[key]`, for reads and writes alike. */
  private forwardProperty<K extends "onSubmit" | "onChange" | "borderColor">(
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

  private switchTo(name: string): void {
    if (name === NORMAL) {
      this.modeName = NORMAL;
      this.tui.requestRender();
      return;
    }
    const def = modeByName(name);
    if (def === undefined) {
      throw new Error(`unknown mode "${name}"`);
    }
    this.modeName = name;
    def.onEnter?.(this.modeContext);
    this.tui.requestRender();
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
    // the keystroke: Esc always pops to normal, and never aborts.
    if (this.kb.matches(data, "app.interrupt")) {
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
        this.passthroughInput(data);
      }
      return;
    }

    const def = modeByName(this.modeName);
    if (def === undefined) {
      // The active mode left the registry mid-session: degrade to the hub
      // rather than crash the input loop, and re-route the keystroke there.
      this.modeName = NORMAL;
      this.handleInput(data);
      return;
    }
    def.handleInput(data, this.modeContext);
  }

  /**
   * The mode box and the input region, joined line by line: the box's three
   * rows sit left of the first three input rows, and every input row past them
   * keeps its columns with a blank stand-in for the box.
   *
   * Below `MIN_WIDTH` there is no room for both, so the box is dropped and the
   * input takes the full width — an accepted degradation with no indicator.
   */
  render(width: number): string[] {
    // Normal is built into the editor and never registered, so this is
    // undefined for it — as it is for a mode that left the registry.
    const def = modeByName(this.modeName);
    const name = this.modeName.toUpperCase();
    // The box shrinks before the input region does, and vanishes below that.
    const boxWidth =
      width < MIN_WIDTH
        ? 0
        : Math.min(visibleWidth(name) + 4, width - MIN_INPUT_WIDTH - 1);
    const inputWidth = boxWidth === 0 ? width : width - boxWidth - 1;

    const surface = def?.render;
    const input =
      surface !== undefined
        ? this.chromeAround(surface(inputWidth, this.ctx.ui.theme), inputWidth)
        : this.base !== undefined
          ? this.base.render(inputWidth)
          : super.render(inputWidth);

    if (boxWidth === 0) {
      return input;
    }

    const box = this.modeBox(name, def?.color, boxWidth);
    const blank = " ".repeat(boxWidth);
    const rows = Math.max(box.length, input.length);
    // Never write into `input`: a wrapped editor may hand back an array it
    // keeps and reuses, so the joined output is always a fresh array.
    const out: string[] = [];
    for (let i = 0; i < rows; i++) {
      const left = box[i] ?? blank;
      const right = input[i];
      out.push(right === undefined ? left : `${left} ${right}`);
    }
    return out;
  }

  /**
   * The three rows of the bordered box holding the uppercased mode name. The
   * label is clipped and padded to the raw width the box was sized for, and
   * only then colored, so no escape sequence disturbs the geometry.
   */
  private modeBox(
    name: string,
    color: ThemeColor | undefined,
    boxWidth: number,
  ): string[] {
    const label = truncateToWidth(name, boxWidth - 4, "", true);
    const rule = "─".repeat(boxWidth - 2);
    const pipe = this.borderColor("│");
    return [
      this.borderColor(`╭${rule}╮`),
      `${pipe} ${this.ctx.ui.theme.fg(color ?? "dim", label)} ${pipe}`,
      this.borderColor(`╰${rule}╯`),
    ];
  }

  /** Editor-style chrome around a mode surface's content lines. */
  private chromeAround(content: string[], inputWidth: number): string[] {
    const rule = this.borderColor("─".repeat(inputWidth));
    const body = content.map((line) =>
      truncateToWidth(line, inputWidth, "", true),
    );
    return [rule, ...body, rule];
  }

  /**
   * Autocomplete belongs wherever the text is. Pi installs the provider on
   * this component, but a wrapped base owns the buffer the provider completes
   * and the popup Esc dismisses, so the whole autocomplete surface follows it.
   */
  setAutocompleteProvider(provider: AutocompleteProvider): void {
    if (this.base !== undefined) {
      this.base.setAutocompleteProvider?.(provider);
      return;
    }
    super.setAutocompleteProvider(provider);
  }

  setAutocompleteMaxVisible(maxVisible: number): void {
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
    if (this.base !== undefined) {
      this.base.setPaddingX?.(padding);
      return;
    }
    super.setPaddingX(padding);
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
): EditorFactory {
  return (tui, theme, keybindings) =>
    new ModalEditor(
      tui,
      theme,
      keybindings,
      ctx,
      previous?.(tui, theme, keybindings),
    );
}
