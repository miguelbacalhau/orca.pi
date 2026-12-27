import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  listBox,
  padTo,
  plainText,
  screenOf,
  shape,
  wordsWithin,
} from "../../core/layout/api.ts";
import {
  type KeyGroup,
  type ModeContext,
  screenHints,
} from "../../core/modal/api.ts";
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

/** Columns between two cells of a row. */
const GAP = 2;
/** From this many columns a row has its reason beside its title; under it, on a row of its own. */
const WIDE = 100;

/**
 * The keys of the list, for the notification `item` they would act on:
 * `enter` opens whatever it is about, and `x` is offered only for one that
 * its source lets the user hide; on another it says why that one stays,
 * which is an answer and no offer. `acts` is what the mode does for each.
 */
export function listKeys(
  item: Listed | undefined,
  acts: { open?(mode: ModeContext): void; hide?(mode: ModeContext): void } = {},
): KeyGroup[] {
  return [
    {
      title: "A notification",
      keys: [
        {
          keys: ["enter"],
          does: "open what it is about, in its own mode or its chat",
          hint: "open",
          on: item !== undefined,
          ...(acts.open ? { run: acts.open } : {}),
        },
        {
          keys: ["x"],
          does: "hide it, where it may be hidden; else say why it stays",
          ...(item?.dismiss ? { hint: "hide" } : {}),
          on: item !== undefined,
          ...(acts.hide ? { run: acts.hide } : {}),
        },
      ],
    },
  ];
}

/**
 * The list in its box: how many there are and how many need the user in
 * its title, and an item for each, as the list has them: its urgency as a
 * symbol in its color, its source in the color of that, what it is about,
 * why it is here and since when. One the user has seen is dim, and no part
 * of how many need them. On a narrow screen the reason has a row
 * of its own, or where the box is too short for that what its title leaves
 * of the one row. What the last key came to is the box's last row. Exactly
 * `height` rows, with the key of the one whose row it drew the cursor on
 * (`shown`), if it drew one, and how many items a page has (`room`).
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
  // What they have seen calls for them no more.
  const needing = items.filter(
    ({ urgency, seen }) => urgency === "needs" && !seen,
  ).length;
  const title = [
    "Notifications",
    ...(items.length ? [String(items.length)] : []),
    ...(needing
      ? [
          theme.fg(
            URGENCY.needs.color,
            `${needing} need${needing === 1 ? "s" : ""} you`,
          ),
        ]
      : []),
  ].join(" · ");
  const wide = columns >= WIDE;
  // Between the borders: a column either side, and the cursor's two.
  const inner = Math.max(0, columns - 6);
  const sources = Math.max(0, ...items.map(({ source }) => source.length));
  const ages = items.map(({ since }) =>
    since === undefined ? "" : age(since, view.now),
  );
  const aged = Math.max(0, ...ages.map((text) => text.length));
  // The symbol, the source, and the age at the end.
  const lead = 2 + sources + GAP;
  const free = Math.max(0, inner - lead - (aged ? GAP + aged : 0));
  const titles = items.map(({ title }) => clean(title));
  const reasons = items.map(({ reason }) => clean(reason));
  const widest = Math.max(0, ...titles.map((text) => visibleWidth(text)));
  const wordiest = Math.max(0, ...reasons.map((text) => visibleWidth(text)));
  // Under each other an item has two rows, where the box has them beside
  // what is said of the last key: a shorter one has one row for each.
  const two =
    !wide && Math.max(0, rows - 3) - (view.note === undefined ? 0 : 1) >= 2;
  // The title and the reason share a row on a wide screen, and where an item
  // has one row alone: a title may be that of several, and the reason is
  // what tells them apart.
  const shared = wide || !two;
  // Beside each other on a wide screen the title has what it needs while
  // the reasons have theirs, and half of what is free at the least, in two
  // columns. On a narrow one each row is by itself: its title first, and
  // its reason in what that leaves, so a long title of another row takes
  // nothing from it.
  const column = Math.min(
    widest,
    Math.max(Math.floor((free - GAP) / 2), free - GAP - wordiest, 0),
  );
  const titledAt = (index: number): number =>
    wide
      ? column
      : shared
        ? Math.min(visibleWidth(titles[index] ?? ""), free)
        : free;
  const reasonedAt = (index: number): number =>
    shared
      ? Math.max(0, free - titledAt(index) - GAP)
      : Math.max(0, inner - lead);
  const drawn = items.flatMap((item, index) => {
    const { symbol, color } = URGENCY[item.urgency];
    // One the user has seen is dim all over: only its words say what it is.
    const seen = item.seen === true;
    const head = `${theme.fg(seen ? "dim" : color, symbol)} ${
      seen
        ? theme.fg("dim", item.source.padEnd(sources))
        : paint(
            theme,
            themeColor(theme, item.color),
            item.source.padEnd(sources),
          )
    }${" ".repeat(GAP)}`;
    const titled = titledAt(index);
    const reasoned = reasonedAt(index);
    const reason = theme.fg(
      seen ? "dim" : "muted",
      wordsWithin(reasons[index] ?? "", reasoned),
    );
    const name = padTo(wordsWithin(titles[index] ?? "", titled), titled);
    const said = seen ? theme.fg("dim", name) : name;
    const first =
      shared && reasoned ? `${said}${" ".repeat(GAP)}${reason}` : said;
    const when = aged
      ? `${" ".repeat(GAP)}${theme.fg("dim", (ages[index] ?? "").padStart(aged))}`
      : "";
    const row = `${padTo(`${head}${first}`, inner - visibleWidth(when))}${when}`;
    return two ? [row, `${" ".repeat(lead)}${reason}`] : [row];
  });
  const cursor =
    view.selected === undefined
      ? Math.min(0, items.length - 1)
      : items.findIndex((item) => item.key === view.selected);
  const frame = listBox(title, drawn, theme, {
    width: columns,
    height: Math.max(0, rows - 1),
    accent: ink,
    focused: true,
    cursor,
    span: two ? 2 : 1,
    empty: "Nothing waits for you.",
    ...(view.note === undefined
      ? {}
      : { aside: [theme.fg("warning", clean(view.note))] }),
  });
  // Only a row with room for what names the item shows it: its title whole,
  // or two letters of it at the least. An ellipsis alone names nothing.
  const name = titles[frame.shown] ?? "";
  const named = wordsWithin(name, titledAt(frame.shown));
  // Rows of one source and one title, as health's of one owner, are told
  // apart by their reasons: where an item's rows show of its reason only
  // what they show of another's, which is not the same, and no other age,
  // it is not known which it is. Two that say the same in full are as they
  // always were.
  const whyAt = (index: number): string =>
    wordsWithin(reasons[index] ?? "", reasonedAt(index));
  const told = items.every(
    (item, index) =>
      index === frame.shown ||
      item.source !== items[frame.shown]?.source ||
      titles[index] !== name ||
      reasons[index] === reasons[frame.shown] ||
      whyAt(index) !== whyAt(frame.shown) ||
      (aged > 0 && ages[index] !== ages[frame.shown]),
  );
  const under =
    frame.shown >= 0 &&
    free > 0 &&
    told &&
    (named === name || named.replace("…", "").length >= 2)
      ? items[frame.shown]
      : undefined;
  return {
    lines: screenOf(
      frame.lines,
      screenHints(listKeys(under), "close", columns, theme),
      columns,
      rows,
    ),
    ...(under ? { shown: under.key } : {}),
    room: frame.room,
  };
}
