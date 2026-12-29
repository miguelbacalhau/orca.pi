import {
  type Component,
  sliceByColumn,
  stripTerminalSequences,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";

/**
 * A selection with the mouse stays in the part of the screen it began in.
 *
 * In its fullscreen mode Pi selects by itself, and keeps a selection to a
 * column only where the press lands in a scroll view of its own layout with
 * no overlay shown. Everywhere else it takes whole rows of the screen: in a
 * room, the document beside the chat with the chat's rows, and around a
 * draft, the mode's box and the input's borders.
 *
 * Pi offers no way to say otherwise, so this wraps the private methods of its
 * screen that a selection goes through, on the screen's class: the press picks
 * the area, every point of the gesture is kept inside it, and the columns of
 * a row, which Pi asks for both to paint and to copy, are cut to it. So what
 * is highlighted is what is copied. A selection in a scroll view of Pi's is
 * left to Pi.
 *
 * An area may also say what its selected cells are as text (`typed`): a draft
 * wraps on screen, and Pi copies rows, with a line break at each wrap.
 */

/** A part of the screen, in its cells. */
export interface Area {
  /** Which one it is, by which the same place in a later frame is known to be it. */
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** The overlay it is drawn in; none: Pi's own layout. */
  over?: Component;
  /** Whether the screen has it where this says, asked as a selection begins. */
  holds?(screen: readonly string[]): boolean;
  /**
   * What the selected cells are as text, where that is not their rows one
   * under the other. `spans` are the rows of the selection in order, each
   * with the columns Pi paints. Undefined: the rows, as Pi copies them.
   */
  typed?(spans: readonly Span[], screen: readonly string[]): string | undefined;
}

/** The selected cells of one row of the screen: from `start` up to `end`. */
export interface Span {
  row: number;
  start: number;
  end: number;
}

/** What Pi hands its selection, as far as this reads it. */
interface Press {
  x: number;
  y: number;
  button: number;
  release?: boolean;
}
interface Point {
  row: number;
  col: number;
  scrollView?: unknown;
}
interface Bounds {
  start: Point;
  end: Point;
}

/** The methods of Pi's screen that are wrapped: none of them is a promise of Pi's. */
interface Pis {
  handleSelectionMouseEvent(event: Press): void;
  getSelectionPoint(event: Press, scrollView?: unknown): Point;
  getSelectionColumns(
    line: string,
    row: number,
    selection: Bounds,
    min?: number,
    max?: number,
  ): { start: number; end: number };
  getSelectionBounds(): Bounds | undefined;
  getActiveSelectionText(): string | undefined;
}
/** How many arguments each takes before its first default, as the installed Pi has them. */
const TAKES: Record<keyof Pis, number> = {
  handleSelectionMouseEvent: 1,
  getSelectionPoint: 2,
  getSelectionColumns: 3,
  getSelectionBounds: 0,
  getActiveSelectionText: 0,
};
const NAMES = Object.keys(TAKES) as (keyof Pis)[];

/** The key under which a class of Pi's keeps what it had before, over a re-import too. */
const KEPT = Symbol.for("orca.pi/selection");
/** The key under which a screen has who says its areas, and where its selection began. */
const HELD = Symbol.for("orca.pi/selection-areas");
/**
 * What a wrapped class had as its own under each name, none: its parent's,
 * and the names, since the load that puts it back may wrap others.
 */
type Kept = {
  had: Partial<Record<string, PropertyDescriptor>>;
  names?: readonly string[];
};
/** Its shape stays: for a moment after a `/reload`, a newer load's wrappers read an older one's. */
interface Held {
  areas(): readonly Area[];
  /** The area the selection began in, as it was then; none: it is all Pi's. */
  began?: Area;
}

type Screen = Pis & {
  [HELD]?: Held;
  resetTextSelection(): void;
  previousScreen: string[];
  renderedOverlayLayouts: {
    row: number;
    col: number;
    width: number;
    height: number;
    entry?: { component?: unknown };
  }[];
  /** Read for a double click alone, and only where they are these. */
  selectionPressActive?: unknown;
  selectionDragged?: unknown;
  selectionInitialRange?: unknown;
  selectionAnchor?: { scrollView?: unknown };
};
type Class = Partial<Pis> & { [KEPT]?: Kept; resetTextSelection?: unknown };

/** Ours, or nothing where it throws. */
function tried<T>(ours: () => T): T | undefined {
  try {
    return ours();
  } catch {
    return undefined;
  }
}

const within = (value: number, low: number, high: number) =>
  Math.max(low, Math.min(high, value));

/** Who says the areas of `screen`, if anybody does. */
function heldBy(screen: Screen): Held | undefined {
  const held = screen?.[HELD];
  return typeof held?.areas === "function" ? held : undefined;
}

const drawn = (screen: Screen, area: Area) =>
  area.over === undefined ||
  screen.renderedOverlayLayouts.some(
    (layout) => layout.entry?.component === area.over,
  );
/** What Pi's own search for the overlay under a pointer finds. */
const overlayAt = (screen: Screen, x: number, y: number): unknown =>
  screen.renderedOverlayLayouts.findLast(
    (layout) =>
      x >= layout.col &&
      x < layout.col + layout.width &&
      y >= layout.row &&
      y < layout.row + layout.height,
  )?.entry?.component;
function areaAt(
  screen: Screen,
  held: Held,
  x: number,
  y: number,
): Area | undefined {
  const over = overlayAt(screen, x, y);
  return held
    .areas()
    .find(
      (area) =>
        x >= area.x &&
        x < area.x + area.width &&
        y >= area.y &&
        y < area.y + area.height &&
        area.over === over &&
        (area.holds?.(screen.previousScreen) ?? true),
    );
}
/** The area the selection began in, while it is on screen as it was. */
function still(screen: Screen, held: Held): Area | undefined {
  const was = held.began;
  if (!was) return undefined;
  return held
    .areas()
    .find(
      (area) =>
        area.id === was.id &&
        area.over === was.over &&
        area.x === was.x &&
        area.y === was.y &&
        area.width === was.width &&
        area.height === was.height &&
        drawn(screen, area),
    );
}

/**
 * The wrappers, over `pis`, a class's own. Each is Pi's own for a screen
 * that nobody says the areas of, and wherever ours throws.
 */
function wrappers(pis: Pis): Pis & ThisType<Screen> {
  return {
    handleSelectionMouseEvent(event) {
      const held = heldBy(this);
      if (held)
        tried(() => {
          // The press that Pi begins a selection with, and no other event: a
          // right click, which it passes over, leaves what is selected.
          if (
            !event.release &&
            (event.button & 32) === 0 &&
            (event.button & 3) === 0
          )
            held.began = areaAt(this, held, event.x, event.y);
          // Pi takes a release where the selection begins for a click, and
          // drops the selection: a word begins at its first letter, so a
          // double click there selected nothing. A click that selected a
          // word or a row is none.
          else if (
            event.release &&
            held.began &&
            this.selectionPressActive === true &&
            this.selectionDragged === false &&
            this.selectionInitialRange !== undefined &&
            this.selectionAnchor !== undefined &&
            this.selectionAnchor.scrollView === undefined
          )
            this.selectionDragged = true;
        });
      pis.handleSelectionMouseEvent.call(this, event);
    },
    getSelectionPoint(event, scrollView) {
      const point = pis.getSelectionPoint.call(this, event, scrollView);
      const area = heldBy(this)?.began;
      // With a scroll view Pi asks for a point of that view's text.
      if (!area || scrollView !== undefined || point?.scrollView) return point;
      return (
        tried(() => ({
          ...point,
          row: within(point.row, area.y, area.y + area.height - 1),
          col: within(point.col, area.x, area.x + area.width - 1),
        })) ?? point
      );
    },
    getSelectionColumns(line, row, selection, min, max) {
      const area = heldBy(this)?.began;
      if (!area || selection?.start?.scrollView)
        return pis.getSelectionColumns.call(
          this,
          line,
          row,
          selection,
          min,
          max,
        );
      return pis.getSelectionColumns.call(
        this,
        line,
        row,
        selection,
        Math.max(min ?? 0, area.x),
        Math.min(max ?? Number.POSITIVE_INFINITY, area.x + area.width),
      );
    },
    getSelectionBounds() {
      const bounds = pis.getSelectionBounds.call(this);
      const held = heldBy(this);
      if (!held?.began || !bounds || bounds.start?.scrollView) return bounds;
      if (tried(() => still(this, held))) return bounds;
      // Its area moved, went, or is another's now: the cells it had would be
      // other text, cut to a place that is none. Pi asks here before it
      // paints and before it copies, so neither happens.
      held.began = undefined;
      this.resetTextSelection();
      return undefined;
    },
    getActiveSelectionText() {
      const held = heldBy(this);
      const text =
        held &&
        tried(() => {
          // Through the wrappers, as Pi asks: what it would paint.
          const bounds = this.getSelectionBounds();
          if (!bounds || bounds.start?.scrollView) return undefined;
          const area = still(this, held);
          if (!area?.typed) return undefined;
          const lines = this.previousScreen;
          const spans: Span[] = [];
          for (let row = bounds.start.row; row <= bounds.end.row; row++)
            spans.push({
              row,
              ...this.getSelectionColumns(lines[row] ?? "", row, bounds),
            });
          return area.typed(spans, lines);
        });
      if (text === undefined) return pis.getActiveSelectionText.call(this);
      return text === "" ? undefined : text;
    },
  };
}

/** Gives the class `proto` back what it had before any load of this module wrapped it. */
function restore(proto: Class): void {
  if (!Object.hasOwn(proto, KEPT)) return;
  const kept = proto[KEPT] as Kept;
  for (const name of kept.names ?? NAMES) {
    const had = kept.had[name];
    if (had) Object.defineProperty(proto, name, had);
    else delete (proto as Record<string, unknown>)[name];
  }
  delete proto[KEPT];
}

/** What this load wrapped, with how many screens of each have their areas said. */
const wrapped = new WeakMap<object, { kept: Kept; holders: number }>();
const wrappedStill = (proto: Class) => {
  const mine = wrapped.get(proto);
  return mine !== undefined && Object.hasOwn(proto, KEPT)
    ? proto[KEPT] === mine.kept
      ? mine
      : undefined
    : undefined;
};

/**
 * Wraps the class a screen is of, once: `first` is the screen's prototype.
 * Returns the prototype that has the wrappers, or nothing where the class is
 * not Pi's fullscreen screen as this module knows it; nothing is changed
 * then, nor where something would only be half wrapped.
 */
function wrap(first: Class): Class | undefined {
  // What an earlier load wrapped is found wherever in the chain it is, and
  // gets Pi's own back first: a wrapper is not shaped as Pi's own, and the
  // wrappers never stack.
  let proto = first;
  for (
    let at: Class | null = first;
    at && at !== Object.prototype;
    at = Object.getPrototypeOf(at)
  )
    if (Object.hasOwn(at, KEPT)) {
      if (wrappedStill(at)) return at;
      restore(at);
      proto = at;
      break;
    }
  if (
    !NAMES.every((name) => {
      const method: unknown = proto[name];
      return typeof method === "function" && method.length === TAKES[name];
    }) ||
    typeof proto.resetTextSelection !== "function" ||
    !Object.isExtensible(proto)
  )
    return undefined;
  const kept: Kept = { had: {}, names: NAMES };
  const pis = {} as Pis;
  for (const name of NAMES) {
    const had = Object.getOwnPropertyDescriptor(proto, name);
    if (had && !had.configurable) return undefined;
    if (had) kept.had[name] = had;
    (pis[name] as unknown) = proto[name];
  }
  const ours = wrappers(pis);
  try {
    Object.defineProperty(proto, KEPT, { configurable: true, value: kept });
    for (const name of NAMES)
      Object.defineProperty(proto, name, {
        configurable: true,
        writable: true,
        value: ours[name],
      });
  } catch {
    tried(() => restore(proto));
    return undefined;
  }
  wrapped.set(proto, { kept, holders: 0 });
  return proto;
}

/**
 * The renderer itself behind `tui`. Pi hands an editor no renderer but a
 * reference that stays while it replaces the renderer behind it (regular to
 * fullscreen and back): a proxy that answers for the renderer of the moment,
 * on which nothing can be defined and from which nothing can be deleted. What
 * is set through it is set on the renderer, and a method of the renderer
 * called through it runs with the renderer as `this`.
 */
function behind(tui: unknown): object | undefined {
  const key = Symbol("orca.pi/selection-behind");
  const through = tui as Record<symbol, unknown>;
  through[key] = function (this: unknown) {
    return this;
  };
  const found = (through[key] as () => unknown)();
  if (found === null || typeof found !== "object") return undefined;
  const renderer = found as Record<symbol, unknown>;
  const own = Object.hasOwn(renderer, key);
  delete renderer[key];
  return own && Object.getPrototypeOf(renderer) === Object.getPrototypeOf(tui)
    ? renderer
    : undefined;
}

/** Whether a selection in `tui` is kept to its area. */
export const confined = (tui: TUI): boolean =>
  tried(() => {
    const through = tui as unknown as Screen;
    const proto = Object.getPrototypeOf(through) as Class | null;
    return (
      heldBy(through) !== undefined &&
      proto !== null &&
      proto[KEPT] !== undefined
    );
  }) ?? false;

/** A screen whose selections are kept to their areas. */
export interface Confined {
  /**
   * Sees to it that the renderer of the moment is the one that is confined:
   * Pi replaces it behind its reference. Asked on every frame, so it reads
   * one property where nothing changed.
   */
  follow(): void;
  /** Ends it: Pi's own is put back, and a selection that was kept to an area ends. */
  free(): void;
}

/**
 * Keeps a selection that begins in one of `areas`, asked anew whenever it
 * matters, inside it, in whichever renderer `tui` comes to stand for.
 *
 * The wrappers are on the class, as `core/chat` has its own on Pi's
 * components: Pi's own is kept there and put back first by whoever wraps
 * next, a load after a `/reload` included, so they never stack. On the
 * renderer itself is only who says its areas; a renderer without that is
 * Pi's as it was. Where Pi's screen is not the one this knows, nothing is
 * changed. Whatever of ours fails leaves the call to Pi as it came.
 */
export function confine(tui: TUI, areas: () => readonly Area[]): Confined {
  const held: Held = { areas };
  /** The renderer that has `held`, and the class that has the wrappers. */
  let on: { screen: Screen; proto: Class } | undefined;
  /** A class that is not what this knows: it is not looked at again. */
  let unknown: object | null | undefined;
  let over = false;

  /** Leaves the renderer it was on as Pi made it. */
  const leave = () => {
    const was = on;
    on = undefined;
    if (!was) return;
    tried(() => {
      if (was.screen[HELD] !== held) return;
      // What it holds was cut to an area: with Pi's own back it would be
      // whole rows, painted and copied.
      if (held.began) was.screen.resetTextSelection();
      delete was.screen[HELD];
    });
    held.began = undefined;
    tried(() => {
      const mine = wrappedStill(was.proto);
      if (mine && --mine.holders <= 0) {
        restore(was.proto);
        wrapped.delete(was.proto);
      }
    });
  };
  const follow = () => {
    if (over) return;
    tried(() => {
      const through = tui as unknown as Screen;
      if (on && through[HELD] === held && wrappedStill(on.proto)) return;
      leave();
      const first = Object.getPrototypeOf(through) as Class | null;
      if (first === null || first === unknown) return;
      unknown = first;
      if (
        !Array.isArray(through.previousScreen) ||
        !Array.isArray(through.renderedOverlayLayouts)
      )
        return;
      const screen = behind(through) as Screen | undefined;
      if (!screen) return;
      const proto = wrap(first);
      const mine = proto && wrapped.get(proto);
      if (!proto || !mine) return;
      // Whoever said its areas before says them no more: an editor that Pi
      // has not disposed of yet, of this load or of the one before.
      const before = heldBy(screen);
      if (before?.began) {
        before.began = undefined;
        screen.resetTextSelection();
      }
      Object.defineProperty(screen, HELD, {
        configurable: true,
        writable: true,
        value: held,
      });
      mine.holders++;
      on = { screen, proto };
      unknown = undefined;
    });
  };
  follow();
  return {
    follow,
    free() {
      over = true;
      leave();
    },
  };
}

/** Pi's `Editor` as far as its own click handler reads it (`handleMouse` in `components/editor.js`). */
interface Drafted {
  state: { lines: string[] };
  /** The first of its wrapped rows that it draws. */
  scrollOffset: number;
  /** The width it last wrapped to. */
  lastWidth: number;
  /** Its wrapped rows, up to Pi 1.10. */
  buildVisualLineMap?(width: number): Wrapped[];
  /** The same since Pi 1.11, among more. */
  getVisualLayout?(width: number): { rows?: Wrapped[] };
}
/** One row of a wrapped draft: `length` characters of a line, from `startCol`. */
interface Wrapped {
  logicalLine: number;
  startCol: number;
  length: number;
}

/** A draft as a frame drew it. */
export interface Drawn {
  editor: unknown;
  lines: readonly string[];
  offset: number;
  width: number;
}

/**
 * What `editor` has just drawn, to be asked right after its `render`;
 * undefined for one that is not Pi's as this knows it.
 */
export function drawnOf(editor: unknown): Drawn | undefined {
  return tried(() => {
    const draft = editor as Partial<Drafted> | undefined;
    const lines = draft?.state?.lines;
    const offset = draft?.scrollOffset;
    const width = draft?.lastWidth;
    return Array.isArray(lines) &&
      lines.every((line) => typeof line === "string") &&
      Number.isInteger(offset) &&
      Number.isInteger(width)
      ? {
          editor,
          lines: [...lines],
          offset: offset as number,
          width: width as number,
        }
      : undefined;
  });
}

/** The rows `draft` wraps to, by whichever of the two ways it has. */
function wrappedRows(draft: Drafted, width: number): Wrapped[] | undefined {
  const rows =
    typeof draft.buildVisualLineMap === "function"
      ? draft.buildVisualLineMap(width)
      : typeof draft.getVisualLayout === "function"
        ? draft.getVisualLayout(width)?.rows
        : undefined;
  return Array.isArray(rows) &&
    rows.every(
      (row) =>
        Number.isInteger(row?.logicalLine) &&
        Number.isInteger(row.startCol) &&
        Number.isInteger(row.length),
    )
    ? rows
    : undefined;
}

/**
 * `text` as Pi's screen has it: Pi writes the Thai and the Lao AM vowel as
 * the two characters it is made of, which take the same cells
 * (`normalizeTerminalOutput`, which it does not export). For the comparison
 * alone: what is copied is the draft's own characters.
 */
const asDrawn = (text: string) =>
  text.replace(/[\u0e33\u0eb3]/g, (vowel) =>
    vowel === "\u0e33" ? "\u0e4d\u0e32" : "\u0ecd\u0eb2",
  );

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/**
 * Where in `text` the character begins that the cell `column` is of
 * (`within`), or the first one that begins at or after that cell; its end
 * for a column past it. A character may take more than a cell, and what Pi
 * writes as two characters the screen selects one by one.
 */
function indexAt(text: string, column: number, within = false): number {
  let at = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    const width = visibleWidth(segment);
    if (within ? at + width > column : at >= column) return index;
    at += width;
  }
  return text.length;
}

/**
 * The characters of the draft that `drawn` is of between the first and the
 * last selected cell, as they were typed: a line that wraps on screen has no
 * break there, and a real one stays. `area` is where the draft's rows are
 * drawn, the first of them on its first row.
 *
 * Undefined wherever that is not surely what the cells show: an editor that
 * is not Pi's as this knows it, a draft that is not the one the frame drew
 * (the same letters may wrap where a line ended before), a row of the screen
 * that has not the text the draft has there, as under something drawn over
 * it, and rows that are not one piece of the draft, each going on where the
 * one before ended. So nothing is copied that is not highlighted.
 */
export function typedIn(
  drawn: Drawn | undefined,
  area: Pick<Area, "x" | "y" | "width">,
  spans: readonly Span[],
  screen: readonly string[],
): string | undefined {
  if (!drawn) return undefined;
  const draft = drawn.editor as Drafted;
  const { lines } = drawn;
  const now = draft.state?.lines;
  if (
    !Array.isArray(now) ||
    now.length !== lines.length ||
    now.some((line, at) => line !== lines[at]) ||
    draft.scrollOffset !== drawn.offset ||
    draft.lastWidth !== drawn.width
  )
    return undefined;
  const wrapped = wrappedRows(draft, drawn.width);
  if (!wrapped) return undefined;
  let from: { line: number; col: number } | undefined;
  let to: { line: number; col: number } | undefined;
  let last: Wrapped | undefined;
  for (const span of spans) {
    const part = wrapped[drawn.offset + span.row - area.y];
    const line = part && lines[part.logicalLine];
    if (!part || line === undefined) return undefined;
    if (last) {
      const ended = last.startCol + last.length;
      const goesOn =
        part.logicalLine === last.logicalLine
          ? part.startCol === ended
          : part.logicalLine === last.logicalLine + 1 &&
            part.startCol === 0 &&
            ended === lines[last.logicalLine]?.length;
      if (!goesOn) return undefined;
    }
    last = part;
    const text = line.slice(part.startCol, part.startCol + part.length);
    const shown = stripTerminalSequences(
      sliceByColumn(screen[span.row] ?? "", area.x, area.width, true),
    );
    // The end of a row is padding on screen, and a cursor after the text.
    if (shown.trimEnd() !== asDrawn(text).trimEnd()) return undefined;
    const at = (column: number, within: boolean) => ({
      line: part.logicalLine,
      col: part.startCol + indexAt(text, column - area.x, within),
    });
    // A selection begins with the character its first cell is of.
    from ??= at(span.start, true);
    to = at(span.end, false);
  }
  if (!from || !to) return undefined;
  const first = lines[from.line] as string;
  if (from.line === to.line)
    return first.slice(from.col, Math.max(from.col, to.col));
  return [
    first.slice(from.col),
    ...lines.slice(from.line + 1, to.line),
    (lines[to.line] as string).slice(0, to.col),
  ].join("\n");
}
