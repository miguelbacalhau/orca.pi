import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  fill,
  hints,
  padTo,
  plainText,
  shape,
  windowed,
  wordsWithin,
} from "../../core/layout/api.ts";
import { SCROLL_HINT } from "../../core/modal/api.ts";
import { age, type Listed, URGENCY } from "../../core/notifications/api.ts";
import { type ModeColor, paint, themeColor } from "../../core/theme/api.ts";

/** The color of the mode: what waits is said in the footer's own accent. */
export const ACCENT: ModeColor = "accent";

export interface ListView {
  items: readonly Listed[];
  /** The key under the cursor; undefined is the first row. */
  selected?: string;
  /** One line about the last key, such as why something stays. */
  note?: string;
  /** The time the ages are told at. */
  now: number;
}

/** What a source or a model wrote: one line of it, without what a terminal would obey. */
const clean = (text: string): string =>
  plainText(text).replace(/\s+/g, " ").trim();

const KEYS = `enter open · x hide · ${SCROLL_HINT} · esc back`;
/** Columns between two cells of a row. */
const GAP = 2;
/** Below this many columns a row keeps its title and gives up the reason. */
const NARROW = 60;

/**
 * The list: how many there are, and a row for each, the newest first: its
 * urgency as a symbol in its color, its source in the color of that, what
 * it is about, why it is here and since when. Exactly `height` rows, with
 * the key of the one whose row it drew the cursor on (`shown`), if it drew
 * one, and how many rows the items got (`room`).
 */
export function renderList(
  view: ListView,
  width: number,
  height: number,
  theme: Theme,
): { lines: string[]; shown?: string; room: number } {
  const [columns, rows] = shape(width, height);
  const { items } = view;
  const ink = themeColor(theme, ACCENT);
  const top = truncateToWidth(
    ` ${paint(theme, ink, "NOTIFICATIONS")}${items.length ? `  ${items.length}` : ""}`,
    columns,
  );
  const note =
    view.note === undefined
      ? []
      : [theme.fg("warning", truncateToWidth(` ${clean(view.note)}`, columns))];
  const foot = hints(KEYS, columns, theme);
  // The heading, a blank row under the items, the note and the keys.
  const depth = Math.max(0, rows - 3 - note.length);
  const sources = Math.max(0, ...items.map(({ source }) => source.length));
  const ages = items.map(({ since }) =>
    since === undefined ? "" : age(since, view.now),
  );
  const aged = Math.max(0, ...ages.map((text) => text.length));
  // The cursor's mark, the symbol, the source, and the age at the end.
  const fixed = 1 + 2 + 2 + sources + GAP + (aged ? GAP + aged : 0);
  const free = Math.max(0, columns - fixed);
  const titles = items.map(({ title }) => clean(title));
  const widest = Math.max(0, ...titles.map((title) => visibleWidth(title)));
  const narrow = columns < NARROW;
  const reasons = items.map(({ reason }) => clean(reason));
  const wordiest = Math.max(0, ...reasons.map((text) => visibleWidth(text)));
  // The title has what it needs while the reasons have theirs, and half of
  // what is free at the least.
  const titled = narrow
    ? free
    : Math.min(
        widest,
        Math.max(Math.floor((free - GAP) / 2), free - GAP - wordiest, 0),
      );
  const reasoned = narrow ? 0 : Math.max(0, free - titled - GAP);
  const cursor =
    view.selected === undefined
      ? Math.min(0, items.length - 1)
      : items.findIndex((item) => item.key === view.selected);
  const drawn = items.map((item, index) => {
    const { symbol, color } = URGENCY[item.urgency];
    const cells = [
      padTo(wordsWithin(titles[index] ?? "", titled), titled),
      ...(reasoned
        ? [
            theme.fg(
              "muted",
              padTo(wordsWithin(reasons[index] ?? "", reasoned), reasoned),
            ),
          ]
        : []),
      ...(aged ? [theme.fg("dim", (ages[index] ?? "").padStart(aged))] : []),
    ];
    return truncateToWidth(
      ` ${index === cursor ? paint(theme, ink, "▸") : " "} ${theme.fg(color, symbol)} ${paint(
        theme,
        themeColor(theme, item.color),
        item.source.padEnd(sources),
      )}${" ".repeat(GAP)}${cells.join(" ".repeat(GAP))}`,
      columns,
    );
  });
  const shown = windowed(drawn, cursor, depth, (count) =>
    theme.fg("dim", `     … ${count} more`),
  );
  const body =
    depth < 1
      ? []
      : shown.rows.length
        ? shown.rows
        : [
            theme.fg(
              "dim",
              truncateToWidth("   Nothing waits for you.", columns),
            ),
          ];
  const under = depth >= 1 && shown.selected >= 0 ? items[cursor] : undefined;
  return {
    // The keys stay on the last row, whatever is above them.
    lines: fill(
      [
        ...fill([top, ...body, "", ...note], columns, Math.max(0, rows - 1)),
        foot,
      ],
      columns,
      rows,
    ),
    // Only a row with room for what names the item shows it.
    ...(under && free > 0 ? { shown: under.key } : {}),
    room: depth,
  };
}
