import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Spacer,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { pathWithin, plainText, wordsWithin } from "../layout/api.ts";
import { type ModeColor, paint, themeColor } from "../theme/api.ts";

/**
 * The one grammar of the chat's rows, ` Label  m text · detail`: who speaks
 * in a column of six, one cell for the state, then the text, which so starts
 * in the same column on every row. Everything that Orca draws into a chat
 * goes through here, and no module has a layout of its own.
 */

/** Who speaks in a row: the label as it is shown, in the color of the mode or the tools it belongs to. */
export interface RowSource {
  name: string;
  color: ModeColor;
}

/** The state a row's one cell shows; a plain success has none. */
export type RowMark = "runs" | "done" | "look" | "failed";

/** A mark that is no state: a sign of one column, in a color of its own. */
export interface RowSign {
  glyph: string;
  color: ModeColor;
}

/** What a row says, in plain text. */
export interface RowText {
  text: string;
  /** Said after the text, muted; the last one is the first to give way. */
  details?: readonly string[];
  mark?: RowMark;
  /** More lines to say under it even while it is closed, of a row that is marked `look` or `failed`. */
  under?: readonly string[];
  /** The text is a path: where it does not fit, its end stays. */
  file?: boolean;
  /** Something that changed nothing: drawn dim. */
  quiet?: boolean;
}

const MARKS: Record<RowMark, RowSign & { color: ThemeColor }> = {
  runs: { glyph: "…", color: "accent" },
  done: { glyph: "✓", color: "success" },
  look: { glyph: "!", color: "warning" },
  failed: { glyph: "✕", color: "error" },
};

/** The columns of a label. */
const LABEL = 6;

/** The label, a space, the cell of the state and a space. */
const LEAD = LABEL + 3;

/** The least columns in which a mark that has lost its label is beside its text: the mark, a space and two of the text. */
const MARKED = 4;

/** The key under which a component says what it drew last (`drewRow`). */
const DREW = Symbol.for("orca.pi/drew-row");

/**
 * What a component drew: a closed row of the log, which its neighbours of
 * the same kind touch; anything else, which stands apart; or no row at all.
 */
export type Drew = "closed" | "apart" | "nothing";

/** Has `component` say what it drew. */
export function drew(component: object, what: Drew): void {
  (component as { [DREW]?: Drew })[DREW] = what;
}

/** What `component` said it drew last, by `drew`: undefined for one that says nothing. */
export const drewOf = (component: object): Drew | undefined =>
  (component as { [DREW]?: Drew })[DREW];

/**
 * What `component` drew last, by what it said itself or what is in it: rows of
 * the log alone, no row at all, or anything that says nothing of itself, which
 * stands apart. Whatever is between rows says nothing.
 */
export function drewIn(component: Component): Drew {
  const said = drewOf(component);
  if (said !== undefined) return said;
  if (component instanceof Spacer) return "nothing";
  const { child, children } = component as {
    child?: Component;
    children?: unknown;
  };
  const parts = child ? [child] : children;
  if (!Array.isArray(parts)) return "apart";
  let drew: Drew = "nothing";
  for (const part of parts as (Component | null | undefined)[]) {
    // Another extension's component may call something else by that name.
    if (typeof part?.render !== "function") return "apart";
    const one = drewIn(part);
    if (one === "apart") return one;
    if (one === "closed") drew = one;
  }
  return drew;
}

/** A row that is not there, and takes no space. */
export const NOTHING: Component = { render: () => [], invalidate() {} };
drew(NOTHING, "nothing");

/** `rows` cut to `width` columns, for the odd row wrapping cannot fit. */
export function clipRows(rows: string[], width: number): string[] {
  const limit = Math.max(0, width);
  return rows.map((row) =>
    visibleWidth(row) > limit ? truncateToWidth(row, limit, "") : row,
  );
}

/** Where a row's text goes at a width. */
export interface RowFit {
  /** The empty columns before everything, and as many are kept behind it. */
  margin: string;
  /** What is before the text on its first line. */
  lead: string;
  /** What is before every other line. */
  hang: string;
  /** The columns left for the text. */
  room: number;
}

/**
 * The places of a row at `width`, with Pi's `pad` around it. The pad goes
 * when it leaves no room for a mark and its text, and the label when it would leave the text fewer
 * columns than it takes itself: a narrow row is its mark and its text.
 */
export function rowFit(
  theme: Theme,
  source: RowSource,
  mark: RowMark | RowSign | undefined,
  pad: number,
  width: number,
): RowFit {
  const padding = width - 2 * pad >= MARKED ? pad : 0;
  const inner = Math.max(1, width - 2 * padding);
  const margin = " ".repeat(padding);
  const sign = typeof mark === "string" ? MARKS[mark] : mark;
  const cell = sign
    ? paint(theme, themeColor(theme, sign.color), sign.glyph)
    : " ";
  const name = visibleWidth(source.name);
  const indent = LEAD + Math.max(0, name - LABEL);
  if (inner - indent >= indent) {
    const label = theme.bold(
      paint(theme, themeColor(theme, source.color), source.name),
    );
    const gap = " ".repeat(Math.max(0, LABEL - name) + 1);
    return {
      margin,
      lead: `${label}${gap}${cell} `,
      hang: margin + " ".repeat(indent),
      room: inner - indent,
    };
  }
  if (mark !== undefined && inner >= MARKED)
    return {
      margin,
      lead: `${cell} `,
      hang: `${margin}  `,
      room: inner - 2,
    };
  return { margin, lead: "", hang: margin, room: inner };
}

/** Whether a row holds an image, as Pi's Markdown draws one for a terminal that shows them: it has no text, and is never cut. */
export const isImage = (row: string): boolean =>
  row.includes("\x1b_G") || row.includes("\x1b]1337;File=");

const SEPARATOR = " · ";

/** A row's words in their colors. */
function styled(
  theme: Theme,
  row: RowText,
  text: string,
  details: readonly string[],
): string {
  const aside = details.map((detail) => SEPARATOR + detail).join("");
  return (
    theme.fg(row.quiet ? "dim" : "text", text) +
    (aside && theme.fg(row.quiet ? "dim" : "muted", aside))
  );
}

/** One line of plain text, whatever was in it; what is between its words stays, as a command may mean it. */
const flat = (text: string): string =>
  plainText(text)
    .replace(/\s*\n\s*/g, " ")
    .replaceAll("\t", "  ")
    .trim();

/** A row that has nothing to name, as a call without its arguments, begins with its first detail. */
const flatRow = (row: RowText) => {
  const [text = "", ...details] = [row.text, ...(row.details ?? [])]
    .map(flat)
    .filter(Boolean);
  return { text, details };
};

/** The whole of a row's words, wrapped under their first. */
function wrapped(
  theme: Theme,
  source: RowSource,
  row: RowText,
  pad: number,
  width: number,
): string[] {
  const { margin, lead, hang, room } = rowFit(
    theme,
    source,
    row.mark,
    pad,
    width,
  );
  const { text, details } = flatRow(row);
  const lines = wrapTextWithAnsi(styled(theme, row, text, details), room).map(
    (line, index) => (index === 0 ? margin + lead : hang) + line,
  );
  for (const more of row.under ?? [])
    for (const line of wrapTextWithAnsi(
      theme.fg("muted", plainText(more).replaceAll("\t", "  ")),
      room,
    ))
      lines.push(hang + line);
  // Where nothing fits beside it, what the row is about is still told.
  if (row.mark !== undefined && lead === "")
    lines.unshift(theme.fg(MARKS[row.mark].color, MARKS[row.mark].glyph));
  return clipRows(lines, width);
}

/**
 * A row that is not open: one line. What does not fit gives way from the end,
 * a detail at a time and whole, and then the text between two of its words.
 * A row that asks to be looked at, or that failed, is wrapped instead, so
 * that it never loses what to do.
 */
export function closedRow(
  theme: Theme,
  source: RowSource,
  row: RowText,
  pad: number,
  width: number,
): string[] {
  if (row.mark === "look" || row.mark === "failed")
    return wrapped(theme, source, row, pad, width);
  const { margin, lead, room } = rowFit(theme, source, row.mark, pad, width);
  const { text, details } = flatRow(row);
  const within = row.file ? pathWithin : wordsWithin;
  let used = visibleWidth(text);
  const shown: string[] = [];
  for (const detail of details) {
    used += visibleWidth(SEPARATOR + detail);
    if (used > room) break;
    shown.push(detail);
  }
  return clipRows(
    [margin + lead + styled(theme, row, within(text, room), shown)],
    width,
  );
}

/** The first line of a row that is open: all of its words, wrapped, since opening it shows what was left out. */
export const openedRow = wrapped;

/**
 * A file as Pi's renderers draw one, under a title of theirs or an empty row,
 * without those: the empty lines after them are the file's own.
 */
export class FileText implements Component {
  constructor(private readonly shown: Component) {}

  invalidate(): void {
    this.shown.invalidate();
  }

  render(width: number): string[] {
    const rows = this.shown.render(width);
    const blank = rows.findIndex((row) => plainText(row).trim() === "");
    return blank < 0 ? [] : rows.slice(blank + 1);
  }
}

/**
 * What hangs under the text of an open row: `part` at the columns the text
 * has, without the empty rows it begins and ends with; a `FileText`
 * keeps the first of them. A click on it goes on to it, at its own place.
 */
export class Hung implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly source: RowSource,
    private readonly part: Component,
    private readonly pad: number,
  ) {}

  private kept: { width: number; lines: string[]; skipped: number } | undefined;

  invalidate(): void {
    this.kept = undefined;
    this.part.invalidate();
  }

  private columns(width: number) {
    const { hang, room } = rowFit(
      this.theme,
      this.source,
      undefined,
      this.pad,
      width,
    );
    return { hang, room };
  }

  /** A long part is laid out once per width, not once per frame. */
  render(width: number): string[] {
    if (this.kept?.width === width) return this.kept.lines;
    const { hang, room } = this.columns(width);
    const rows = this.part.render(room);
    // The empty rows about an image are the place it is drawn over.
    const image = rows.some(isImage);
    const said = (row: string) => image || plainText(row).trim() !== "";
    const some = rows.findIndex(said);
    const first = some > 0 && this.part instanceof FileText ? 0 : some;
    const lines =
      first < 0
        ? []
        : rows
            .slice(first, rows.findLastIndex(said) + 1)
            .flatMap((row) =>
              isImage(row) ? [hang + row] : clipRows([hang + row], width),
            );
    this.kept = { width, lines, skipped: Math.max(0, first) };
    return lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.part.handleMouse) return undefined;
    const { hang, room } = this.columns(event.width);
    const x = event.x - hang.length;
    if (x < 0 || x >= room) return undefined;
    const result = this.part.handleMouse({
      ...event,
      x,
      y: event.y + (this.kept?.skipped ?? 0),
      width: room,
    });
    // It may draw another thing now.
    this.kept = undefined;
    return result;
  }
}

/** Lines of text, each wrapped to its columns; what is hung under a row is drawn by this where it is no component of its own. */
export class Lines implements Component {
  constructor(private readonly lines: readonly string[]) {}

  invalidate(): void {}

  render(width: number): string[] {
    return this.lines.flatMap((line) =>
      line === "" ? [""] : wrapTextWithAnsi(line, Math.max(1, width)),
    );
  }
}

/** What a `ChatRow` draws, asked for whenever it is drawn anew. */
export interface RowContent {
  row: RowText;
  /** The row is open: all of its words are shown. */
  opened?: boolean;
  /** What hangs under it. */
  body?: readonly Component[];
}

/**
 * A row whose content is known: closed one line of the log, else the line
 * with its body hung under it. Drawn once per width.
 */
export class ChatRow implements Component {
  private kept: { width: number; pad: number; lines: string[] } | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly source: RowSource,
    private readonly content: RowContent,
    /** Pi's `outputPad`; asked each time where who draws it is not told. */
    private readonly pad: number | (() => number) = rowPad,
  ) {}

  invalidate(): void {
    this.kept = undefined;
    for (const part of this.content.body ?? []) part.invalidate();
  }

  render(width: number): string[] {
    const pad = typeof this.pad === "number" ? this.pad : this.pad();
    if (this.kept?.width === width && this.kept.pad === pad)
      return this.kept.lines;
    const { row, opened, body = [] } = this.content;
    const lines = (opened ? openedRow : closedRow)(
      this.theme,
      this.source,
      row,
      pad,
      width,
    );
    const head = lines.length;
    for (const part of body)
      lines.push(...new Hung(this.theme, this.source, part, pad).render(width));
    // A heading with nothing under it is a line of the log, opened or not.
    drew(this, lines.length > head ? "apart" : "closed");
    this.kept = { width, pad, lines };
    return lines;
  }
}

/** Pi's default `outputPad`. */
let shownPad = 1;

/**
 * Pi's `outputPad` as the chat that is drawn has it. Pi tells it to the
 * renderer of a tool and of a message, and not to that of an entry: who
 * draws the chat says it here (`setRowPad`) before the entries are drawn.
 */
export const rowPad = (): number => shownPad;

export function setRowPad(pad: number): void {
  shownPad = pad;
}
