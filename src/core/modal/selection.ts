import type { Component, TUI } from "@earendil-works/pi-tui";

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
}
/** How many arguments each takes before its first default, as the installed Pi has them. */
const TAKES: Record<keyof Pis, number> = {
  handleSelectionMouseEvent: 1,
  getSelectionPoint: 2,
  getSelectionColumns: 3,
  getSelectionBounds: 0,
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
