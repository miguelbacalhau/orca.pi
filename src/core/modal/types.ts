import type {
  ExtensionContext,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

/**
 * What a mode is handed on every keypress: the session context plus the
 * operations only the editor can perform on a mode's behalf.
 */
export interface ModeContext {
  ctx: ExtensionContext;
  /** Switch to a registered mode by name; throws on unknown name. */
  switchTo(name: string): void;
  /** Forward `data` to the stock editor path (base ?? super chain). */
  passthrough(data: string): void;
  requestRender(): void;
  /**
   * Hand `text` to pi's submit handler, past the insert-mode gate that
   * refuses `/` and `!` lines there. The editor preserves the insert draft
   * around the call: pi empties the buffer on its way through, and the draft
   * is put back once pi's promise settles, unless a newer draft was typed in
   * the meantime.
   */
  submit(text: string): void;
  /** The autocomplete provider pi installed, undefined until it has. */
  readonly autocomplete: AutocompleteProvider | undefined;
}

/** One row of a mode's floating menu. */
export interface ModeMenuItem {
  label: string;
  description?: string;
}

/** What a mode floats above the input: rows plus the selected index (-1 for none). */
export interface ModeMenu {
  items: ModeMenuItem[];
  selected: number;
}

/** A mode as registered by the substrate itself or by a sibling module. */
export interface ModeDefinition {
  /** Unique lowercase id; the indicator renders it uppercased. */
  name: string;
  /** Single printable char that enters this mode from normal mode. */
  entryKey?: string;
  /** This mode accepts text in the input; enables a blinking caret when focused. */
  textInput?: boolean;
  /** Semantic theme color for the mode-box label (e.g. "accent", "error").
   *  Omitted → the label renders dim. Never a literal ANSI code. */
  color?: ThemeColor;
  onEnter?(mode: ModeContext): void;
  /** Called before leaving this mode, including a fresh entry into itself. */
  onExit?(mode: ModeContext): void;
  /** Return true to consume Escape; otherwise the editor returns to normal. */
  onEscape?(mode: ModeContext): boolean;
  handleInput(data: string, mode: ModeContext): void;
  /** Content lines drawn inside the editor-style chrome to the right of the
   *  mode box; `width` is the usable content width inside that chrome, and
   *  longer lines are truncated by the editor. Place pi-tui's CURSOR_MARKER
   *  before the cursor cell for a blinking block when textInput is active and
   *  focused. Omit to render the stock editor buffer as the content. */
  render?(width: number, theme: Theme): string[];
  /** Full-width content above the input, outside its chrome. The input remains
   *  visible; omit render to keep the stock editor and its current draft. */
  renderAbove?(width: number, theme: Theme): string[];
  /**
   * Rows to float above the input while this mode is active, drawn by the
   * editor as a bordered box aligned with the input region, over the
   * transcript rather than in the layout. Called on every frame; undefined or
   * no items draws nothing.
   */
  menu?(): ModeMenu | undefined;
}

/** A `:`-prefixed command line entry, dispatched by name from cmd mode. */
export interface CommandDefinition {
  /** Command name without the ":" prefix. */
  name: string;
  description?: string;
  execute(args: string, ctx: ExtensionContext): void | Promise<void>;
}
