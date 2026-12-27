import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type Ink, paint } from "../theme/api.ts";

/** The space between two columns of a grid. */
export const COLUMN_GAP = "  ";

/** Every control character but newline and tab, C1 included. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Text from outside — a commit subject, a review body, an agent's stderr —
 * made safe to draw: every terminal sequence and stray control character
 * goes, so nothing in it can move the cursor, retitle the window, or reach
 * the clipboard. Newlines and tabs stay. Strip before styling: styling
 * adds sequences of its own.
 */
export function plainText(text: string): string {
  return stripTerminalSequences(text).replace(CONTROL, "");
}

/**
 * `text` as one line in at most `limit` characters, cut between two words
 * and never inside one, with `…` where something was left out.
 */
export function atWords(text: string, limit: number): string {
  const whole = plainText(text).replace(/\s+/g, " ").trim();
  if (whole.length <= limit) return whole;
  const cut = whole.slice(0, limit);
  const end = cut.lastIndexOf(" ");
  // A first word longer than the limit stays whole: nothing is cut inside one.
  const next = whole.indexOf(" ", limit);
  const kept =
    end > 0 ? cut.slice(0, end) : next < 0 ? whole : whole.slice(0, next);
  if (kept === whole) return whole;
  return `${kept.replace(/[,;:.\s]+$/, "")}…`;
}

/**
 * `text`, one plain line, on at most `columns` of a row: whole where it
 * fits, and else its words up to the last that fits whole, with `…`. Only a
 * first word wider than the row is cut inside.
 */
export function wordsWithin(text: string, columns: number): string {
  return visibleWidth(text) <= columns
    ? text
    : cutAtWord(text, columns, visibleWidth) ||
        (columns > 0 ? `${sliceByColumn(text, 0, columns - 1, true)}…` : "");
}

/**
 * `file`, a path with or without a line after it, on at most `columns` of a
 * row: what goes is its beginning, a directory at a time, since its end says
 * which file it is.
 */
export function pathWithin(file: string, columns: number): string {
  if (visibleWidth(file) <= columns) return file;
  const parts = file.split("/");
  while (parts.length > 1) {
    parts.shift();
    const rest = `…/${parts.join("/")}`;
    if (visibleWidth(rest) <= columns) return rest;
  }
  return wordsWithin(parts.join("/"), columns);
}

/**
 * `wordsWithin` by characters, for a text of any length that is kept: at most
 * `limit` of them, the `…` included, and only its beginning is looked at.
 */
export function wordsCapped(text: string, limit: number): string {
  if (text.length <= limit) return text;
  // One more than fits: the word that is cut there is left out.
  const head = text.slice(0, limit + 1);
  const cut = cutAtWord(head, limit, (part) => part.length);
  if (cut) return cut;
  // Inside a word that is wider than all of it, but never inside a character.
  let end = Math.max(0, limit - 1);
  const last = head.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${head.slice(0, end)}…`;
}

/**
 * The words of `text` that leave room for `…` within `room`, with it. A first
 * word that fits whole only without it is kept so; empty when it is wider.
 */
function cutAtWord(
  text: string,
  room: number,
  measure: (part: string) => number,
): string {
  let kept = "";
  for (const word of text.split(" ")) {
    const next = kept ? `${kept} ${word}` : word;
    if (measure(next) + 1 > room) break;
    kept = next;
  }
  if (kept.trim()) return `${kept.replace(/[,;:.\s]+$/, "")}…`;
  const [first = ""] = text.split(" ");
  return first && measure(first) <= room ? first : "";
}

/**
 * Text that is shown for what it is, a script to approve or what a command
 * printed, made safe to draw without leaving anything out: each control
 * character but the newline and the tab becomes its picture (`␛` for
 * escape), so a sequence is read and not obeyed.
 */
export function visibleText(text: string): string {
  return text.replace(CONTROL, (char) => {
    const code = char.charCodeAt(0);
    if (code < 0x20) return String.fromCharCode(0x2400 + code);
    return code === 0x7f ? "␡" : `\\x${code.toString(16)}`;
  });
}

/**
 * Keep ANSI sequences and graphemes intact, and pad by terminal columns,
 * clipping what does not fit. Nothing here is ever sized through
 * `String.length`: an escape occupies no columns at all.
 */
export function padTo(text: string, width: number): string {
  const clipped = truncateToWidth(text, Math.max(0, width), "");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

/**
 * Pad a cell by terminal columns without clipping it, so a hyperlink's
 * escapes are never cut through.
 */
export function padCell(cell: string, width: number): string {
  return cell + " ".repeat(Math.max(0, width - visibleWidth(cell)));
}

/** The widest cell of each column; the first row says how many there are. */
export function columnWidths(rows: string[][]): number[] {
  return (rows[0] ?? []).map((_, column) =>
    rows.reduce(
      (widest, row) => Math.max(widest, visibleWidth(row[column] ?? "")),
      0,
    ),
  );
}

/**
 * Column widths summing to at most `room`: each column's full width when
 * they fit, otherwise the widest cut first, none below its cap. Undefined
 * when even the caps do not fit.
 */
export function fitColumns(
  full: number[],
  caps: number[],
  room: number,
): number[] | undefined {
  const widths = [...full];
  let excess = widths.reduce((sum, w) => sum + w, 0) - room;
  while (excess > 0) {
    let widest = -1;
    widths.forEach((w, i) => {
      if (w > (caps[i] ?? 0) && (widest < 0 || w > (widths[widest] ?? 0)))
        widest = i;
    });
    if (widest < 0) return undefined;
    widths[widest] = (widths[widest] ?? 0) - 1;
    excess--;
  }
  return widths;
}

/**
 * Rows of cells as a table: every column is as wide as its widest cell, the
 * last is left ragged, and a column no row fills is dropped. Cells are
 * padded, never cut: a caller with a width to honour sizes its cells first,
 * with `fitColumns`, and whatever draws the rows clips what is left.
 */
export function grid(rows: string[][], gap = COLUMN_GAP): string[] {
  const widths = columnWidths(rows);
  const last = widths.findLastIndex((width) => width > 0);
  return rows.map((row) =>
    row
      .slice(0, last + 1)
      .flatMap((cell, column) =>
        widths[column] === 0
          ? []
          : [column === last ? cell : padCell(cell, widths[column] ?? 0)],
      )
      .join(gap)
      .trimEnd(),
  );
}

/**
 * At most `depth` of `rows`, windowed around `cursor` with a `more` row for
 * what is elided either side. An elision row costs one of the depth, so the
 * window shrinks by one for each side that needs one: the widest window
 * that still fits wins; a depth of one has no room for either, so it is
 * the cursor's row alone. `selected` is the cursor's place in what is
 * returned, `-1` when there is no cursor.
 */
export function windowed(
  rows: string[],
  cursor: number,
  depth: number,
  more: (count: number) => string,
): { rows: string[]; selected: number } {
  if (rows.length <= depth) return { rows, selected: cursor };
  for (let size = depth - 1; size >= 1; size--) {
    const start = Math.min(
      Math.max(0, cursor - Math.floor(size / 2)),
      rows.length - size,
    );
    const after = rows.length - start - size;
    if (size + (start > 0 ? 1 : 0) + (after > 0 ? 1 : 0) > depth) continue;
    const shown = rows.slice(start, start + size);
    if (start > 0) shown.unshift(more(start));
    if (after > 0) shown.push(more(after));
    return {
      rows: shown,
      selected: cursor < 0 ? -1 : cursor - start + (start > 0 ? 1 : 0),
    };
  }
  if (depth < 1) return { rows: [], selected: -1 };
  return {
    rows: rows.slice(Math.max(0, cursor), Math.max(0, cursor) + 1),
    selected: cursor < 0 ? -1 : 0,
  };
}

export interface SectionOptions {
  /** Draws the border in the accent colour. */
  focused?: boolean;
  /** The focused border's colour. Default: the theme's `borderAccent`. */
  accent?: Ink;
  /** The highlighted row, or the rows of one item; `-1` for none. */
  selected?: number | readonly number[];
  /** Said at the right end of the bottom border, such as what is below. */
  foot?: string;
  /** Borders included. Default: as tall as its rows. */
  height?: number;
  /** How the selected row is marked. Default: the theme's `selectedBg`. */
  highlight?: (row: string) => string;
}

/**
 * A titled box. A section owns all of its styling, including its selected
 * row. Given a `height` it is exactly that tall: rows past it are clipped,
 * missing ones are blank.
 */
export function section(
  title: string,
  rows: string[],
  width: number,
  theme: Theme,
  options: SectionOptions = {},
): string[] {
  const {
    focused = false,
    accent = "borderAccent",
    selected = -1,
    height = rows.length + 2,
    highlight = (row: string) => theme.bg("selectedBg", row),
    foot = "",
  } = options;
  const marked = (index: number): boolean =>
    typeof selected === "number"
      ? index === selected
      : selected.includes(index);
  const inner = Math.max(0, width - 2);
  const border = (text: string) =>
    paint(theme, focused ? accent : "borderMuted", text);
  const label = truncateToWidth(` ${inBorder(title, width)} `, inner, "");
  const lines = [
    border("┌") +
      theme.bold(theme.fg("text", label)) +
      border(`${"─".repeat(Math.max(0, inner - visibleWidth(label)))}┐`),
  ];
  for (let index = 0; index < height - 2; index++) {
    const row = padTo(` ${rows[index] ?? ""}`, inner);
    lines.push(
      border("│") + (marked(index) ? highlight(row) : row) + border("│"),
    );
  }
  const under =
    foot && inner >= 2 ? truncateToWidth(` ${foot} `, inner - 2, "") : "";
  lines.push(
    border(
      `└${"─".repeat(Math.max(0, inner - visibleWidth(under) - (under ? 1 : 0)))}`,
    ) +
      theme.fg("dim", under) +
      border(`${under ? "─" : ""}┘`),
  );
  return lines.map((line) => padTo(line, width));
}

/** A box's title as its top border has room for it: cut after a whole word, never after a ` · `. */
function inBorder(title: string, width: number): string {
  return wordsWithin(title, Math.max(0, width - 4)).replace(/ ·…$/, "…");
}

/** A box on screen, borders included. */
export interface Box {
  width: number;
  height: number;
}

/** What every box of a mode's screen is drawn with. */
export interface BoxOptions extends Box {
  /** The mode's color: the border of the box the keys work in, and its cursor. */
  accent?: Ink;
  /** The keys work in this box. Default: they do not. */
  focused?: boolean;
  /**
   * Kept on the box's last rows: what is true of the whole list, or the
   * answer to the last key. A list keeps one row for itself before these.
   */
  aside?: readonly string[];
}

export interface ListOptions extends BoxOptions {
  /** The item under the cursor, `-1` for none. */
  cursor?: number;
  /** How many rows each item has. Default: one. */
  span?: number;
  /** What an empty list says, once and without brackets. */
  empty?: string;
}

/** A list in its box. */
export interface ListFrame {
  lines: string[];
  /** The item whose row was drawn with the cursor on it, `-1` when none was. */
  shown: number;
  /** How many items the box has room for: a page of it. */
  room: number;
}

/** The rows a list of `count` items wants in its box, the borders and the asides included. */
export function listHeight(count: number, asides = 0, span = 1): number {
  return Math.max(1, count * span) + (asides ? asides + 1 : 0) + 2;
}

/**
 * A list in a titled box, as every mode draws one: `›` before the item
 * under the cursor, in the accent and with the bar across its rows while
 * the box has the focus, dim and without the bar while it has not, so that
 * the place is kept. The items are windowed around the cursor and the
 * asides stay on the last rows. Exactly the box's rows and columns.
 */
export function listBox(
  title: string,
  rows: readonly string[],
  theme: Theme,
  options: ListOptions,
): ListFrame {
  const {
    width,
    height,
    accent = "borderAccent",
    focused = false,
    cursor = -1,
    empty,
  } = options;
  const span = Math.max(1, options.span ?? 1);
  const depth = Math.max(0, height - 2);
  const count = Math.ceil(rows.length / span);
  // The list keeps a row, or what it says when it is empty, before anything is said about it.
  const aside = (options.aside ?? [])
    .slice(0, Math.max(0, depth - (count === 0 ? 1 : span)))
    .map((row) => wordsWithin(row, Math.max(0, width - 4)));
  const room = Math.floor((depth - aside.length) / span);
  const at = cursor >= 0 && cursor < count ? cursor : -1;
  const mark = focused ? paint(theme, accent, "›") : theme.fg("dim", "›");
  const item = (index: number): string[] =>
    rows
      .slice(index * span, index * span + span)
      .map((row, part) => `${index === at && part === 0 ? mark : " "} ${row}`);
  // Windowed by items; what is left out either side is counted where an item would be.
  const window = windowed(
    Array.from({ length: count }, (_, index) => String(index)),
    at,
    room,
    (left) => `more ${left}`,
  );
  const body: string[] = [];
  const bar: number[] = [];
  let shown = -1;
  for (const entry of window.rows) {
    if (entry.startsWith("more ")) {
      body.push(theme.fg("dim", `  … ${entry.slice(5)} more`));
      continue;
    }
    const index = Number(entry);
    if (index === at) {
      shown = index;
      for (let part = 0; part < span; part++) bar.push(body.length + part);
    }
    body.push(...item(index));
  }
  // One row is enough to say it, whatever an item would take.
  if (count === 0 && empty !== undefined && depth > aside.length)
    body.push(theme.fg("dim", empty));
  while (body.length < depth - aside.length) body.push("");
  const lines = fill(
    section(
      inBorder(title, width),
      [...body.slice(0, depth - aside.length), ...aside],
      width,
      theme,
      {
        accent,
        focused,
        selected: focused ? bar : -1,
        height,
      },
    ),
    width,
    Math.max(0, height),
  );
  // Only a row with room for the cursor and something of what it names shows it.
  return { lines, shown: height >= 3 && width >= 6 ? shown : -1, room };
}

/** A text in its box, scrolled. */
export interface TextFrame {
  lines: string[];
  /** The rows the text has in the box: a page of it. */
  room: number;
  /** The offset that was drawn, never past the end. */
  offset: number;
  /** How many rows of the text are below what was drawn. */
  below: number;
}

export interface TextOptions extends BoxOptions {
  /**
   * Whether the bottom border counts the rows that are below. Default: it
   * does. A box that no key scrolls says nothing of it.
   */
  counted?: boolean;
}

/**
 * A text in a titled box, scrolled to `offset`: each of `text` is wrapped to
 * the box, an empty one is a blank row, and the bottom border counts the
 * rows that are below. Exactly the box's rows and columns.
 */
export function textBox(
  title: string,
  text: readonly string[],
  offset: number,
  theme: Theme,
  options: TextOptions,
): TextFrame {
  const { width, height, accent = "borderAccent", focused = false } = options;
  const depth = Math.max(0, height - 2);
  const aside = (options.aside ?? [])
    .slice(0, Math.max(0, depth - 1))
    .map((row) => wordsWithin(row, Math.max(0, width - 4)));
  const room = depth - aside.length;
  const columns = Math.max(1, width - 4);
  const wrapped = text.flatMap((row) =>
    row === "" ? [""] : wrapTextWithAnsi(row, columns),
  );
  const from = Math.min(
    Math.max(0, Math.floor(offset)),
    Math.max(0, wrapped.length - room),
  );
  const below = Math.max(0, wrapped.length - from - room);
  const body = wrapped.slice(from, from + room);
  while (body.length < room) body.push("");
  return {
    lines: fill(
      section(inBorder(title, width), [...body, ...aside], width, theme, {
        accent,
        focused,
        height,
        ...(below && options.counted !== false
          ? { foot: `${below} more below` }
          : {}),
      }),
      width,
      Math.max(0, height),
    ),
    room,
    offset: from,
    below,
  };
}

/** As wide as this, a screen has the preview beside its list, not below. */
export const BESIDE = 120;
/** The least rows either box is of use in, with its borders. */
const PREVIEW_FLOOR = 9;
const LIST_FLOOR = 7;

/**
 * Where a list and the preview of its selected row go in `width` by
 * `height`: beside each other from `BESIDE` columns, the list `beside` wide,
 * and under that the list above, as high as the `rows` it wants while the
 * preview keeps its floor. The list comes first: where both do not fit, it
 * is alone. What is selected changes nothing here, so nothing jumps as the
 * cursor moves.
 */
export function withPreview(
  width: number,
  height: number,
  list: { beside: number; rows: number },
): { list: Box; preview?: Box } {
  const alone = { list: { width, height } };
  if (height < PREVIEW_FLOOR) return alone;
  if (width >= BESIDE) {
    const left = Math.min(width, Math.max(0, list.beside));
    return {
      list: { width: left, height },
      preview: { width: width - left, height },
    };
  }
  const room = height - Math.max(PREVIEW_FLOOR, Math.floor(height * 0.4));
  if (room < Math.min(list.rows, LIST_FLOOR)) return alone;
  const rows = Math.min(list.rows, room);
  return {
    list: { width, height: rows },
    preview: { width, height: height - rows },
  };
}

/** Blocks of equal height side by side, row by row. */
export function beside(blocks: readonly string[][], height: number): string[] {
  return Array.from({ length: Math.max(0, height) }, (_, row) =>
    blocks.map((block) => block[row] ?? "").join(""),
  );
}

/**
 * The last row of a screen. On the left what acts now, the least needed
 * last: those that do not fit go whole. On the right the way out, which
 * never goes: of `right` the last part stays whatever the width, and the
 * ones before it go only once nothing is left of the left.
 */
export function hintRow(
  left: readonly string[],
  right: readonly string[],
  width: number,
  theme: Theme,
): string {
  const columns = Math.max(0, Math.floor(width));
  const out = [...right];
  // Alone, the right end needs only its own columns: the margin goes first.
  const fits = (parts: readonly string[], end: readonly string[]): boolean =>
    parts.length === 0
      ? visibleWidth(end.join(" · ")) <= columns
      : 1 +
          visibleWidth(parts.join(" · ")) +
          2 +
          visibleWidth(end.join(" · ")) +
          1 <=
        columns;
  const acts = [...left];
  while (acts.length && !fits(acts, out)) acts.pop();
  while (out.length > 1 && !fits([], out)) out.shift();
  const start = acts.length ? ` ${acts.join(" · ")}` : "";
  const end = out.join(" · ");
  const gap = Math.max(
    0,
    columns - visibleWidth(start) - visibleWidth(end) - 1,
  );
  const row =
    visibleWidth(end) + 1 <= columns
      ? `${start}${" ".repeat(gap)}${end} `
      : truncateToWidth(end, columns, "");
  return padTo(theme.fg("dim", row), columns);
}

/**
 * A whole screen: `body` in the rows over `hint`, which is the last row
 * whatever is above it and however few rows there are.
 */
export function screenOf(
  body: readonly string[],
  hint: string,
  width: number,
  height: number,
): string[] {
  if (height < 1) return [];
  return [...fill([...body], width, height - 1), padTo(hint, width)];
}

/** Exactly `height` rows of `width` columns: blank rows added, extra ones cut. */
export function fill(lines: string[], width: number, height: number): string[] {
  const out = lines
    .slice(0, Math.max(0, height))
    .map((line) => padTo(line, width));
  while (out.length < height) out.push(" ".repeat(width));
  return out;
}

/** A screen's shape, normalised once per render. */
export function shape(width: number, height: number): [number, number] {
  return [Math.max(0, Math.floor(width)), Math.max(0, Math.floor(height))];
}
