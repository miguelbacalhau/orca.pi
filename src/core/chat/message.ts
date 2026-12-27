import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type MarkdownTheme,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { plainText } from "../layout/api.ts";
import {
  clipRows,
  closedRow,
  isImage,
  Lines,
  openedRow,
  type RowSource,
  type RowText,
  rowFit,
} from "../notice/api.ts";
import { USER_COLOR } from "../theme/api.ts";

/** The user's voice: their messages, and the commands they run with `!`. */
export const USER: RowSource = { name: "User", color: USER_COLOR };

/** Rows on the band that sets apart what the user typed. */
const banded = (theme: Theme, rows: readonly string[], width: number) =>
  clipRows([...rows], width).map((row) =>
    theme.bg(
      "userMessageBg",
      row + " ".repeat(Math.max(0, width - visibleWidth(row))),
    ),
  );

/** Markdown whose first row is no text a word can be put before: a heading, a list, code, a table. */
const BLOCK =
  /^(?: {0,3}(?:#{1,6}(?:\s|$)|[-+*](?:\s|$)|\d{1,9}[.)](?:\s|$)|>|```|~~~|\||\$\$|\\\[|<|(?:[-*_][ \t]*){3,}(?:\n|$))| {4}|\t|[^\n]+\n {0,3}(?:=+|[ \t:|-]*-[ \t:|-]*)(?:\n|$))/;

export interface MessageLook {
  source: RowSource;
  text: string;
  markdown: MarkdownTheme;
  pad: number;
  /** What becomes of the text before it is laid out, at the columns it gets. */
  transform?(text: string, columns: number): string;
  /** A word before the text, muted: how it was sent. */
  aside?: string | undefined;
}

/**
 * A message in the rows' grammar: the label on its own first line and all of
 * it, headings, lists and code included, hung under where its text begins.
 */
export class Message implements Component {
  private readonly body: Markdown;
  private kept: { width: number; lines: string[] } | undefined;
  /** Whether the aside is a line of its own, by the text as it was last laid out. */
  private alone = false;

  constructor(
    private readonly theme: Theme,
    private readonly look: MessageLook,
  ) {
    this.body = new Markdown(
      look.text,
      0,
      0,
      look.markdown,
      { color: (text) => theme.fg("userMessageText", text) },
      {
        preserveOrderedListMarkers: true,
        preserveBackslashEscapes: true,
        transform: (text, columns) => this.laid(text, columns),
      },
    );
  }

  private laid(given: string, columns: number): string {
    const { transform, aside } = this.look;
    const text = (transform?.(given, columns) ?? given).replace(
      /^(?:[ \t]*\n)+/,
      "",
    );
    this.alone =
      aside !== undefined && (text.trim() === "" || BLOCK.test(text));
    return aside === undefined || this.alone ? text : `${aside} · ${text}`;
  }

  invalidate(): void {
    this.kept = undefined;
    this.body.invalidate();
  }

  render(width: number): string[] {
    if (this.kept?.width === width) return this.kept.lines;
    const theme = this.theme;
    const look = this.look;
    const { margin, lead, hang, room } = rowFit(
      theme,
      look.source,
      undefined,
      look.pad,
      width,
    );
    const rows = [...this.body.render(room)];
    // The empty rows about an image are the place it is drawn over.
    const image = rows.some(isImage);
    const said = (row: string) => image || plainText(row).trim() !== "";
    while (rows.length && !said(rows[0] ?? "")) rows.shift();
    while (rows.length && !said(rows.at(-1) ?? "")) rows.pop();
    if (look.aside !== undefined) {
      if (this.alone)
        rows.unshift(
          theme.fg("muted", rows.length ? `${look.aside} ·` : look.aside),
        );
      else if (rows[0] !== undefined) {
        // Colored once it is laid out: Markdown would read the color as text.
        const [ink = ""] = theme.fg("userMessageText", "\0").split("\0");
        rows[0] = rows[0].replace(
          `${look.aside} · `,
          (words) => theme.fg("muted", words) + ink,
        );
      }
    }
    // An image has a place of its own on the screen: nothing goes beside it.
    const lines = image
      ? [...banded(theme, [margin + lead], width), ...rows]
      : banded(
          theme,
          rows.map((row, index) => (index === 0 ? margin + lead : hang) + row),
          width,
        );
    this.kept = { width, lines };
    return lines;
  }
}

/** The rows of output shown under a command of the user's that is not opened. */
const TAIL = 10;

export interface CommandLook {
  command: string;
  /** Its output as far as it is kept, in lines. */
  output: readonly string[];
  state: "runs" | "done" | "failed" | "cancelled";
  exitCode?: number | undefined;
  /** What the key that stops it is called. */
  cancel: string;
  /** Typed with `!!`: the model is told nothing of it. */
  untold: boolean;
  /** What to say where only the end of the output is kept. */
  cut?: string | undefined;
  opened: boolean;
  pad: number;
}

/** What the user ran with `!`, with the end of its output, or all of it once it is opened. */
export class Command implements Component {
  private kept: { width: number; lines: string[] } | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly look: CommandLook,
  ) {}

  invalidate(): void {
    this.kept = undefined;
  }

  render(width: number): string[] {
    if (this.kept?.width === width) return this.kept.lines;
    const theme = this.theme;
    const look = this.look;
    const { state, untold, exitCode, opened } = look;
    const [first = "", ...rest] = look.command
      .replace(/\s+$/, "")
      .replaceAll("\t", "  ")
      .split("\n");
    const row: RowText = {
      // With a sign that it goes on, also where there is no room for how far.
      text: `${untold ? "!!" : "!"} ${first}${rest.length && !opened ? " …" : ""}`,
      details: [
        ...(rest.length && !opened
          ? [`${rest.length} more line${rest.length === 1 ? "" : "s"}`]
          : []),
        ...(state === "failed" ? [`exit ${exitCode}`] : []),
        ...(state === "cancelled" ? ["cancelled"] : []),
        ...(state === "runs" ? [`${look.cancel} to cancel`] : []),
        ...(untold ? ["the model does not get it"] : []),
      ],
      ...(state === "done"
        ? {}
        : { mark: state === "cancelled" ? "look" : state }),
    };
    const { hang, room } = rowFit(theme, USER, undefined, look.pad, width);
    let end = look.output.length;
    while (end > 0 && !look.output[end - 1]?.trim()) end--;
    const from = opened ? 0 : Math.max(0, end - TAIL);
    const shown = look.output
      .slice(from, end)
      .map((line) => plainText(line).replaceAll("\t", "   ").trimEnd());
    const muted = (text: string) => theme.fg("muted", text);
    const under = [
      ...(opened
        ? new Lines(
            rest.map((line) => line && theme.fg("text", plainText(line))),
          ).render(room)
        : []),
      ...(from > 0
        ? new Lines([
            muted(`… ${from} more ${from === 1 ? "line" : "lines"}`),
          ]).render(room)
        : []),
      ...(opened
        ? new Lines(shown.map((line) => line && muted(line))).render(room)
        : shown.map((line) => muted(truncateToWidth(line, room, "…")))),
      ...(look.cut === undefined
        ? []
        : new Lines([muted(look.cut)]).render(room)),
    ];
    const lines = banded(
      theme,
      [
        ...(opened ? openedRow : closedRow)(theme, USER, row, look.pad, width),
        ...under.map((line) => hang + line),
      ],
      width,
    );
    this.kept = { width, lines };
    return lines;
  }
}
