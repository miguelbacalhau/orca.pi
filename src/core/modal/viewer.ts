import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  HStack,
  Markdown,
  ScrollView,
  type TUI,
  type TuiMouseEvent,
  truncateToWidth,
  VStack,
} from "@earendil-works/pi-tui";
import { fill, padTo, plainText } from "../layout/api.ts";
import { type Scroll, scrollRows } from "./scroll.ts";

/**
 * A document beside the chat: the viewer. It shows one thing to read, a plan
 * or a spec, in a column on the right of the conversation the input talks to,
 * and takes nothing from that conversation: no focus, and no key but those of
 * normal mode that did nothing before. Whoever hosts a conversation says what
 * there is to read in it (`Presents`); this module only draws it and knows
 * nothing of what a plan is.
 *
 * Beside Pi's own chat the column is part of Pi's layout, so the chat is
 * wrapped to the width that is left (`beside`). Over a room's conversation the
 * editor joins its rows to the room's (`rows`).
 */

/** One thing to read. Plain data. */
export interface Presentation {
  /** What it is, so that another one is told apart: a new one starts at its top. */
  id: string;
  title: string;
  /** Markdown. */
  text: string;
  /** Where it stands, in a few words: `proposal 3 · waits for your answer`. */
  status?: string;
}

/** What there is to read in one conversation. */
export interface Presents {
  /**
   * What is to be read now without the user asking: it opens by itself, and
   * goes when this says so. One the user closed stays closed while it is this
   * one.
   */
  offered(): Presentation | undefined;
  /** The keys of normal mode that open something, and what each is called. */
  readonly keys: Readonly<Record<string, string>>;
  /** What `key` opens now, or why nothing. */
  byKey(key: string): Presentation | string;
}

let hub: Presents | undefined;
const listeners = new Set<() => void>();

/** Has `source` say what there is to read in Pi's own conversation; undefined: nothing. */
export function presentInHub(source: Presents | undefined): void {
  hub = source;
  viewerChanged();
}
/** What there is to read in Pi's own conversation. */
export const hubPresents = (): Presents | undefined => hub;
/** What a source would say may be another thing now: whoever draws it asks again. */
export function viewerChanged(): void {
  for (const listener of [...listeners]) listener();
}
/** Hears of every such change; returns how to stop that. */
export function onViewerChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The narrowest chat a column is drawn beside. */
const CHAT_MIN = 80;
const PANEL_MIN = 44;
const PANEL_MAX = 100;

/**
 * How `columns` are shared: two fifths for the document, within its limits,
 * and a rule between. Undefined where the chat would be left too narrow: there
 * is no column then.
 */
export function split(
  columns: number,
): { chat: number; panel: number } | undefined {
  const room = columns - 1 - CHAT_MIN;
  if (room < PANEL_MIN) return undefined;
  const panel = Math.min(
    PANEL_MAX,
    room,
    Math.max(PANEL_MIN, Math.floor(columns * 0.4)),
  );
  return { chat: columns - 1 - panel, panel };
}

/** The key under which a wrapped root keeps Pi's own, over a re-import too. */
const PIS = Symbol.for("orca.pi/viewer-root");
type Wrapped = Component & { [PIS]?: Component };

/** Pi's fullscreen root as this module knows it: the transcript over the dock. */
function parts(root: unknown): [Component, Component] | undefined {
  const children = (root as { children?: unknown } | undefined)?.children;
  if (!Array.isArray(children) || children.length !== 2) return undefined;
  const [transcript, dock] = children as (Component & {
    scrollBy?: unknown;
    primary?: unknown;
  })[];
  return typeof transcript?.scrollBy === "function" &&
    transcript.primary === true &&
    typeof dock?.render === "function"
    ? [transcript, dock]
    : undefined;
}

/** What of Pi's TUI the column needs; its `layoutRoot` is no promise of Pi's. */
type Viewport = TUI & {
  layoutRoot?: Component;
  setLayoutRoot?(root: Component | undefined): void;
  resetTextSelection?(): void;
};

/**
 * Gives Pi's screen another root. The transcript wraps anew at its new width,
 * so what was selected in it would be other text at the same place: none is.
 */
function lay(viewport: Viewport, root: Component): void {
  viewport.resetTextSelection?.();
  viewport.setLayoutRoot?.(root);
}

/** Pi's own root of `tui`, whether or not a column stands in it; undefined where there is none. */
function pisRoot(tui: Viewport): Component | undefined {
  if (tui.mode !== "fullscreen" || typeof tui.setLayoutRoot !== "function")
    return undefined;
  const root = tui.layoutRoot as Wrapped | undefined;
  return root?.[PIS] ?? root;
}

/**
 * Puts `column`, `panel` columns wide, right of Pi's transcript, above the
 * dock, which keeps its width; `undefined` takes any column out. False where
 * Pi's screen is not laid out as this knows it: nothing is changed then.
 *
 * The root that goes in draws as Pi's own wherever it is not laid out: Pi
 * prints its root when it stops for another program or quits, and the document
 * is no part of the transcript.
 */
export function beside(
  tui: TUI,
  column: { component: Component; panel: number } | undefined,
): boolean {
  const viewport = tui as Viewport;
  const pis = pisRoot(viewport);
  if (pis === undefined) return false;
  if (column === undefined) {
    if (viewport.layoutRoot !== pis) lay(viewport, pis);
    return true;
  }
  const found = parts(pis);
  if (!found) return false;
  const [transcript, dock] = found;
  const rule: Component = {
    render: () => RULE,
    invalidate() {},
  };
  const row = new HStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: rule, basis: 1, grow: 0, shrink: 0 },
    { component: column.component, basis: column.panel, grow: 0, shrink: 0 },
  ]);
  class Beside extends VStack {
    readonly [PIS] = pis;
    override render(width: number): string[] {
      return [...(pis as Component).render(width)];
    }
  }
  lay(
    viewport,
    new Beside([
      { component: row, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
    ]),
  );
  return true;
}

/** Whether a column of this module stands in `tui`. */
export const standsBeside = (tui: TUI): boolean =>
  ((tui as Viewport).layoutRoot as Wrapped | undefined)?.[PIS] !== undefined;

/** The rule between chat and document, for as many rows as any terminal has. */
const RULE_GLYPH = "│";
const RULE = Array.from({ length: 500 }, () => `\x1b[2m${RULE_GLYPH}\x1b[22m`);

/** The rows above the document: its title, and where it stands with the keys. */
const HEAD = 2;

/**
 * The document on screen. It keeps what it shows and how far that is
 * scrolled; `column` is its form in Pi's layout, `rows` the one a screen of
 * ours joins to its own.
 */
export class Viewer {
  private shown: Presentation | undefined;
  private readonly markdown: Markdown;
  private readonly scroll: ScrollView;
  /** The first row drawn by `rows`. */
  private top = 0;
  /** What `rows` last drew: the rows it had for the text, and how many that has. Undefined while Pi lays it out. */
  private drawn: { height: number; lines: number } | undefined;
  private readonly laidOut: Component;

  constructor(
    private readonly theme: () => Theme,
    /** What the keys are called where they work, for the second row. */
    private readonly hint: string,
  ) {
    this.markdown = new Markdown("", 1, 0, getMarkdownTheme());
    this.scroll = new ScrollView(this.markdown, {
      follow: "none",
      overscroll: "contain",
      scrollbar: "auto",
    });
    const head: Component = {
      render: (width) => this.head(width),
      invalidate() {},
    };
    const viewer = this;
    /**
     * It takes the wheel over all of it. Pi would hand what a scroll view at
     * its end did not use on to the chat, and what is over no scroll view too.
     */
    class Column extends VStack {
      override handleMouse(event: TuiMouseEvent) {
        if (event.type !== "wheel") return undefined;
        viewer.scrollBy({ rows: event.wheelDelta ?? 0 });
        // Pi fills in the target of a result that names none.
        // No render of Pi's: the scroll asks for the one of its viewport.
        return { handled: true, render: false } as ReturnType<
          VStack["handleMouse"]
        >;
      }
    }
    this.laidOut = new Column([
      { component: head, basis: HEAD, grow: 0, shrink: 0 },
      { component: this.scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    ]) as Component;
  }

  /** Its form in Pi's layout, which scrolls it from here on. */
  get column(): Component {
    this.drawn = undefined;
    return this.laidOut;
  }

  /**
   * Where Pi's layout last drew its column in `tui`, in cells; undefined
   * where it drew none. Read from the boxes of Pi's last frame
   * (`currentLayout`), which Pi promises nobody: only where they are a tree
   * of components with their places.
   */
  box(
    tui: TUI,
  ): { x: number; y: number; width: number; height: number } | undefined {
    type Box = {
      component?: unknown;
      rect?: Record<"x" | "y" | "width" | "height", unknown>;
      children?: unknown;
    };
    const find = (box: Box | undefined, depth: number): Box | undefined => {
      if (box == null || typeof box !== "object" || depth > 8) return undefined;
      if (box.component === this.laidOut) return box;
      if (!Array.isArray(box.children)) return undefined;
      for (const child of box.children) {
        const found = find(child as Box, depth + 1);
        if (found) return found;
      }
      return undefined;
    };
    try {
      const frame = (tui as { currentLayout?: { root?: Box } }).currentLayout;
      const rect = find(frame?.root, 0)?.rect;
      if (!rect) return undefined;
      const { x, y, width, height } = rect;
      return [x, y, width, height].every(Number.isInteger)
        ? (rect as { x: number; y: number; width: number; height: number })
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** What it shows; undefined when nothing. */
  get presentation(): Presentation | undefined {
    return this.shown;
  }

  /** Shows `next`. Another one than before starts at its top; the same keeps its place. */
  show(given: Presentation | undefined): void {
    // It comes from records that a model writes: nothing in it reaches the
    // terminal as a sequence, and its two head rows stay two.
    const row = (text: string) => plainText(text).replace(/\s+/g, " ");
    const next = given && {
      id: given.id,
      title: row(given.title),
      text: plainText(given.text),
      ...(given.status === undefined ? {} : { status: row(given.status) }),
    };
    const other = next?.id !== this.shown?.id;
    if (next?.text !== this.shown?.text)
      this.markdown.setText(next?.text ?? "");
    this.shown = next;
    if (other) this.scrollBy("start");
  }

  scrollBy(by: Scroll): void {
    const drawn = this.drawn;
    const rows = scrollRows(
      by,
      (drawn?.height ?? this.scroll.viewportHeight) - 2,
    );
    const most = drawn ? Math.max(0, drawn.lines - drawn.height) : 0;
    if (rows === "start") {
      this.top = 0;
      this.scroll.scrollToStart();
    } else if (rows === "end") {
      this.top = most;
      this.scroll.scrollBy(Number.MAX_SAFE_INTEGER);
    } else if (drawn) this.top = Math.max(0, Math.min(most, this.top + rows));
    else this.scroll.scrollBy(rows);
  }

  private head(width: number): string[] {
    const theme = this.theme();
    const { shown } = this;
    const status = [shown?.status, this.hint].filter(Boolean).join(" · ");
    return [
      truncateToWidth(
        ` ${theme.bold(theme.fg("text", shown?.title ?? ""))}`,
        width,
      ),
      truncateToWidth(theme.fg("dim", ` ${status}`), width),
    ];
  }

  /** Exactly `height` rows of `width` columns, for a screen that draws it itself. */
  rows(width: number, height: number): string[] {
    const room = Math.max(0, height - HEAD);
    const lines = this.markdown.render(Math.max(1, width));
    this.drawn = { height: room, lines: lines.length };
    this.top = Math.max(0, Math.min(lines.length - room, this.top));
    return fill(
      [...this.head(width), ...lines.slice(this.top, this.top + room)],
      width,
      height,
    );
  }

  /** `left` and the document side by side, row for row, a rule between. */
  join(left: string[], chat: number, panel: number): string[] {
    const right = this.rows(panel, left.length);
    return left.map(
      (line, row) => `${padTo(line, chat)}${RULE[0]}${right[row] ?? ""}`,
    );
  }

  /** The theme changed: what was drawn with the old one is drawn again. */
  invalidate(): void {
    this.markdown.invalidate();
  }
}
