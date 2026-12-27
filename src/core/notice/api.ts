import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { paint, themeColor } from "../theme/api.ts";
import { ChatRow, Lines, type RowMark, type RowSource } from "./row.ts";

export { namedFiles, renderList } from "./list.ts";
export {
  ChatRow,
  clipRows,
  closedRow,
  type Drew,
  drew,
  drewOf,
  FileText,
  Hung,
  isImage,
  Lines,
  NOTHING,
  openedRow,
  type RowContent,
  type RowFit,
  type RowMark,
  type RowSource,
  type RowText,
  rowFit,
  rowPad,
  setRowPad,
} from "./row.ts";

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

/** `quiet` is a decision that changed nothing: no mark, drawn dim. */
export type NoticeLevel = "info" | "success" | "warning" | "error" | "quiet";

/** What a notice entry persists: its owner's renderer supplies the source. */
export interface NoticeData {
  level: NoticeLevel;
  /** The first line is the headline; any further lines are its detail. */
  text: string;
  /** What it tells of, for who must look whether that was told. */
  id?: string;
  /**
   * What its row says while it is closed, all of it and wrapped where it is
   * long: for what the user has to read or may act on. Whoever else reads a
   * notice reads `text`, which the opened row says whole.
   */
  closed?: string;
}

/** The source's name as a solid chip in its color. */
export function chip(theme: Theme, source: RowSource): string {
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

/** The mark each level has in its row; a notice that only informs has none. */
const MARKS: Record<NoticeLevel, RowMark | undefined> = {
  info: undefined,
  quiet: undefined,
  success: "done",
  warning: "look",
  error: "failed",
};

/**
 * What a notice's row says: until it is opened `closed`, where it has one.
 * One without it says all of a warning or a failure, which may hold what to
 * do, and of anything else the first line, which is the finding, and which
 * its row cuts to one line of the chat.
 */
export function shownNotice(data: NoticeData, expanded: boolean): NoticeData {
  const closed =
    typeof data.closed === "string"
      ? data.closed
      : MARKS[data.level] === "look" || MARKS[data.level] === "failed"
        ? data.text
        : (data.text.split("\n")[0] ?? "");
  return { level: data.level, text: expanded ? data.text : closed };
}

/** A line's parts, as its row takes them: the finding with what it is about, then what may give way. */
export function rowParts(line: string): { text: string; details: string[] } {
  const [finding = "", about, ...details] = line.split(" · ");
  return {
    text: about === undefined ? finding : `${finding} · ${about}`,
    details,
  };
}

/**
 * One notice drawn, as it is shown closed or opened: its first line as a row
 * with the level's mark, and what else it says then hung under that.
 */
export function renderNotice(
  theme: Theme,
  source: RowSource,
  data: NoticeData,
  expanded = false,
  pad?: number,
): Component {
  const [headline = "", ...rest] = shownNotice(data, expanded).text.split("\n");
  const mark = MARKS[data.level];
  return new ChatRow(
    theme,
    source,
    {
      row: {
        ...rowParts(headline),
        ...(mark ? { mark } : {}),
        quiet: data.level === "quiet",
      },
      // What went well is one line, whatever it keeps for its opened row.
      opened:
        expanded ||
        (data.closed !== undefined &&
          (data.level !== "success" || rest.length > 0)),
      body: rest.length
        ? [new Lines(rest.map((line) => theme.fg("muted", line)))]
        : [],
    },
    pad,
  );
}

/** Whether a custom entry's data is a notice's. */
export function isNoticeData(data: unknown): data is NoticeData {
  const candidate = data as Partial<NoticeData> | undefined;
  return (
    typeof candidate?.text === "string" &&
    typeof candidate.level === "string" &&
    Object.hasOwn(MARKS, candidate.level)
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
  source: RowSource,
): void {
  pi.registerEntryRenderer<NoticeData>(customType, (entry, options, theme) =>
    isNoticeData(entry.data)
      ? renderNotice(theme, source, entry.data, options.expanded)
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
