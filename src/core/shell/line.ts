import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { chip, chipFit, clipRows, type NoticeSource } from "../notice/api.ts";
import type { CallGroup } from "./groups.ts";

/** What a call says on the one row its reply's calls share. */
export interface CallLine {
  /** The call itself, in a line: a command, a file. */
  text: string;
  /** What of it the line leaves out, said dimly where there is room. */
  more?: string;
  /** The whole reply's calls, once it is over: `7 commands`. */
  all(count: number): string;
}

/**
 * The row of a call that is not open, without a box: the chip and one line.
 * Of a reply's calls only the last draws it, the others nothing: the call
 * itself when it is the only one (with a mark when it failed), `7 · call`
 * while the reply goes on, a dim `7 commands · 1 failed` after it. A call
 * nobody groups (`group` undefined) is alone.
 */
export function replyLine(
  theme: Theme,
  source: NoticeSource,
  row: { pad: number; failed: boolean },
  width: number,
  group: CallGroup | undefined,
  line: CallLine,
): string[] {
  if (group && !group.last) return [];
  const alone = !group || group.count === 1;
  const mark = alone && row.failed ? `${theme.fg("error", "✕")} ` : "";
  const { lead, margin, room } = chipFit(
    `${chip(theme, source)} ${mark}`,
    row.pad,
    width,
  );
  if (group && !alone && !group.working) {
    const failed = group.failed ? ` · ${group.failed} failed` : "";
    const said = truncateToWidth(
      `${line.all(group.count)}${failed}`,
      room,
      "…",
    );
    return clipRows([margin + lead + theme.fg("dim", said)], width);
  }
  const count = alone ? "" : `${group.count} · `;
  const left = room - visibleWidth(count);
  const more = line.more ?? "";
  const shown = visibleWidth(more) * 2 < left ? more : "";
  const text = truncateToWidth(
    line.text,
    Math.max(0, left - visibleWidth(shown)),
    "…",
  );
  return clipRows(
    [
      margin +
        lead +
        (count && theme.fg("dim", count)) +
        theme.fg("toolTitle", text) +
        (shown && theme.fg("dim", shown)),
    ],
    width,
  );
}
