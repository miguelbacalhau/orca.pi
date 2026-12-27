import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import type { ModeColor } from "../theme/api.ts";
import type { KeyGroup } from "./keys.ts";
import type { Target } from "./room.ts";
import type { Scroll } from "./scroll.ts";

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
   * The conversation the input talks to: take it at the key press, and hand it
   * the line once there is one. In the hub that is pi's submit handler, past
   * the insert-mode gate that refuses `/` and `!` lines there. The editor
   * preserves the insert draft around the call: pi empties the buffer on its
   * way through, and the draft is put back once pi's promise settles, unless a
   * newer draft was typed in the meantime.
   */
  readonly target: Target;
  /** What completes here: the room's, else what pi installed, undefined until it has. */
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

/** A cell of a screen, from 0 at its top left. */
export interface Cell {
  x: number;
  y: number;
}

/** Scrolls a screen, by the wheel what is `at` the pointer. */
export type Scroller = (by: Scroll, at?: Cell) => void;

/** A mode as registered by the substrate itself or by a sibling module. */
export interface ModeDefinition {
  /** Unique lowercase id; the indicator renders it uppercased. */
  name: string;
  /** What the indicator renders instead, for a name its box cannot center. */
  label?: string;
  /**
   * Single printable char that enters this mode from normal mode. Where the
   * mode draws a screen (`renderScreen`) it is a view, and the char enters
   * it from every other view too: there it never reaches `handleInput`, so
   * no view has a view's entry key for anything else.
   */
  entryKey?: string;
  /** It works in a room too (`room.ts`): it acts on the conversation the input
   *  talks to. Any other mode is about the hub, and refused in a room. */
  inRoom?: boolean;
  /** This mode accepts text in the input; enables a blinking caret when focused. */
  textInput?: boolean;
  /**
   * The mode edits the draft as insert does (`createInsertMode`), and this goes
   * under each message sent from it. Insert's own is empty.
   */
  note?: string;
  /** Semantic theme color for the mode-box label (e.g. "accent", "error"),
   *  or a key of the mode's own with a fallback. Omitted → the label renders
   *  dim. Never a literal ANSI code. */
  color?: ModeColor;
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
   * A full-height screen, drawn as an overlay over pi's chat that fills every
   * row above pi's dock and the input. `height` is what the terminal has left
   * once pi's own dock (pending messages, status, widgets, footer) and the
   * editor's frame are taken out, recomputed every frame; the editor pads with
   * blank rows or clips to it and truncates each row to `width`. Takes
   * precedence over `renderAbove`, which is then never called.
   */
  renderScreen?(width: number, height: number, theme: Theme): string[];
  /**
   * What scrolls the screen that is up, undefined when it does not scroll.
   * While there is one it gets the wheel, with the cell it was over, and Pi's
   * keys for its chat (`tui.altScreen.*`), which `handleInput` then does not;
   * the chat beneath never scrolls. A frame is drawn after each call.
   */
  scroller?(): Scroller | undefined;
  /**
   * Rows to float above the input while this mode is active, drawn by the
   * editor as a bordered box aligned with the input region, over the
   * transcript rather than in the layout. Called on every frame; undefined or
   * no items draws nothing.
   */
  menu?(): ModeMenu | undefined;
}

/** The verbs a command-line command recognizes after its name, for the cmd-line renderer. */
export interface VerbTable {
  /** Every word the command dispatches as a verb, exact: its own verbs in declaration order, then `help`. */
  readonly names: readonly string[];
  /** Whether `word`, first after the name, is an argument the verb follows rather than the verb itself (`/git pr`'s `#123`). Absent: the verb is always the first word. Never called with no word. */
  leadingArgument?(word: string): boolean;
  /**
   * By verb: the table of a verb that is a command of its own, whose verb is
   * the word after it (`/git worktree switch`). Absent: one level.
   */
  readonly under?: Readonly<Record<string, VerbTable>>;
}

/** A command only the command line knows, dispatched by name from cmd mode. */
export interface CommandDefinition {
  /** Command name without the "/". */
  name: string;
  description?: string;
  /**
   * The verb table the renderer highlights against, read synchronously on
   * every frame. A method rather than a field so an alias can read the live
   * table from its anchor. Commands without verbs omit it.
   */
  verbs?(): VerbTable | undefined;
  /**
   * It heeds the room the user is in; any other command is refused in one.
   * One that is for rooms `only` is not listed in the hub.
   */
  inRoom?: boolean | "only";
  /**
   * `target` is the conversation the line was typed in. What the command sends
   * goes there: a module of another extension has no other way to know it.
   */
  execute(
    args: string,
    ctx: ExtensionContext,
    target: Target,
  ): void | Promise<void>;
}

/**
 * One view of a screen mode: the root view or a detail pushed from it. Only
 * the input handler and the renderer are required; the hooks fire as the
 * screen enters and leaves the stack.
 */
export interface Screen {
  onEnter?(mode: ModeContext): void;
  onExit?(mode: ModeContext): void;
  /** Return true to keep the screen (it cleared a cursor, say); otherwise
   *  the stack pops it, or the editor leaves the mode from the root. */
  onEscape?(mode: ModeContext): boolean;
  handleInput(data: string, mode: ModeContext): void;
  render(width: number, height: number, theme: Theme): string[];
  /**
   * What this screen drew is on screen no more, so a key that comes before
   * its next frame acts on nothing: another screen was put over it, or the
   * one over it was just taken away and it has not drawn since.
   */
  onCover?(): void;
  /** See `ModeDefinition.scroller`; a screen without it does not scroll. */
  scroll?: Scroller;
  /**
   * The keys the screen has now, beside those of every screen: what `?`
   * shows. A screen without it has no `?`.
   */
  keys?(): readonly KeyGroup[];
}

/** The screens of a screen mode, root first; the top one is drawn and keyed. */
/**
 * What the last frame of a screen offered: each of its keys that did
 * something then, with what it was said to do.
 */
export type Offered = ReadonlyMap<string, string>;

export interface ScreenStack {
  readonly current: Screen;
  readonly depth: number;
  /**
   * What the frame on screen offered (`runKey` takes it): empty while the
   * screen that is up has drawn nothing since it came up.
   */
  readonly offered: Offered;
  /** Pushes a detail and calls its `onEnter`. */
  push(screen: Screen, mode: ModeContext): void;
  /**
   * Pops the top detail, calling its `onExit`, and the `onCover` of the
   * screen under it, whose last frame is not the one on screen; false at
   * the root.
   */
  pop(mode: ModeContext): boolean;
  /** Unwinds every screen, `onExit` top-down, and enters a fresh root. */
  reset(mode: ModeContext): void;
}
