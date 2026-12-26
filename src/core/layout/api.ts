import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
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
 * The same by characters, for a text of any length that is kept: at most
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
  /** The highlighted row, `-1` for none. */
  selected?: number;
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
  } = options;
  const inner = Math.max(0, width - 2);
  const border = (text: string) =>
    paint(theme, focused ? accent : "borderMuted", text);
  const label = truncateToWidth(` ${title} `, inner, "");
  const lines = [
    border("┌") +
      theme.bold(theme.fg("text", label)) +
      border(`${"─".repeat(Math.max(0, inner - visibleWidth(label)))}┐`),
  ];
  for (let index = 0; index < height - 2; index++) {
    const row = padTo(` ${rows[index] ?? ""}`, inner);
    lines.push(
      border("│") + (index === selected ? highlight(row) : row) + border("│"),
    );
  }
  lines.push(border(`└${"─".repeat(inner)}┘`));
  return lines.map((line) => padTo(line, width));
}

/** Exactly `height` rows of `width` columns: blank rows added, extra ones cut. */
export function fill(lines: string[], width: number, height: number): string[] {
  const out = lines
    .slice(0, Math.max(0, height))
    .map((line) => padTo(line, width));
  while (out.length < height) out.push(" ".repeat(width));
  return out;
}

/**
 * The row that says which keys a screen has, parted by ` · ` and the least
 * needed last: those that do not fit in `width` go whole.
 */
export function hints(text: string, width: number, theme: Theme): string {
  const parts = text.split(" · ");
  while (parts.length > 1 && visibleWidth(parts.join(" · ")) + 1 > width)
    parts.pop();
  return truncateToWidth(theme.fg("dim", ` ${parts.join(" · ")}`), width);
}

/** A screen's shape, normalised once per render. */
export function shape(width: number, height: number): [number, number] {
  return [Math.max(0, Math.floor(width)), Math.max(0, Math.floor(height))];
}
