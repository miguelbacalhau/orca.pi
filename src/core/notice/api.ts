import type {
  ExtensionAPI,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type ModeColor, paint, themeColor } from "../theme/api.ts";

/**
 * What a caught `error` says, for a line the user reads: an `Error`'s
 * message without the `Error: ` its string form leads with, which pi's own
 * error display already adds.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `text` without the user and password of any URL in it: what git or gh
 * printed, or a command line, before it is shown, stored or given to a model.
 */
export function withoutCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1");
}

/**
 * Who speaks in the transcript: the name the chip shows uppercased, in the
 * color of the mode that owns it, so a line in the chat reads as the same
 * voice as the mode box in the editor.
 */
export interface NoticeSource {
  name: string;
  color: ModeColor;
}

/** `quiet` is a decision that changed nothing: no glyph, drawn dim. */
export type NoticeLevel = "info" | "success" | "warning" | "error" | "quiet";

/** What a notice entry persists: its owner's renderer supplies the source. */
export interface NoticeData {
  level: NoticeLevel;
  /** The first line is the headline; any further lines are its detail. */
  text: string;
  /** What it tells of, for who must look whether that was told. */
  id?: string;
  /**
   * What its row says while it is closed, where that is less than `text`,
   * which the opened row says whole. Whoever else reads a notice reads `text`.
   */
  closed?: string;
}

/** A notice as its row says it: `closed` until it is opened, where it has one. */
export function shownNotice(data: NoticeData, expanded: boolean): NoticeData {
  return {
    level: data.level,
    text:
      !expanded && typeof data.closed === "string" ? data.closed : data.text,
  };
}

/** Each level's glyph after the chip, and the color of the headline. */
const LEVELS: Record<
  NoticeLevel,
  { glyph?: { text: string; color: ThemeColor }; headline: ThemeColor }
> = {
  info: { headline: "text" },
  quiet: { headline: "dim" },
  success: { glyph: { text: "✓", color: "success" }, headline: "text" },
  warning: { glyph: { text: "!", color: "warning" }, headline: "warning" },
  error: { glyph: { text: "✕", color: "error" }, headline: "error" },
};

/** The source's name as a solid chip in its color. */
export function chip(theme: Theme, source: NoticeSource): string {
  return theme.bold(
    theme.inverse(
      paint(
        theme,
        themeColor(theme, source.color),
        ` ${source.name.toUpperCase()} `,
      ),
    ),
  );
}

/**
 * Where a chip-led block's text goes at `width`: the margin and lead before
 * its first row, the indent of every other row, and the columns left for
 * text. The pad goes when it leaves no column, and the lead when it would
 * leave the text fewer columns than it takes itself, so a narrow block is
 * its text alone.
 */
export function chipFit(
  lead: string,
  pad: number,
  width: number,
): { lead: string; margin: string; hang: string; room: number } {
  const padding = width - 2 * pad >= 1 ? pad : 0;
  const inner = Math.max(1, width - 2 * padding);
  const indent = visibleWidth(lead);
  const shown = inner - indent >= indent ? lead : "";
  const margin = " ".repeat(padding);
  return {
    lead: shown,
    margin,
    hang: margin + " ".repeat(visibleWidth(shown)),
    room: inner - visibleWidth(shown),
  };
}

/** `rows` cut to `width` columns, for the odd row wrapping cannot fit. */
export function clipRows(rows: string[], width: number): string[] {
  const limit = Math.max(0, width);
  return rows.map((row) =>
    visibleWidth(row) > limit ? truncateToWidth(row, limit, "") : row,
  );
}

/**
 * A chip-led block: `lead` before the headline's first row, and every other
 * row — the headline's wraps and each detail line — hung under the
 * headline's first column, so the chip stands alone in its column.
 */
export class ChipLines implements Component {
  constructor(
    private readonly lead: string,
    private readonly headline: string,
    private readonly detail: readonly string[] = [],
    private readonly pad = 0,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const { lead, margin, hang, room } = chipFit(this.lead, this.pad, width);
    const rows = wrapTextWithAnsi(this.headline, room).map(
      (row, index) => (index === 0 ? margin + lead : hang) + row,
    );
    for (const line of this.detail)
      for (const row of wrapTextWithAnsi(line, room)) rows.push(hang + row);
    return clipRows(rows, width);
  }
}

/** An empty row, as the padding of Pi's tool box. */
export const BOX_PADDING: Component = { render: () => [""], invalidate() {} };

/** The state Pi's tool box shows by its background. */
export interface BoxState {
  /** Pi's `outputPad` setting. */
  pad: number;
  partial: boolean;
  failed: boolean;
}

/**
 * The rows of the box Pi puts around a tool's renderers, around `parts`: for
 * a row that draws itself (`renderShell: "self"`), since Pi's box keeps an
 * empty row where its renderers draw nothing. The box has no padding above
 * and below: a part that wants a row of it names `BOX_PADDING`.
 */
export function boxRows(
  theme: Theme,
  { pad, partial, failed }: BoxState,
  parts: readonly Component[],
  width: number,
): string[] {
  const tone = partial
    ? "toolPendingBg"
    : failed
      ? "toolErrorBg"
      : "toolSuccessBg";
  const box = new Box(pad, 0, (row) => theme.bg(tone, row));
  for (const part of parts) box.addChild(part);
  return box.render(width).slice();
}

/** One notice drawn: the chip, the level's glyph, the headline, then the detail dimmed. */
export function renderNotice(
  theme: Theme,
  source: NoticeSource,
  data: NoticeData,
  pad = 1,
): Component {
  const [headline = "", ...detail] = data.text.split("\n");
  const { glyph, headline: color } = LEVELS[data.level];
  const lead = `${chip(theme, source)} ${glyph === undefined ? "" : `${theme.fg(glyph.color, glyph.text)} `}`;
  return new ChipLines(
    lead,
    theme.fg(color, headline),
    detail.map((line) => theme.fg("muted", line)),
    pad,
  );
}

/** Whether a custom entry's data is a notice's. */
export function isNoticeData(data: unknown): data is NoticeData {
  const candidate = data as Partial<NoticeData> | undefined;
  return (
    typeof candidate?.text === "string" &&
    typeof candidate.level === "string" &&
    Object.hasOwn(LEVELS, candidate.level)
  );
}

/**
 * Registers how `customType` entries draw: as notices of `source`. A notice
 * is a session entry, never a message, so it stays in the transcript across
 * `/resume` without ever reaching the model.
 */
export function registerNotices(
  pi: Pick<ExtensionAPI, "registerEntryRenderer">,
  customType: string,
  source: NoticeSource,
): void {
  pi.registerEntryRenderer<NoticeData>(customType, (entry, options, theme) =>
    isNoticeData(entry.data)
      ? renderNotice(theme, source, shownNotice(entry.data, options.expanded))
      : undefined,
  );
}

let heard: ((text: string, level: NoticeLevel) => void) | undefined;
/** Hands every notice to `listener` too, for when the chat is covered. */
export function onNotice(listener: typeof heard): void {
  heard = listener;
}

/**
 * Records a lasting outcome — a run that finished, a worktree removed, a pull
 * request opened — as a `customType` notice. Transient progress and replies
 * to a query stay `ctx.ui.notify`. `more` is what else its entry keeps, for
 * the renderer of its owner: `closed`, or a field of the owner's own.
 */
export function announce(
  pi: ExtensionAPI,
  customType: string,
  text: string,
  level: NoticeLevel = "info",
  id?: string,
  more: object = {},
): void {
  pi.appendEntry<NoticeData>(customType, {
    ...more,
    level,
    text,
    ...(id === undefined ? {} : { id }),
  });
  heard?.(text, level);
}
