import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  columnWidths,
  fill,
  hints,
  padCell,
  plainText,
  section,
  shape,
  windowed,
} from "../../core/layout/api.ts";
import { SCROLL_HINT } from "../../core/modal/api.ts";
import {
  HEALTH_COLOR,
  type ModeColor,
  paint,
  themeColor,
} from "../../core/theme/api.ts";
import {
  type Board,
  fixOf,
  type HealthItem,
  type HealthState,
  settled,
  unreadLines,
} from "../../workflows/orca/api.ts";

/** The color of health, as its rows among the notifications have it. */
export const ACCENT: ModeColor = HEALTH_COLOR;

/** What the list draws: the session's list, which Orca runs, and the cursor. */
export interface ListView {
  board: Board | undefined;
  version: string | undefined;
  /** The id under the cursor; undefined is the first row. */
  selected?: string;
}

const STATES: Record<HealthState, string> = {
  blocking: "stops a build",
  warning: "warning",
  open: "open",
  "seen-again": "seen again",
  validating: "being checked",
  done: "done",
  dismissed: "dismissed",
  "not-a-problem": "no problem",
  "cannot-tell": "cannot tell",
  "too-early": "too early",
};

/** Whose it is to fix, in a word. */
const whose = (item: HealthItem): string =>
  item.kind === "live"
    ? "repository"
    : item.kind === "signal"
      ? "unconfirmed"
      : item.about === "orca"
        ? "Orca"
        : item.about;

/** A record's text is a model's or a tool's: one line of it, without what a terminal would obey. */
const clean = (text: string): string => plainText(text).replace(/\s+/g, " ");
const when = (at: string): string => at.slice(0, 16).replace("T", " ");

/** What `f` does for a fix of each kind, as its hint says it. */
const FIXES: Record<NonNullable<ReturnType<typeof fixOf>>["route"], string> = {
  setup: "f remake setup and checks",
  objective: "f new objective (marks this done)",
  suggestion: "f show the suggestion",
  manual: "f show what to do",
};

/**
 * The keys that do something for `item`, and nothing else: a key that would
 * only be refused is not offered. Empty when no key acts on it.
 */
export function actHint(item: HealthItem | undefined): string {
  if (item === undefined) return "";
  if (item.kind === "signal")
    return item.state === "validating"
      ? "being checked: nothing to do yet"
      : "nothing was confirmed: nothing to do";
  if (item.state === "done" || item.state === "dismissed")
    return "u open again";
  const fix = fixOf(item);
  return [
    ...(fix ? [FIXES[fix.route]] : []),
    // What Orca reads from the repository is over once it is fixed.
    ...(item.kind === "live" ? [] : ["d mark done"]),
    "x hide",
  ].join(" · ");
}

/**
 * The list: which Orca runs, how much is open, and a row per item, the
 * worst first and what is settled dimmed. Exactly `height` rows, with the
 * id of the item whose row it drew the cursor on (`shown`), if it drew one,
 * and how many rows the items got (`room`).
 */
export function renderList(
  view: ListView,
  width: number,
  height: number,
  theme: Theme,
): { lines: string[]; shown?: string; room: number } {
  const [columns, rows] = shape(width, height);
  const ink = themeColor(theme, ACCENT);
  const top = [
    theme.fg(
      "dim",
      truncateToWidth(` ${view.version ?? "Orca: version unknown"}`, columns),
    ),
  ];
  const { board } = view;
  if (board === undefined)
    return {
      lines: fill(
        [
          ...top,
          truncateToWidth(" Health is being read…", columns),
          hints("esc back", columns, theme),
        ],
        columns,
        rows,
      ),
      room: 0,
    };
  const { listing } = board;
  const summary =
    listing.open === 0
      ? "Nothing is open."
      : `${listing.open} open${listing.blocking ? ` · ${listing.blocking} ${listing.blocking === 1 ? "stops" : "stop"} a build` : ""}`;
  top.push(
    truncateToWidth(
      ` ${listing.blocking ? theme.fg("error", summary) : summary}`,
      columns,
    ),
  );
  const notes = [
    ...(board.failed === undefined
      ? []
      : [`Not all of it could be read: ${clean(board.failed)}`]),
    ...unreadLines(listing),
  ].map((line) => theme.fg("dim", truncateToWidth(` ${line}`, columns)));

  const cells = listing.items.map((item) => [
    item.state === "blocking" ? "!" : item.open ? "●" : "·",
    STATES[item.state],
    whose(item),
  ]);
  const widths = columnWidths(cells);
  const inner = Math.max(0, columns - 3);
  const drawn = listing.items.map((item, index) => {
    const [mark, state, about] = cells[index] ?? [];
    // A narrow screen keeps the mark and gives the rest to the title.
    const head =
      inner < 60
        ? `${mark} `
        : `${mark} ${padCell(state ?? "", widths[1] ?? 0)}  ${padCell(about ?? "", widths[2] ?? 0)}  `;
    const row = truncateToWidth(`${head}${clean(item.title)}`, inner);
    if (item.state === "blocking") return theme.fg("error", row);
    if (item.state === "warning") return theme.fg("warning", row);
    return settled(item) || item.state === "validating"
      ? theme.fg("dim", row)
      : row;
  });
  const depth = Math.max(0, rows - top.length - notes.length - 1 - 2);
  const cursor =
    view.selected === undefined
      ? Math.min(0, listing.items.length - 1)
      : listing.items.findIndex((item) => item.id === view.selected);
  const shown = windowed(drawn, cursor, depth, (count) =>
    theme.fg("dim", `… ${count} more`),
  );
  const box =
    depth < 1
      ? []
      : section(
          "Health",
          shown.rows.length ? shown.rows : [theme.fg("dim", "Nothing here.")],
          columns,
          theme,
          { focused: true, accent: ink, selected: shown.selected },
        );
  const under =
    box.length && shown.selected >= 0 ? listing.items[cursor] : undefined;
  const acts = actHint(under);
  const foot = hints(
    `enter details${acts ? ` · ${acts}` : ""} · s set up anew · r read again · ${SCROLL_HINT} · esc back`,
    columns,
    theme,
  );
  return {
    // The keys stay on the last row, whatever is above them.
    lines: fill(
      [
        ...fill([...top, ...box, ...notes], columns, Math.max(0, rows - 1)),
        foot,
      ],
      columns,
      rows,
    ),
    // Only a row with room for what names the item shows it.
    ...(under && inner > 0 ? { shown: under.id } : {}),
    room: depth,
  };
}

const ABOUT: Record<HealthItem["about"], string> = {
  orca: "Orca itself: no repository fixes it",
  project: "this repository",
  environment: "the machine or the network, not the repository",
  user: "how Orca is used here",
};

/** The text of one item, a paragraph per line; headings start with `# `. */
export function detailText(item: HealthItem): string[] {
  const fix = fixOf(item);
  const steps = fix
    ? [
        "# The fix (f)",
        `Proposes: ${fix.propose}`,
        `Proves: ${fix.prove}`,
        `You approve: ${fix.approve}`,
        `Applies: ${fix.apply}`,
      ]
    : [];
  const decided = item.decided
    ? [
        "# Decided",
        `${item.decided.state} on ${when(item.decided.at)}${item.decided.note ? ` · ${clean(item.decided.note)}` : ""}${item.state === "seen-again" ? " · seen again since" : ""}`,
      ]
    : [];
  if (item.live)
    return [
      "# What is wrong",
      clean(item.live.cause),
      ...(item.live.advice ? ["# What to do", clean(item.live.advice)] : []),
      ...(item.live.evidence.length
        ? ["# Evidence", ...item.live.evidence.map((one) => `· ${clean(one)}`)]
        : []),
      ...steps,
      ...decided,
      "# Kept",
      "Orca reads this from the repository each time, and takes it off the list once it is fixed.",
    ];
  if (item.entry) {
    const { entry } = item;
    return [
      "# Cause",
      clean(entry.cause),
      "# Where to fix",
      ABOUT[entry.about],
      ...(entry.improvement
        ? [
            `# Suggested improvement${entry.size ? ` (${entry.size})` : ""}`,
            clean(entry.improvement),
          ]
        : []),
      ...(entry.evidence.length
        ? ["# Evidence", ...entry.evidence.map((one) => `· ${clean(one)}`)]
        : []),
      ...steps,
      `# Seen ${item.seen ?? entry.seen.length} time${(item.seen ?? entry.seen.length) === 1 ? "" : "s"}`,
      ...entry.seen.flatMap((seen) => [
        `· ${when(seen.at)} · ${clean(seen.what)}${seen.where ? ` (${clean(seen.where)})` : ""}`,
        ...(seen.guess
          ? [
              `  The noticer's guess, no more than that: ${clean(seen.guess)} · it held: ${seen.guessHeld ?? "not said"}`,
            ]
          : []),
      ]),
      ...decided,
      "# Confirmed",
      `${when(entry.at)}, last ${when(entry.updated)} · Orca ${clean(entry.orca)} · in ${clean(entry.repository)}${entry.objective ? ` · objective ${clean(entry.objective)}` : ""}${entry.confidence === undefined ? "" : ` · confidence ${entry.confidence}`}`,
    ];
  }
  const signal = item.signal;
  if (!signal) return [];
  return [
    "# Noticed",
    `${clean(signal.what)}${signal.where ? ` (${clean(signal.where)})` : ""}`,
    ...(signal.guess
      ? ["# The noticer's guess, no more than that", clean(signal.guess)]
      : []),
    "# Seen",
    `${signal.count} time${signal.count === 1 ? "" : "s"}, first ${when(signal.at)}, last ${when(signal.last)} · by ${signal.from.kind}${signal.from.stage ? ` (${clean(signal.from.stage)})` : ""}${signal.objective ? ` · objective ${clean(signal.objective)}` : ""}`,
    "# What came of it",
    signal.result
      ? `${STATES[item.state]} on ${when(signal.result.at)} · ${clean(signal.result.summary)}`
      : signal.early
        ? `Too early to tell on ${when(signal.early.at)}: it is checked once more. ${clean(signal.early.summary)}`
        : signal.failed
          ? `Waits to be checked; ${signal.failed} attempt${signal.failed === 1 ? "" : "s"} failed.`
          : "Waits to be checked, or is being checked now.",
    "Nobody confirmed it, so there is nothing to fix or to mark.",
  ];
}

/**
 * One item whole, scrolled to `offset`: exactly `height` rows, with the
 * rows its text got (`room`) and the offset that was drawn, which is never
 * past the end.
 */
export function renderDetails(
  item: HealthItem | undefined,
  offset: number,
  width: number,
  height: number,
  theme: Theme,
): { lines: string[]; room: number; offset: number } {
  const [columns, rows] = shape(width, height);
  const room = Math.max(0, rows - 2);
  if (item === undefined)
    return {
      lines: fill(
        [
          truncateToWidth(" It is no longer in the list.", columns),
          hints("esc back", columns, theme),
        ],
        columns,
        rows,
      ),
      room,
      offset: 0,
    };
  const ink = themeColor(theme, ACCENT);
  const text = detailText(item).flatMap((line) => {
    if (line.startsWith("# "))
      return ["", theme.bold(truncateToWidth(` ${line.slice(2)}`, columns))];
    return wrapTextWithAnsi(line, Math.max(1, columns - 2)).map(
      (part) => ` ${part}`,
    );
  });
  const from = Math.min(Math.max(0, offset), Math.max(0, text.length - room));
  return {
    lines: fill(
      [
        paint(
          theme,
          ink,
          truncateToWidth(
            ` ${item.id} · ${whose(item)} · ${STATES[item.state]}`,
            columns,
          ),
        ),
        ...fill(text.slice(from, from + room), columns, room),
        hints(
          // What acts comes first: a narrow screen drops the end.
          [actHint(item), "esc back", SCROLL_HINT].filter(Boolean).join(" · "),
          columns,
          theme,
        ),
      ],
      columns,
      rows,
    ),
    room,
    offset: from,
  };
}
