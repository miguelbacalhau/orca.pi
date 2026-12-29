import { AsyncLocalStorage } from "node:async_hooks";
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
  Editor,
  type EditorComponent,
  type EditorTheme,
  type OverlayHandle,
  type OverlayOptions,
  sliceByColumn,
  stripTerminalSequences,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { askedNow, sentWith } from "../answers/api.ts";
import { joinRows } from "../chat/api.ts";
import { beginQuit } from "../execution/api.ts";
import { errorMessage } from "../notice/api.ts";
import { type Ink, ONE_DARK, paint, themeColor } from "../theme/api.ts";
import { withNote, withoutNotes } from "./note.ts";
import {
  attachPickHost,
  detachPickHost,
  GUARD_MS,
  guardPick,
  PICK,
  type PickHost,
  pickTakesKeys,
  syncPicks,
} from "./pick.ts";
import { isView, modeByEntryKey, modeByName } from "./registry.ts";
import {
  attachRoomHost,
  currentRoom,
  detachRoomHost,
  giveBack,
  inFront,
  inRoom,
  keyPressed,
  leaveRoom,
  onRoomChange,
  type Room,
  remember,
  targetOf,
} from "./room.ts";
import { pastedCommand, pasteOf, routeNormal } from "./router.ts";
import { SCROLL_KEYS, type Scroll, scrollRows } from "./scroll.ts";
import {
  type Area,
  type Confined,
  confine,
  type Drawn,
  drawnOf,
  typedIn,
} from "./selection.ts";
import type { ModeContext, ModeDefinition, ModeMenuItem } from "./types.ts";
import {
  beside,
  hubPresents,
  onViewerChange,
  type Presentation,
  type Presents,
  split,
  standsBeside,
  Viewer,
} from "./viewer.ts";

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
/** The command line, which a pasted `/` line opens. */
const CMD = "cmd";

/** The keys of normal mode that scroll the document beside the chat, while one is up. */
const VIEWER_KEYS: Readonly<Record<string, Scroll>> = {
  j: { rows: 1 },
  k: { rows: -1 },
  J: { pages: 0.5 },
  K: { pages: -0.5 },
};
/** What the document's second row says of them. */
const VIEWER_HINT = "normal: j/k, esc closes";
/** Why a document that was asked for is not drawn. */
const NO_ROOM =
  "There is no room beside the chat here: the panel needs a terminal of 125 columns and Pi's fullscreen mode";

/** Fixed outer box width: longest built-in name (NORMAL/INSERT = 6) + 4. */
const BOX_WIDTH = 10;
/** How many columns the box has for a mode's name or `label`. */
export const MODE_LABEL_WIDTH = BOX_WIDTH - 2;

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
  /** How many rows of text it has, from its second row on; none: it is no box of ours. */
  text?: number;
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

const guarded = Symbol.for("orca.pi/guarded-terminal");
/**
 * Pi stops its terminal while another program has it, and tells no extension
 * when it starts it again: only then can the user read what was asked.
 */
function guardAtStart(terminal: TUI["terminal"]): void {
  const marked = terminal as typeof terminal & { [guarded]?: true };
  if (marked[guarded] || typeof terminal.start !== "function") return;
  marked[guarded] = true;
  const { start } = terminal;
  terminal.start = (...args) => {
    guardPick();
    start.apply(terminal, args);
  };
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

/** `text` as it is sent, with `note` if it is a message. */
const noted = (text: string, note: string | undefined): string =>
  note && text.trim() !== "" && !isCommandLine(text)
    ? withNote(text, note)
    : text;

/** The normal-mode keys for a refused line: the line as typed, `/reload` or `!ls`. */
function cmdHint(text: string): string {
  return text.trim();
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
  /** The blank ones among them, at the top: see `padding`. */
  pad: number;
}

/** A draft and what edits it: Pi's own for the hub, one more for each room. */
type Surface = Pick<
  Editor,
  | "handleInput"
  | "render"
  | "getText"
  | "setText"
  | "getExpandedText"
  | "getCursor"
  | "insertTextAtCursor"
  | "isShowingAutocomplete"
>;

/** The conversation something was started in: no room is the hub's. */
interface Origin {
  draft: Surface;
  room?: Room;
  /** What the mode the key was pressed in puts under what it sends. */
  note?: string;
  /** The question its chat showed then: what is sent goes with no other. */
  question?: string;
}

/**
 * Whether a key that sends only took the completion open in `draft`. Pi asks
 * that of its own editor alone, of which it is a protected method.
 */
const completes = (draft: object): boolean =>
  (
    draft as { confirmAutocomplete?(): "none" | "applied" | "submit" }
  ).confirmAutocomplete?.() === "applied";

/** How long a room's paste holds off a reload; Pi does not say that it ended. */
const PASTE_MS = 5000;
/** Pi's: a second Ctrl+C within this time quits. */
const DOUBLE_MS = 500;

/** Insert, reached from normal with `i`. */
const INSERT = {
  name: "insert",
  entryKey: "i",
  // Blue, else pi's link blue: pi's own accent is violet in its built-in
  // themes, orca's color.
  color: { hue: ONE_DARK.blue, fallback: "mdLink" },
  note: "",
} as const;

/** Insert mode: the stock editor. Another `spec` makes one that adds a note. */
export function createInsertMode(
  spec: Pick<ModeDefinition, "name" | "label" | "entryKey" | "color"> & {
    note: string;
  } = INSERT,
): ModeDefinition {
  return {
    ...spec,
    textInput: true,
    inRoom: true,
    handleInput(data, mode) {
      mode.passthrough(data);
    },
  };
}

/** Whether the mode named `name` edits the draft, as insert does. */
const inserts = (name: string | undefined): boolean =>
  name !== undefined && modeByName(name)?.note !== undefined;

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
  /** Kept: the context is stale once its session is over. */
  private readonly ui: ExtensionContext["ui"];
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
  /**
   * The question that waits, where, since when the frames draw it, if the
   * last one did, and whether they ever did for long enough to read (`see`).
   */
  private shown:
    | {
        room: Room | undefined;
        id: string;
        since: number | undefined;
        read: boolean;
      }
    | undefined;
  /** The document beside the chat, whatever it shows (`viewer.ts`). */
  private readonly viewer: Viewer;
  /**
   * Why the viewer is up in each conversation, by the room's id, "" for the
   * hub: a key asked for what it opens there, or that conversation offered
   * it, by its id. None: it is closed there.
   */
  private readonly viewing = new Map<
    string,
    { key: string; id: string } | { offer: string }
  >();
  /**
   * What the user closed in each conversation, by id: that opens by itself no
   * more. Whatever else is offered does, also after it was gone for a while,
   * as a question is that is asked again.
   */
  private readonly closed = new Map<string, Set<string>>();
  /** What each conversation offered when last asked, by id. */
  private readonly offers = new Map<string, string | undefined>();
  /** The width of the column this editor last asked Pi's layout for, and whether it got it. */
  private column: {
    panel: number | undefined;
    stands: boolean;
    /** The root that would not take it: asked again once Pi has another. */
    refused?: unknown;
  } = { panel: undefined, stands: false };
  /** Where a room's rows end and the document's begin, in the frame last drawn. */
  private joined: number | undefined;
  /**
   * The rows of a room that the screen last drew, how wide its chat, and
   * whose they are: the room, and the document beside its chat.
   */
  private roomDrawn:
    | { room: string; chat: number; height: number; document?: string }
    | undefined;
  /**
   * The text in the input's box as last drawn: its rows, the columns left
   * free on each side, whose conversation it is typed to, and the draft as
   * it was drawn, none for a mode's own line.
   */
  private inputText:
    | { rows: number; padding: number; place: string; draft?: Drawn }
    | undefined;
  /** Keeps a selection with the mouse to its area (`selection.ts`). */
  private readonly confined: Confined;
  private readonly unpresent: () => void;
  /** Bumped by every `render()`; the placement memo is keyed on it. */
  private frame = 0;
  private layout: EditorLayout = {
    inputTop: 0,
    inputLeft: 0,
    inputWidth: 0,
    height: 0,
    pad: 0,
  };
  private placement: { frame: number; editorTop: number } | undefined;
  private dock: { frame: number; value: Dock } | undefined;
  private previousHardwareCursor: boolean | undefined;
  private inputPadding = MIN_INPUT_PADDING;
  /** The mode a pick interrupted, which its end returns to. */
  private pickReturn: string | undefined;
  /** The hub's draft, which Pi reads and writes. */
  private readonly hub: Surface;
  /** The drafts of the rooms the user was in, by their id. */
  private readonly drafts = new Map<string, Editor>();
  /**
   * Where the key was pressed that Pi, its editor, another extension's or a
   * shortcut acts on. What comes of it, a line to submit, a text to insert or
   * an input made up for this editor, may come much later, when the user has
   * moved: it is for that conversation. What comes with none is the hub's.
   */
  private readonly pressed = new AsyncLocalStorage<Origin>();
  /** Until when each paste into a room may still come. */
  private readonly arriving = new Map<Origin, number>();
  /** Whether what comes next is from the terminal; undefined if none can tell. */
  private fromTerminal: boolean | undefined;
  /** While a key is handled that is not from there. */
  private madeUp = false;
  private readonly unhear: (() => void) | undefined;
  private lastClear = 0;
  private retired = false;
  /** While Pi is handed a line that is not the draft. */
  private submitting = false;
  /** While Pi reads the draft to queue it as a follow-up. */
  private queueing = false;
  private seen = false;
  /** Pi's container this editor was last in, where its dialogs go instead. */
  private slot: Component | undefined;
  private readonly unlisten: () => void;
  private readonly roomHost = {
    insert: (room: Room, text: string) => {
      const draft = this.draftOf(room);
      draft.setText(inFront(text, draft.getExpandedText()));
      this.tui.requestRender();
    },
    requestRender: () => this.tui.requestRender(),
    atRest: () => this.modeName === NORMAL,
    covered: () => this.suspended || !this.mounted(),
    // Pi has no function for it but in a command's context. This is no line of
    // the user's: Pi compares it whole, before it reads anything as a prompt.
    busy: () => this.busy(),
    reload: () => this.submitToPi("/reload"),
    quit: () => this.quit(),
    open: (name: string) => {
      const def = modeByName(name);
      if (def === undefined || this.retired) return false;
      // A dialog or another program has the screen: nothing would show.
      if (this.suspended || !this.mounted()) return false;
      if (this.modeName === name) return true;
      if (this.modeName === PICK) return false;
      if (currentRoom() && !def.inRoom) return false;
      // A line half typed in the command or shell line would be lost.
      if (!inserts(this.modeName) && this.typing) return false;
      this.switchTo(name);
      return true;
    },
  };
  /** How the pick queue switches this editor into pick mode and back. */
  readonly pickHost: PickHost = {
    open: () => {
      if (this.modeName === PICK) return true;
      // A line half typed in another mode would be lost: it comes after that.
      if (!inserts(this.modeName) && this.typing) return false;
      this.pickReturn = this.modeName;
      this.switchTo(PICK);
      return true;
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
    // Pi sends a follow-up itself, past `onSubmit`. It puts its handlers in this
    // map, which runs them once the key is one to send, in every mode.
    const { actionHandlers } = this;
    const set = actionHandlers.set.bind(actionHandlers);
    actionHandlers.set = (action, handler) =>
      set(
        action,
        action !== "app.message.followUp"
          ? handler
          : () => {
              if (base && completes(base)) return;
              this.queueing = true;
              try {
                // Pi reads the draft and sends it, or has it submitted here.
                if (!this.started.room)
                  sentWith(this.getExpandedText(), this.asked(this.started));
                handler();
              } finally {
                this.queueing = false;
              }
            },
      );
    this.ui = ctx.ui;
    this.editorTheme = theme;
    this.base = base;
    this.hub =
      base === undefined
        ? {
            handleInput: (data) => super.handleInput(data),
            render: (width) => super.render(width),
            getText: () => super.getText(),
            setText: (text) => super.setText(text),
            getExpandedText: () => super.getExpandedText(),
            getCursor: () => super.getCursor(),
            insertTextAtCursor: (text) => super.insertTextAtCursor(text),
            isShowingAutocomplete: () => super.isShowingAutocomplete(),
          }
        : {
            handleInput: (data) => base.handleInput(data),
            render: (width) => [...base.render(width)],
            getText: () => base.getText(),
            setText: (text) => base.setText(text),
            getExpandedText: () => base.getExpandedText?.() ?? base.getText(),
            getCursor: () =>
              (base as Partial<Editor>).getCursor?.() ?? { line: 0, col: 0 },
            insertTextAtCursor: (text) => base.insertTextAtCursor?.(text),
            isShowingAutocomplete: () => showsAutocomplete(base),
          };
    this.setPaddingX(MIN_INPUT_PADDING);
    // Focus follows Pi's dialogs/overlays and editor replacement. Use the
    // terminal's blinking block only for active text input, restoring its
    // default when navigating or losing focus.
    let focused = this.focused;
    Object.defineProperty(this, "focused", {
      configurable: true,
      get: () => focused,
      set: (value: boolean) => {
        if (value && !focused) guardPick();
        focused = value;
        if (base && "focused" in base) base.focused = value;
        for (const draft of this.drafts.values()) draft.focused = value;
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
      get target() {
        return targetOf(
          currentRoom(),
          (text) => editor.submitToPi(text),
          // Of the key that is being handled: a command is given with it.
          editor.asked(editor.origin),
        );
      },
      get autocomplete() {
        return currentRoom()?.autocomplete ?? editor.provider;
      },
    };
    this.menuComponent = {
      render: (width) => this.renderMenu(width),
      invalidate: () => {},
    };
    this.screenComponent = {
      render: (width) => this.renderScreen(width),
      handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
        if (event.type !== "wheel" || !event.wheelDelta) return undefined;
        const room = currentRoom();
        const scroll = modeByName(this.modeName)?.scroller?.();
        if (this.joined !== undefined && event.x > this.joined)
          this.viewer.scrollBy({ rows: event.wheelDelta });
        else if (scroll) scroll({ rows: event.wheelDelta }, event);
        // A mode's screen covers the conversation.
        else if (!room || this.covering()) return undefined;
        else room.scroll(event.wheelDelta);
        this.tui.requestRender();
        return { handled: true };
      },
      // In a room the document is drawn here, and by nobody else.
      invalidate: () => this.viewer.invalidate(),
    };
    // Evaluated by the compositor on every frame, after this editor's own
    // render has recorded where the input region sits.
    this.screenOptions = {
      row: 0,
      col: 0,
      width: "100%",
      nonCapturing: true,
      // Pi's own dialogs take the editor's place, below any overlay. A room
      // stays above one: without it the hub's chat would show, as if the user
      // had gone out.
      visible: () =>
        editor.mounted() ||
        (currentRoom() !== undefined && editor.heightOverDialog() > 0),
      get maxHeight() {
        return Math.max(0, editor.screenHeight());
      },
    };
    this.menuOptions = {
      anchor: "bottom-left",
      nonCapturing: true,
      // A popup with no rows is no overlay: over one, Pi selects whole rows
      // of the screen with the mouse, the document beside the chat included.
      visible: () =>
        !floatsPopup(modeByName(editor.modeName)) ||
        editor.popupRows.length > 0,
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
    this.unlisten = onRoomChange(() => this.moved());
    this.viewer = new Viewer(() => this.ctx.ui.theme, VIEWER_HINT);
    this.unpresent = onViewerChange(() => this.syncViewer());
    // Under test, and wherever else no one tells, every key counts as one.
    const { onTerminalInput } = ctx.ui as Partial<ExtensionContext["ui"]>;
    if (onTerminalInput) this.fromTerminal = false;
    this.unhear = onTerminalInput?.(() => {
      this.fromTerminal = true;
      // It may be for a dialog; this editor hears of it at once or never.
      queueMicrotask(() => {
        this.fromTerminal = false;
      });
      return undefined;
    });
    guardAtStart(tui.terminal);
    this.confined = confine(tui, () => this.areas());
    attachRoomHost(this.roomHost);
    this.syncScreen();
    this.syncViewer();
    attachPickHost(this.pickHost);
  }

  /** The draft of `room`, made from what it kept. */
  private draftOf(room: Room): Editor {
    const known = this.drafts.get(room.id);
    if (known) return known;
    const draft = new Editor(this.tui, this.editorTheme, {
      paddingX: this.inputPadding,
      autocompleteMaxVisible: this.menuMaxVisible,
    });
    for (const line of room.input.history) draft.addToHistory(line);
    draft.setText(room.input.draft);
    draft.onChange = () => {
      room.input.draft = draft.getExpandedText();
    };
    draft.onSubmit = this.submitGate;
    draft.setAutocompleteProvider(gateSlashCommands(room.autocomplete));
    draft.focused = this.focused;
    this.drafts.set(room.id, draft);
    return draft;
  }

  /** The draft on screen: that of the conversation the input talks to. */
  private get draft(): Surface {
    const room = currentRoom();
    return room ? this.draftOf(room) : this.hub;
  }

  /** The conversation the input talks to. */
  private get origin(): Origin {
    const room = currentRoom();
    // A key typed under a question is for the mode it came over (`typeOn`).
    const mode = this.modeName === PICK ? this.pickReturn : this.modeName;
    const note = mode === undefined ? undefined : modeByName(mode)?.note;
    // A key made up for what one of the user's led to was sent with that one.
    const question = this.madeUp ? this.started.question : this.read(room);
    return room
      ? { room, draft: this.draftOf(room), note, question }
      : { draft: this.hub, note, question };
  }
  /**
   * Notes whether the frame being drawn shows the question that waits. One
   * that no frame drew is none the user answers; one that the frames drew for
   * a moment is read, and stays so while it is the one that waits, wherever
   * the chat is scrolled to since and whatever was written under it.
   */
  private see(): void {
    const room = currentRoom();
    const id = room ? room.asking?.() : askedNow();
    if (id === undefined) {
      this.shown = undefined;
      return;
    }
    if (this.shown?.id !== id || this.shown.room !== room)
      this.shown = { room, id, since: undefined, read: false };
    const { shown } = this;
    if (this.draws(room, id)) shown.since ??= Date.now();
    else {
      // The frames before this one drew it until now.
      shown.read ||= this.longEnough(shown.since);
      shown.since = undefined;
    }
  }
  /**
   * Whether question `id` of `room`'s chat, or the hub's, is on screen: not
   * under a mode's screen, and in a room only when the rows it drew had its
   * entry, or the document beside the chat is of it. Pi does not say which
   * rows of its own chat it draws: there one that waits counts as drawn.
   */
  private draws(room: Room | undefined, id: string): boolean {
    if (this.covering()) return false;
    return (
      room?.drew?.() !== false ||
      (this.viewerUp() && this.viewer.presentation?.id === id)
    );
  }
  private longEnough(since: number | undefined): boolean {
    return since !== undefined && Date.now() - since >= GUARD_MS;
  }
  /**
   * The question of `room`'s chat, or the hub's, that the user had the time to
   * read: the one that waits now, if the frames have drawn it for a moment.
   * Another that came just before the key is not what the key was pressed for,
   * and a key pressed under a mode's screen is for none.
   */
  private read(room: Room | undefined): string | undefined {
    const id = room ? room.asking?.() : askedNow();
    const { shown } = this;
    return id !== undefined &&
      !this.covering() &&
      shown?.id === id &&
      shown.room === room &&
      (shown.read || this.longEnough(shown.since))
      ? id
      : undefined;
  }
  /** Where what happens now was started. */
  private get started(): Origin {
    return this.pressed.getStore() ?? { draft: this.hub };
  }
  /** Runs what a key pressed in the draft on screen does. */
  private press<T>(run: () => T): T {
    return this.pressed.run(this.origin, run);
  }

  /** Whether another program, such as the external editor, has the terminal. */
  private get suspended(): boolean {
    return (this.tui as { stopped?: boolean }).stopped === true;
  }

  private busy(): string | undefined {
    const now = Date.now();
    for (const [paste, until] of this.arriving)
      if (until <= now) this.arriving.delete(paste);
    return this.arriving.size > 0 || this.suspended
      ? "What you paste or edit elsewhere is still on its way: try again in a moment"
      : undefined;
  }

  /** The user went into a room, or out: nothing half typed goes along. */
  private moved(): void {
    this.pickReturn = undefined;
    // What is selected is of the conversation that was on screen.
    this.endSelection();
    if (this.modeName !== NORMAL) this.switchTo(NORMAL);
    this.syncScreen();
    this.syncViewer();
    syncPicks();
    this.tui.requestRender();
  }

  /** Who says what there is to read in the conversation the input talks to. */
  private get presents(): Presents | undefined {
    const room = currentRoom();
    return room ? room.presents : hubPresents();
  }
  /** That conversation, as `viewing` and `offers` know it. */
  private get place(): string {
    return currentRoom()?.id ?? "";
  }

  /** How wide the column is that Pi's layout is to hold now; undefined: none. */
  private wantedColumn(): number | undefined {
    if (
      this.retired ||
      currentRoom() !== undefined ||
      this.viewer.presentation === undefined
    )
      return undefined;
    return this.sides()?.panel;
  }

  /**
   * How the terminal is shared between a chat and the document; undefined
   * where there is no room: a narrow terminal, or Pi's regular mode, which
   * has no layout for it and no wheel, in a room as in Pi's own chat.
   */
  private sides(width = this.tui.terminal.columns) {
    return this.tui.mode === "fullscreen" ? split(width) : undefined;
  }

  /** Whether the document is on screen: only then has it keys. */
  private viewerUp(): boolean {
    if (this.viewer.presentation === undefined || this.covering()) return false;
    return currentRoom()
      ? this.sides() !== undefined
      : this.column.stands && this.column.panel !== undefined;
  }

  /**
   * Has the viewer show what the conversation the input talks to has to read
   * now, and Pi's layout hold its column or none. What a source newly offers
   * opens by itself, over whatever a key asked for; what the user closed
   * stays closed while it is offered. Never called from `render()`, as
   * nothing is that changes what a frame is made of.
   */
  private syncViewer(): void {
    if (this.retired) return;
    const place = this.place;
    const presents = this.presents;
    const offered = presents?.offered();
    const last = this.offers.get(place);
    this.offers.set(place, offered?.id);
    let next: Presentation | undefined;
    const held = this.viewing.get(place);
    if (held && "key" in held) {
      // What the key opened, and nothing that took its place since: a plan
      // that was answered goes, as it does when it opened by itself.
      const asked = presents?.byKey(held.key);
      if (typeof asked === "object" && asked.id === held.id) next = asked;
      else this.viewing.delete(place);
    }
    // What is offered opens over what a key opened only as it comes, and
    // at once where that is gone.
    if (
      offered &&
      this.closed.get(place)?.has(offered.id) !== true &&
      (next === undefined || offered.id !== last)
    ) {
      this.viewing.set(place, { offer: offered.id });
      next = offered;
    } else if (next === undefined) this.viewing.delete(place);
    const before = this.viewer.presentation;
    const drawn = this.viewerUp() ? before?.id : undefined;
    this.viewer.show(next);
    const placed = this.placeColumn();
    // What is selected beside or in a document that goes is not of the one
    // that comes. The same one, drawn again, keeps it, and so does a change
    // of what no screen shows, as on a terminal too narrow for the document.
    if (drawn !== (this.viewerUp() ? next?.id : undefined)) this.endSelection();
    if (
      placed ||
      before?.id !== next?.id ||
      before?.text !== next?.text ||
      before?.title !== next?.title ||
      before?.status !== next?.status
    )
      this.tui.requestRender();
  }

  /**
   * Puts the column Pi's layout is to hold into it, or takes it out; false
   * when it holds that already.
   */
  private placeColumn(): boolean {
    const panel = this.wantedColumn();
    if (!this.columnStale()) return false;
    const stands = beside(
      this.tui,
      panel === undefined
        ? undefined
        : { component: this.viewer.column, panel },
    );
    this.column = {
      panel,
      stands,
      ...(stands ? {} : { refused: this.layoutRoot }),
    };
    return true;
  }

  /**
   * Whether Pi's layout holds another column than it should: the terminal has
   * another width, Pi put its own root back as it changed its renderer, or
   * the user went into fullscreen mode. Asked on every frame, so it reads
   * nothing but that.
   */
  private columnStale(): boolean {
    const panel = this.wantedColumn();
    if (panel !== this.column.panel) return true;
    if (panel === undefined) return false;
    return this.column.stands
      ? !standsBeside(this.tui)
      : this.layoutRoot !== this.column.refused;
  }
  /**
   * Ends what is selected with the mouse, Pi's own in a scroll view too:
   * that one no area of ours ends (`selection.ts`).
   */
  private endSelection(): void {
    const tui = this.tui as { resetTextSelection?: unknown };
    try {
      if (typeof tui.resetTextSelection === "function")
        tui.resetTextSelection();
    } catch {
      // It is Pi's to keep then.
    }
  }

  /** The root of Pi's fullscreen layout, which Pi promises nobody. */
  private get layoutRoot(): unknown {
    return (this.tui as { layoutRoot?: unknown }).layoutRoot;
  }

  /** Closes the document where the user is. What is offered there stays closed. */
  private closeViewer(): void {
    const place = this.place;
    const closed = this.closed.get(place) ?? new Set<string>();
    this.closed.set(place, closed);
    // Asked now: what came to be offered since the last look is closed too.
    for (const id of [
      this.viewer.presentation?.id,
      this.presents?.offered()?.id,
    ])
      if (id !== undefined) closed.add(id);
    this.viewing.delete(place);
    this.syncViewer();
  }

  /**
   * A key of normal mode that is the viewer's: one that scrolls the document
   * while it is up, or one that opens what its conversation has to read, and
   * closes that again. No key of a mode is ever one.
   */
  private viewerKey(data: string): boolean {
    if (modeByEntryKey(data) !== undefined) return false;
    const by = VIEWER_KEYS[data];
    if (by && this.viewerUp()) {
      this.viewer.scrollBy(by);
      return true;
    }
    const place = this.place;
    const presents = this.presents;
    if (!presents || !Object.hasOwn(presents.keys, data)) return false;
    const asked = presents.byKey(data);
    if (typeof asked === "string") this.ctx.ui.notify(asked, "info");
    else if (this.viewerUp() && this.viewer.presentation?.id === asked.id)
      this.closeViewer();
    else {
      // What cannot be drawn closes nothing that was open before.
      const before = this.viewing.get(place);
      this.viewing.set(place, { key: data, id: asked.id });
      this.syncViewer();
      if (!this.viewerUp()) {
        if (before) this.viewing.set(place, before);
        else this.viewing.delete(place);
        this.syncViewer();
        this.ctx.ui.notify(NO_ROOM, "warning");
      }
    }
    return true;
  }

  /** Whether Pi shows this editor, and not a dialog of its own in its place. */
  private mounted(): boolean {
    const found = this.tui.children.some(
      (child) => isContainer(child) && child.children.includes(this),
    );
    this.seen ||= found;
    if (found)
      this.slot = this.tui.children.find(
        (child) => isContainer(child) && child.children.includes(this),
      );
    // One that another extension wrapped is never found.
    return found || !this.seen;
  }

  /**
   * In a room, and under a screen that scrolls, Pi leaves it the keys that
   * would scroll the chat beneath.
   */
  get capturesViewportInput(): boolean {
    return (
      currentRoom() !== undefined ||
      modeByName(this.modeName)?.scroller?.() !== undefined ||
      super.capturesViewportInput
    );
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
   * on Enter in insert or normal mode, a wrapped base, a room's draft, or pi's
   * own Alt+Enter call. A line pi would dispatch as a `/` or `!` command is
   * refused and put back — the callers emptied the buffer before calling —
   * with a hint at its cmd- or shell-mode spelling; anything else goes to the
   * conversation the input talks to, under it the note of the mode it was sent
   * from, and a submit from insert mode drops back to normal mode.
   */
  private readonly submitGate = (text: string): void =>
    this.submitText(text, "prompt");

  private submitText(text: string, how: "prompt" | "followUp"): void {
    const { room, draft, note, question } = this.started;
    if (isCommandLine(text)) {
      draft.setText(text);
      this.ctx.ui.notify(
        // Esc in normal mode would go out of a room, and run the line in the hub.
        `"/" commands run from the command line and "!" from shell mode: ${inserts(this.modeName) ? "press esc, then" : "type"} ${cmdHint(text)}`,
        "warning",
      );
      return;
    }
    // The user may be elsewhere by now, and typing there.
    if (room === currentRoom()) {
      if (inserts(this.modeName)) this.switchTo(NORMAL);
      else if (this.modeName === PICK) this.pickReturn = NORMAL;
    }
    if (room) {
      if (text.trim() === "") return;
      this.draftOf(room).addToHistory(text);
      remember(room.input, text);
    }
    const asked = this.asked({ note, question });
    void targetOf(
      room,
      (line) => {
        if (this.isOver(text)) return;
        // Noted already when Pi's own follow-up has it submitted here.
        if (!this.queueing) sentWith(line, asked);
        this.submitHandler?.(line);
      },
      asked,
    )
      .deliver(noted(text, note), how)
      .then((taken) => {
        if (!taken && room) giveBack(room, text);
      });
  }

  /**
   * Hand `text` to pi's handler past the gate, preserving the insert draft.
   * Pi clears the buffer on its way through, so the draft is put back once
   * pi's promise settles — unless the buffer is no longer empty by then, in
   * which case a newer draft wins. A session-replacing command restores into
   * an editor pi has already discarded, which is harmless.
   */
  private submitToPi(text: string): void {
    if (this.isOver(text)) return;
    // Pi's own would wait for whatever tool holds the turn, unheard by us.
    if (text.trim() === "/quit") {
      this.quit();
      return;
    }
    const busy = text === "/reload" ? this.busy() : undefined;
    if (busy !== undefined) {
      this.ui.notify(busy, "warning");
      return;
    }
    const handler = this.submitHandler;
    if (handler === undefined) {
      this.ctx.ui.notify(
        "pi has not installed its submit handler yet",
        "error",
      );
      return;
    }
    // Pi empties the editor first, and on a reload hands what is in it to the
    // next one: the draft was not submitted, so it stays.
    this.submitting = true;
    const draft = this.hub.getText();
    const restore = () => {
      if (draft !== "" && this.hub.getText() === "") {
        this.hub.setText(draft);
      }
    };
    const report = (error: unknown) => {
      // Pi refuses the context once a reload replaced the session.
      this.ui.notify(errorMessage(error), "error");
    };
    let outcome: unknown;
    try {
      outcome = this.pressed.run({ draft: this.hub }, () => handler(text));
    } catch (error) {
      report(error);
      restore();
      return;
    } finally {
      this.submitting = false;
    }
    // Promise.resolve adopts any thenable, including one from another realm.
    Promise.resolve(outcome).then(restore, (error: unknown) => {
      report(error);
      restore();
    });
  }

  /**
   * The question a message goes with: the one its chat showed as it was sent,
   * but none under a mode's note, which says what the message is not for.
   */
  private asked({ note, question }: Pick<Origin, "note" | "question">) {
    return note ? undefined : question;
  }

  /** Whether the hub's session that `text` was typed in is over, and says so. */
  private isOver(text: string): boolean {
    if (this.retired)
      this.ui.notify(
        `Not sent, for the conversation it was typed in is over: ${text}`,
        "warning",
      );
    return this.retired;
  }

  private switchTo(name: string): void {
    const def = name === NORMAL ? undefined : modeByName(name);
    if (name !== NORMAL && def === undefined) {
      throw new Error(`unknown mode "${name}"`);
    }
    const typed = this.typing;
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
    // What was asked while a line was typed there.
    if (typed && name === NORMAL) queueMicrotask(syncPicks);
    this.tui.requestRender();
  }

  private get typing(): boolean {
    return modeByName(this.modeName)?.textInput === true;
  }
  private get inputActive(): boolean {
    return this.focused && this.typing;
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
   * Show the screen overlay iff the active mode declares `renderScreen` or
   * the user is in a room, whose conversation is drawn while no mode is,
   * under the same never-from-`render()` rule as `syncMenu`. The menu has to
   * stay on top, and a handle's `focus()` would reorder the stack, so a menu
   * already up is hidden and shown again above a newly shown screen.
   */
  private syncScreen(): void {
    const wanted = currentRoom() !== undefined || this.covering();
    if (wanted === (this.screenOverlay !== undefined)) {
      return;
    }
    if (!wanted) {
      this.screenOverlay?.hide();
      this.screenOverlay = undefined;
      return;
    }
    // What is selected in Pi's own chat or beside it is under the screen now.
    this.endSelection();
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

  /** Lets go of the screen and the room, for the editor that replaces it. */
  retire(): void {
    this.retired = true;
    this.unlisten();
    this.unpresent();
    // Only a column of ours is in the way of the editor that comes.
    if (standsBeside(this.tui)) beside(this.tui, undefined);
    this.unhear?.();
    this.confined.free();
    detachRoomHost(this.roomHost);
    this.screenOverlay?.hide();
    this.screenOverlay = undefined;
    this.menuOverlay?.hide();
    this.menuOverlay = undefined;
  }

  /** Hand `data` to the stock editor path: the wrapped base, else `super`. */
  private passthroughInput(data: string): void {
    if (this.handleQuit(data)) return;
    this.press(() => {
      const room = currentRoom();
      // Without a base the hub's draft is CustomEditor's, which runs the
      // app-action layer itself.
      const done = room
        ? this.handleRoomAction(room, data)
        : this.base !== undefined && this.handleAppAction(data);
      if (!done) this.draft.handleInput(data);
    });
  }

  /**
   * The keys that clear the draft and quit, in the hub and in a room alike:
   * Pi would do either to the hub's draft.
   */
  private handleQuit(data: string): boolean {
    const clear = this.kb.matches(data, "app.clear");
    if (!clear && !this.kb.matches(data, "app.exit")) return false;
    if (!clear) {
      if (this.draft.getText().length > 0) return false;
      this.quit();
      return true;
    }
    const last = this.lastClear;
    this.lastClear = Date.now();
    if (this.lastClear - last < DOUBLE_MS) {
      this.lastClear = 0;
      this.quit();
    } else {
      this.draft.setText("");
      this.tui.requestRender();
    }
    return true;
  }
  /**
   * Ends Pi now, whatever runs: through Pi's own exit, which does not wait
   * for a turn as `ctx.shutdown()` does. Nothing is asked first. The turn is
   * aborted before anything is told to stop, as it is when Pi ends by itself:
   * a tool that is cut off then knows that it was, and records no failure.
   */
  private quit(): void {
    // A tool that heeds no abort holds Pi back for good: the process ends
    // anyway. Pi has closed its screen by then, or closes it as it exits.
    beginQuit({ exit: true, abort: () => this.ctx.abort() });
    const exit = this.onCtrlD ?? this.actionHandlers.get("app.exit");
    if (exit) exit();
    // Pi shuts down by itself only once it is idle, which the abort sees to.
    else this.ctx.shutdown();
  }

  /**
   * Pi's keys in a room, each decided here: Pi would run them on the hub. What
   * is about the terminal or the draft is done as in the hub, the rest is the
   * room's to do (`Room.act`), and what neither does is refused. The shortcuts
   * of other extensions, which act on the hub, do nothing.
   */
  private handleRoomAction(room: Room, data: string): boolean {
    const draft = this.draftOf(room);
    if (this.kb.matches(data, "app.clipboard.pasteImage")) {
      const paste = this.origin;
      this.arriving.set(paste, Date.now() + PASTE_MS);
      this.pressed.run(paste, () => this.onPasteImage?.());
      return true;
    }
    if (
      this.kb.matches(data, "tui.editor.historyPrevious") ||
      this.kb.matches(data, "tui.editor.historyNext")
    )
      return false;
    for (const [action, handler] of this.actionHandlers) {
      if (action === "app.interrupt" || action === "app.exit") continue;
      if (!this.kb.matches(data, action)) continue;
      if (action === "app.suspend" || action === "app.editor.external")
        handler();
      else if (action === "app.message.followUp") {
        if (completes(draft)) return true;
        const text = draft.getExpandedText().trim();
        draft.setText("");
        if (text) this.submitText(text, "followUp");
      } else this.act(room, action);
      return true;
    }
    return false;
  }

  /** Has `room` do Pi's action `id`; a text that comes back is to be sent again. */
  private act(room: Room, id: string): void {
    const done = room.act(id);
    if (!done) {
      const what = this.kb.getDefinition(id as never)?.description ?? id;
      this.ctx.ui.notify(
        `"${what}" works in the hub only: /hub goes there`,
        "warning",
      );
      return;
    }
    done.then(
      (text) => {
        if (text) giveBack(room, text);
        this.tui.requestRender();
      },
      (error) => this.ui.notify(errorMessage(error), "error"),
    );
  }

  /**
   * Run the app-action layer pi wired onto *this* component, since a wrapped
   * base never receives those handlers. Mirrors `CustomEditor.handleInput`'s
   * dispatch (custom-editor.js lines 24-72), which cannot be reused here: its
   * fall-through edits this component's own buffer rather than the base's.
   * Returns true when a handler consumed the keystroke.
   *
   * `app.clear` and `app.exit` never get here (`handleQuit`), and the
   * `app.interrupt` branch is deliberately absent — Esc belongs to the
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
    if (this.handleQuit(data)) return;
    const room = currentRoom();
    this.press(() =>
      room ? this.handleRoomAction(room, data) : this.handleAppAction(data),
    );
  }

  /**
   * A paste in normal mode is never read as keys: it opens insert and goes
   * into the draft at its cursor, as it would there, or, where it is one
   * line that begins with `/`, the command line with that line typed.
   * Nothing is sent or run before enter.
   */
  private pasteInNormal(data: string, pasted: string): void {
    if (pasted === "") return;
    const command = pastedCommand(pasted) && modeByName(CMD) !== undefined;
    if (!command && modeByName(INSERT.name) === undefined) return;
    this.switchTo(command ? CMD : INSERT.name);
    if (command) modeByName(CMD)?.handleInput(data, this.modeContext);
    else this.passthroughInput(data);
  }

  /** Hand `data` straight to the stock editor, past the app-action layer. */
  private forwardToStockEditor(data: string): void {
    this.press(() => this.draft.handleInput(data));
  }

  handleInput(data: string): void {
    const madeUp = this.fromTerminal === false;
    this.madeUp = madeUp;
    try {
      this.takeKey(data, madeUp);
    } finally {
      this.madeUp = false;
    }
  }

  private takeKey(data: string, madeUp: boolean): void {
    if (this.fromTerminal) this.fromTerminal = false;
    const room = currentRoom();
    const { started } = this;
    if (madeUp && started.room !== room) {
      this.pressed.run(started, () => started.draft.handleInput(data));
      return;
    }
    if (!madeUp) keyPressed();
    inRoom(() => {
      if (!room || !this.handleRoomKey(room, data)) this.route(data);
    });
  }

  /** Whether the active mode draws a screen of its own. */
  private covering(): boolean {
    return modeByName(this.modeName)?.renderScreen !== undefined;
  }

  /** What a key that scrolls Pi's chat asks for. */
  private scrollOf(data: string): Scroll | undefined {
    return SCROLL_KEYS.find(([id]) => this.kb.matches(data, id))?.[1];
  }

  /** The keys a room has in every mode, a question on screen included. */
  private handleRoomKey(room: Room, data: string): boolean {
    if (
      this.covering() ||
      (inserts(this.modeName) && this.isShowingAutocomplete())
    )
      return false;
    const by = this.scrollOf(data);
    if (by) {
      room.scroll(scrollRows(by, this.screenHeight() - 4));
    } else if (
      this.modeName === PICK &&
      this.kb.matches(data, "app.tools.expand")
    )
      // What the question is about may be folded.
      this.act(room, "app.tools.expand");
    else return false;
    this.tui.requestRender();
    return true;
  }

  /**
   * A key typed before the user could read the question on screen: it is for
   * the draft the question came over, and lost if it came over none.
   */
  private typeOn(data: string): void {
    if (!inserts(this.pickReturn)) return;
    if (!this.kb.matches(data, "app.interrupt")) this.passthroughInput(data);
    else {
      if (this.draft.isShowingAutocomplete()) this.forwardToStockEditor(data);
      this.pickReturn = NORMAL;
    }
  }

  private route(data: string): void {
    if (this.modeName === PICK && !pickTakesKeys()) {
      this.typeOn(data);
      return;
    }
    // The Esc contract is the editor's, applied before any mode handler sees
    // the keystroke: a mode may consume Esc; otherwise it pops to normal.
    // Neither path ever aborts an agent: Esc only steps out, and from normal
    // mode in a room that is out to the hub. `/abort` is what stops things.
    if (this.kb.matches(data, "app.interrupt")) {
      if (modeByName(this.modeName)?.onEscape?.(this.modeContext) === true) {
        this.tui.requestRender();
        return;
      }
      if (inserts(this.modeName) && this.isShowingAutocomplete()) {
        // With a popup open, the stock editor routes Esc to dismissal rather
        // than to the abort handler, so forwarding is safe and both effects
        // land in this one keystroke. It bypasses the app-action layer: no
        // Esc of ours may ever reach an abort handler.
        this.forwardToStockEditor(data);
      }
      // The document beside the chat goes first: only the next one goes out.
      if (this.modeName === NORMAL && this.viewerUp()) {
        this.closeViewer();
        return;
      }
      // Out of a room, the hub's waiting question may take the input (`moved`).
      if (this.modeName === NORMAL) leaveRoom();
      else this.switchTo(NORMAL);
      return;
    }

    if (this.modeName === NORMAL) {
      const pasted = pasteOf(data);
      if (pasted !== undefined) {
        this.pasteInNormal(data, pasted);
        return;
      }
      if (this.viewerKey(data)) {
        this.tui.requestRender();
        return;
      }
      const action = routeNormal(data, modeByEntryKey);
      if (action.kind === "enter") this.enterByKey(action.mode);
      else if (action.kind === "passthrough") {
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
      this.route(data);
      return;
    }
    if (this.switchView(def, data)) return;
    const scroll = def.scroller?.();
    const by = scroll && this.scrollOf(data);
    if (by) {
      scroll(by);
      this.tui.requestRender();
    } else def.handleInput(data, this.modeContext);
  }

  /**
   * Enters the mode `name` for its key, pressed in normal mode or in a view:
   * in a room only one that heeds rooms, and the user is told of any other,
   * with the way to the hub from where they are: `esc` in a view only
   * closes a screen of it.
   */
  private enterByKey(name: string): void {
    if (currentRoom() && !modeByName(name)?.inRoom)
      this.ctx.ui.notify(
        `${name.toUpperCase()} mode is about the hub: ${
          this.modeName === NORMAL
            ? "esc goes there"
            : "esc closes this view, and from normal mode it goes there"
        }`,
        "warning",
      );
    else this.switchTo(name);
  }

  /**
   * The one rule by which a view is left for another: in a view (`isView`),
   * on whatever screen of it, the key that opens a view from normal mode
   * opens it from there, and the view's own does nothing. It is a switch
   * like any other: the view that is left unwinds as for `esc`, the other
   * begins at its first screen, and nothing remembers where the user came
   * from, so `esc` there is normal mode. The key never reaches the screen,
   * which therefore declares none of these letters. True when `data` was
   * such a key.
   */
  private switchView(from: ModeDefinition, data: string): boolean {
    if (!isView(from)) return false;
    const to = modeByEntryKey(data);
    if (to === undefined || !isView(to)) return false;
    if (to.name !== from.name) this.enterByKey(to.name);
    this.tui.requestRender();
    return true;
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
    this.see();
    if (this.columnStale()) queueMicrotask(() => this.syncViewer());
    // Pi may have replaced its renderer since the last frame.
    this.confined.follow();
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
    this.layout.pad = 0;
    const pad = this.padding();
    if (pad === 0) return out;
    this.layout.pad = pad;
    this.layout.height += pad;
    this.layout.inputTop += pad;
    return [...Array.from({ length: pad }, () => ""), ...out];
  }

  /**
   * The blank rows that put this editor at the bottom while a screen covers
   * what is above it. In regular mode Pi writes from the top, so with a short
   * chat the editor would be up there, under the screen.
   */
  private padding(): number {
    if (this.screenOverlay === undefined || this.tui.mode === "fullscreen")
      return 0;
    const { found, below } = this.dockRows();
    if (!found) return 0;
    return Math.max(
      0,
      this.tui.terminal.rows - this.editorTop() - this.layout.height - below,
    );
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
   * editor's frame, the chat included. In a room the dock above goes too: it
   * says what the hub does; and so it does where this editor had to be
   * moved down to the bottom, away from it. Read while the compositor runs, after
   * this frame's `render()` has recorded the editor's height.
   */
  private screenHeight(): number {
    if (!this.mounted()) return this.heightOverDialog();
    const { above, below } = this.dockRows();
    return (
      this.tui.terminal.rows -
      (currentRoom() || this.layout.pad > 0 ? 0 : above) -
      (this.layout.height - this.layout.pad) -
      below
    );
  }

  /**
   * Rows above a dialog of Pi's that has this editor's place; 0 where it is not
   * at the bottom, in regular mode before the chat fills the terminal. Nothing
   * is kept: this editor draws no frame meanwhile.
   */
  private heightOverDialog(): number {
    const { children, terminal } = this.tui;
    const index = this.slot ? children.indexOf(this.slot) : -1;
    if (index < 0) return 0;
    const heightOf = (list: Component[]) =>
      list.reduce(
        (total, child) => total + child.render(terminal.columns).length,
        0,
      );
    const dialog = heightOf(children.slice(index));
    if (
      this.tui.mode !== "fullscreen" &&
      heightOf(children.slice(0, index)) + dialog < terminal.rows
    )
      return 0;
    return Math.max(0, terminal.rows - dialog);
  }

  /** The active mode's screen rows, else the room's, fitted to the overlay's height. */
  private renderScreen(width: number): string[] {
    const def = modeByName(this.modeName);
    const height = this.screenHeight();
    const { theme } = this.ctx.ui;
    this.joined = undefined;
    this.roomDrawn = undefined;
    if (height <= 0) {
      // A screen with no row left draws nothing, and has to know it: a key
      // acts only on what its last frame showed.
      def?.renderScreen?.(width, 0, theme);
      return [];
    }
    if (def?.renderScreen !== undefined)
      return fitScreen(def.renderScreen(width, height, theme), width, height);
    const room = currentRoom();
    if (!room) return [];
    // The room's conversation and what there is to read in it, side by side.
    const sizes =
      this.viewer.presentation === undefined ? undefined : this.sides(width);
    const rows = sizes
      ? room.render(sizes.chat, height, theme)
      : room.render(width, height, theme);
    // What it asks is on screen as of these rows, whichever frame came first.
    this.see();
    const shown = sizes ? this.viewer.presentation?.id : undefined;
    this.roomDrawn = {
      room: room.id,
      chat: sizes?.chat ?? width,
      height,
      ...(shown === undefined ? {} : { document: shown }),
    };
    if (!sizes) return fitScreen(rows, width, height);
    this.joined = sizes.chat;
    return this.viewer.join(
      fitScreen(rows, sizes.chat, height),
      sizes.chat,
      sizes.panel,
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
    const {
      rows: input,
      anchor,
      text,
    } = surface !== undefined
      ? this.chromeAround(
          surface(innerWidth - padding * 2, this.ctx.ui.theme),
          innerWidth,
          padding,
        )
      : this.boxAround(this.draft.render(innerWidth), floatsPopup(def));
    if (text === undefined) this.inputText = undefined;
    else if (surface !== undefined)
      this.inputText = { rows: text, padding, place: this.place };
    else {
      // What draws the draft: without a base the hub's is this editor itself.
      const room = currentRoom();
      const draft = drawnOf(room ? this.draftOf(room) : (this.base ?? this));
      this.inputText = {
        rows: text,
        padding: this.draftPadding(innerWidth),
        place: this.place,
        ...(draft ? { draft } : {}),
      };
    }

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
   * name, or the mode's shorter `label`. A mode that carries a color — normal, though built-in and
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
    const label = modeByName(this.modeName)?.label ?? this.modeName;
    // `truncateToWidth` closes a real clip with a `\x1b[0m`, which would end the
    // tinted span mid-row and leave the padding past the clip uncolored. The
    // cell has to be raw before it is colored, so the reset comes straight back
    // off; a mode name is plain text, so this strips nothing else.
    const clipped = stripTerminalSequences(
      truncateToWidth(label.toUpperCase(), cellWidth, ""),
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
      return { rows: out, anchor: bottom, text: bottom - 1 };
    }
    for (let i = bottom + 1; i < rows.length; i++) {
      out.push(` ${rows[i]}`);
    }
    return { rows: out, anchor: bottom, text: bottom - 1 };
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
    return { rows, anchor: rows.length - 1, text: body.length };
  }

  /**
   * The columns the draft leaves free on each side of its text, `width` wide
   * with them: Pi's editor says its own, and of another nothing is known, so
   * all between the borders counts as its text.
   */
  private draftPadding(width: number): number {
    const room = currentRoom();
    let padding: unknown;
    try {
      if (!room && !this.base) padding = super.getPaddingX();
      else {
        const drafted = (room ? this.draftOf(room) : this.base) as {
          getPaddingX?: unknown;
        };
        if (typeof drafted.getPaddingX === "function")
          padding = drafted.getPaddingX();
      }
    } catch {
      // Nothing is known of it then.
    }
    return typeof padding === "number" && Number.isFinite(padding)
      ? Math.max(0, Math.min(Math.floor(padding), Math.floor((width - 1) / 2)))
      : 0;
  }

  /**
   * The parts of the last frame that a selection with the mouse stays in
   * (`selection.ts`): the text in the input's box, without its borders and
   * the mode's box beside it, in a room the chat and the document, and beside
   * Pi's own chat the two columns, for where Pi keeps a selection to none: on
   * the document's two head rows, and anywhere while an overlay is up. Only
   * what that frame drew, and only where Pi selects at all: under a mode's
   * screen there is no chat, and behind a dialog of Pi's no input.
   *
   * Each is named by whose conversation and which document it shows, so a
   * selection ends when that becomes another, at whatever place and size.
   */
  private areas(): Area[] {
    if (this.retired || this.suspended || this.tui.mode !== "fullscreen")
      return [];
    const found: Area[] = [];
    const text = this.inputText;
    const place = this.place;
    if (text && text.place === place && this.mounted()) {
      const { inputLeft, inputWidth } = this.layout;
      const top = this.placeMenu().editorTop + 1;
      const right = inputLeft + inputWidth - 1;
      const border = (line: string | undefined, column: number) =>
        stripTerminalSequences(sliceByColumn(line ?? "", column, 1, true)) ===
        "│";
      const x = inputLeft + 1 + text.padding;
      const width = inputWidth - 2 - text.padding * 2;
      const { draft } = text;
      found.push({
        id: `input ${place}`,
        x,
        y: top,
        width,
        height: text.rows,
        // A draft wraps, and is copied as it was typed. A mode's own line
        // is copied as its rows: how it lays them out is not known here.
        ...(draft
          ? {
              typed: (spans, screen) =>
                typedIn(draft, { x, y: top, width }, spans, screen),
            }
          : {}),
        // Where this editor stands on screen is worked out from what is
        // around it, and something may lie over it: a selection is kept to
        // the box only where the screen has its borders.
        holds: (screen) =>
          Array.from(
            { length: text.rows },
            (_, row) => screen[top + row],
          ).every((line) => border(line, inputLeft) && border(line, right)),
      });
    }
    const room = this.roomDrawn;
    const shown = this.viewer.presentation?.id;
    if (room && this.screenOverlay !== undefined && room.room === place) {
      const over = this.screenComponent;
      found.push({
        id: `chat ${place}`,
        x: 0,
        y: 0,
        width: room.chat,
        height: room.height,
        over,
      });
      const panel = this.tui.terminal.columns - room.chat - 1;
      if (room.document !== undefined && room.document === shown && panel > 0)
        found.push({
          id: `document ${place} ${shown}`,
          x: room.chat + 1,
          y: 0,
          width: panel,
          height: room.height,
          over,
        });
    }
    // Pi's own chat with the column beside it. Pi keeps a selection to a
    // scroll view of these by itself, and such a one is left to it.
    const column =
      place === "" &&
      this.column.stands &&
      shown !== undefined &&
      this.screenOverlay === undefined &&
      !this.covering()
        ? this.viewer.box(this.tui)
        : undefined;
    if (column) {
      found.push({
        id: "chat",
        x: 0,
        y: column.y,
        width: column.x - 1,
        height: column.height,
      });
      found.push({ id: `document ${shown}`, ...column });
    }
    return found.filter((area) => area.width > 0 && area.height > 0);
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
    for (const draft of this.drafts.values())
      draft.setAutocompleteMaxVisible(maxVisible);
    if (this.base !== undefined) {
      this.base.setAutocompleteMaxVisible?.(maxVisible);
      return;
    }
    super.setAutocompleteMaxVisible(maxVisible);
  }

  isShowingAutocomplete(): boolean {
    // `Editor` asks this of itself while it is still being constructed.
    return this.hub === undefined
      ? super.isShowingAutocomplete()
      : this.draft.isShowingAutocomplete();
  }

  /**
   * Pi reads the text it submits, and what it carries over a reload, through
   * `getExpandedText()` and writes file mentions and pasted paths through
   * `insertTextAtCursor()`
   * (`interactive-mode.js` lines 2348-2354, 3351, 3466), both on the component
   * the factory returned. `Editor` implements them, so without these overrides
   * a wrapped base would hold the text the user sees while pi read and wrote
   * this component's own empty buffer.
   *
   * What Pi and other extensions read and write here is the hub's draft, in a
   * room too: only what a key pressed in a room's draft started gets to that
   * one.
   */
  getText(): string {
    return this.started.draft.getText();
  }

  setText(text: string): void {
    // Pi's constructor chain sets the text before there is a hub.
    if (this.hub === undefined) super.setText(text);
    else if (this.submitting && text === "") return;
    // What Pi puts here may be a message that was sent: taken back, forked.
    else this.started.draft.setText(withoutNotes(text));
  }

  getExpandedText(): string {
    const { draft, note } = this.started;
    const text = draft.getExpandedText();
    // Pi queues a follow-up itself, past the submit gate.
    return this.queueing ? noted(text, note) : text;
  }

  getCursor(): { line: number; col: number } {
    return this.started.draft.getCursor();
  }

  insertTextAtCursor(text: string): void {
    // Only Pi's paste writes through here.
    const paste = this.pressed.getStore();
    if (paste) {
      this.arriving.delete(paste);
      paste.draft.insertTextAtCursor(text);
    } else
      this.ui.notify(
        "The input it was pasted in is gone: paste it again",
        "warning",
      );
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
    for (const draft of this.drafts.values())
      draft.setPaddingX(this.inputPadding);
    if (this.base !== undefined) {
      this.base.setPaddingX?.(this.inputPadding);
      return;
    }
    super.setPaddingX(this.inputPadding);
  }

  /** History follows the buffer it replays into, for the same reason. */
  addToHistory(sent: string): void {
    const text = withoutNotes(sent);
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
      editor.retire();
      detachPickHost(editor.pickHost, decline);
    }
  };
  const dispose = () => retire(true);
  const factory: EditorFactory = (tui, theme, keybindings) => {
    retire(false);
    // The editor alone is handed Pi's screen, which has the chat on it.
    joinRows(tui);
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
