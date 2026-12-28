import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  BESIDE,
  type Box,
  beside,
  listBox,
  listHeight,
  padCell,
  plainText,
  screenOf,
  shape,
  textBox,
  withPreview,
  wordsWithin,
} from "../../core/layout/api.ts";
import {
  type KeyGroup,
  type ModeContext,
  screenHints,
} from "../../core/modal/api.ts";
import {
  HEALTH_COLOR,
  type ModeColor,
  themeColor,
} from "../../core/theme/api.ts";
import {
  type Board,
  fixOf,
  type HealthItem,
  type HealthState,
  settled,
  UNCONFIRMED,
  WHOSE,
} from "../../workflows/orca/api.ts";

/** The color of health, as its rows among the notifications have it. */
export const ACCENT: ModeColor = HEALTH_COLOR;

/** What the list draws: the session's list and the cursor. */
export interface ListView {
  board: Board | undefined;
  /** The id under the cursor; undefined is the first row. */
  selected?: string;
  /** The user is in an objective's room, where a fix cannot start. */
  inRoom?: boolean;
}

const STATES: Record<HealthState, string> = {
  blocking: "stops a build",
  warning: "warning",
  open: "open",
  "seen-again": "seen again",
  validating: "being checked",
  done: "done",
  dismissed: "hidden",
  "not-a-problem": "no problem",
  "cannot-tell": "cannot tell",
  "too-early": "too early",
};

/**
 * Whether `item` keeps builds from starting although the user hid it: a
 * dismissal takes it off what is counted as open, and changes nothing else.
 */
export const hiddenBlocker = (item: HealthItem): boolean =>
  item.state === "dismissed" && item.live?.level === "blocking";

/** The mark an item's state has beside its words, so that none rests on color alone. */
const mark = (item: HealthItem): string =>
  item.state === "blocking" || hiddenBlocker(item)
    ? "!"
    : item.open
      ? "●"
      : item.state === "validating"
        ? "◌"
        : item.state === "done"
          ? "✓"
          : "·";

/** An item's state in words. */
const stateOf = (item: HealthItem): string =>
  hiddenBlocker(item) ? "hidden, stops a build" : STATES[item.state];

/** The mark and the state of `item`, in the color of how bad it is. */
function stated(item: HealthItem, theme: Theme, width = 0): string {
  const text = `${mark(item)} ${padCell(stateOf(item), width)}`;
  if (item.state === "blocking" || hiddenBlocker(item))
    return theme.fg("error", text);
  if (item.state === "warning") return theme.fg("warning", text);
  return item.open ? text : theme.fg("dim", text);
}

/** Where a change of each kind is made, in the words of whose it is (`WHOSE`). */
const CHANGE_IN: Record<HealthItem["about"], string> = {
  orca: `in ${WHOSE.orca}, which no repository fixes`,
  project: `in ${WHOSE.project}`,
  environment: `on ${WHOSE.environment}, not in the repository`,
  user: `in ${WHOSE.user}`,
};

/** Whose it is to fix, or that nobody confirmed it. */
const whose = (item: HealthItem): string => item.whose ?? UNCONFIRMED;
/** What the list's column has for an item that is nobody's yet. */
const NOBODY = "–";
/** The columns the titles have at the least beside the column that says whose each item is. */
const TITLE_KEEPS = 24;

/** Whether two of `titles` that read apart when cut to `wide` read alike when cut to `narrow`. */
function alike(titles: readonly string[], narrow: number, wide: number) {
  const apart = new Map<string, string>();
  for (const title of titles) {
    const cut = wordsWithin(title, narrow);
    const was = wordsWithin(title, wide);
    if ((apart.get(cut) ?? was) !== was) return true;
    apart.set(cut, was);
  }
  return false;
}

/** A record's text is a model's or a tool's: one line of it, without what a terminal would obey. */
const clean = (text: string): string =>
  plainText(text).replace(/\s+/g, " ").trim();
const when = (at: string): string => at.slice(0, 16).replace("T", " ");
const times = (count: number): string =>
  `${count} time${count === 1 ? "" : "s"}`;

type Route = NonNullable<ReturnType<typeof fixOf>>["route"];
/** What `f` does for a fix of each kind, as its hint says it. */
const FIXES: Record<Route, string> = {
  setup: "remake setup and checks",
  objective: "new objective (marks this done)",
  suggestion: "show the suggestion",
  manual: "show what to do",
};
/** The same in sentences, for whoever reads before pressing. */
const PRESSED: Record<Route, string[]> = {
  setup: [
    "Orca works out the setup script and the checks again and tries them in a throwaway worktree. Nothing is installed until you reply in the chat. A setup script that is only out of date and still works is kept.",
  ],
  objective: [
    "A new objective is made from this report, and the report is marked done at once, before the fix is built.",
    "The objective researches and plans the work. You answer its plan in the chat.",
    "Once you approve the plan, its build makes and reviews the change.",
  ],
  suggestion: [
    "The suggestion is shown in the chat. Nothing here changes Orca: mark it done once Orca has it, or hide it.",
  ],
  manual: ["What to do is shown in the chat, and is yours to do."],
};

/** What the mode does for each key; without it the keys are only said. */
export interface HealthActs {
  open?(mode: ModeContext): void;
  fix(mode: ModeContext): void;
  done(mode: ModeContext): void;
  hide(mode: ModeContext): void;
  reopen(mode: ModeContext): void;
  setup(mode: ModeContext): void;
}

/**
 * The keys of an item, on the list and in its details alike. One is
 * offered only where it does something for `item`: nothing for a signal,
 * which nobody confirmed, only `u` for what is done or hidden, and no `d`
 * for what Orca reads from the repository, which is over once it is fixed.
 * `s` is about no item, so it is there whatever is listed.
 */
export function itemKeys(
  item: HealthItem | undefined,
  acts?: HealthActs,
  list = true,
  inRoom = false,
): KeyGroup[] {
  const real = item !== undefined && item.kind !== "signal";
  const decided = item?.state === "done" || item?.state === "dismissed";
  const fix = item && !decided ? fixOf(item) : undefined;
  const run = (act: ((mode: ModeContext) => void) | undefined) =>
    act ? { run: act } : {};
  return [
    {
      title: "An item",
      keys: [
        ...(list
          ? [
              {
                keys: ["enter"],
                does: "show all of it: the cause, the evidence, when it was seen",
                hint: "details",
                on: item !== undefined,
                ...run(acts?.open),
              },
            ]
          : []),
        {
          keys: ["f"],
          does: "fix it as its kind is fixed: the item says how before you press",
          hint: fix ? FIXES[fix.route] : "fix",
          // A fix talks in the hub's chat: an objective's room starts none.
          on: fix !== undefined && !inRoom,
          ...run(acts?.fix),
        },
        {
          keys: ["d"],
          does: "mark a report done",
          hint: "mark done",
          on: real && !decided && item.kind !== "live",
          ...run(acts?.done),
        },
        {
          keys: ["x"],
          does: "hide it: it is counted as open no more",
          hint: "hide",
          on: real && !decided,
          ...run(acts?.hide),
        },
        {
          keys: ["u"],
          does: "open again what is done or hidden",
          hint: "open again",
          on: real && decided,
          ...run(acts?.reopen),
        },
      ],
    },
    {
      title: "This repository",
      keys: [
        {
          keys: ["s"],
          does: "work out the setup script and the checks again",
          hint: "set up anew",
          // It talks in the hub's chat, as a fix does.
          on: !inRoom,
          ...run(acts?.setup),
        },
      ],
    },
  ];
}

/** One part of what is said of an item: a heading, and its lines. */
interface Part {
  kind: "cause" | "advice" | "fix" | "more" | "about";
  title: string;
  /** Said after the heading, on its row. */
  beside?: string;
  /** A line of text, or one that is said aside (`quiet`). */
  lines: (string | { quiet: string })[];
}

/** All there is to say of `item`, in the order it is read. */
function parts(item: HealthItem, inRoom: boolean): Part[] {
  const fix =
    item.state === "done" || item.state === "dismissed"
      ? undefined
      : fixOf(item);
  const pressed: Part[] = !fix
    ? []
    : inRoom
      ? [
          {
            kind: "fix",
            title: "To fix it",
            lines: [
              "A fix starts from the hub, not from inside an objective: leave the objective, and there h, then f on this item, starts it.",
            ],
          },
        ]
      : [
          {
            kind: "fix",
            title: "What happens when you press f",
            lines: PRESSED[fix.route],
          },
        ];
  const decided: Part[] = item.decided
    ? [
        {
          // What still stops a build is read before anything is pressed.
          kind: hiddenBlocker(item) ? "advice" : "more",
          title: "Decided",
          lines: [
            `${item.decided.state === "dismissed" ? "hidden" : item.decided.state} on ${when(item.decided.at)}${item.decided.note ? ` · ${clean(item.decided.note)}` : ""}${item.state === "seen-again" ? " · seen again since" : ""}`,
            ...(hiddenBlocker(item)
              ? [
                  "It still keeps builds from starting: hiding it changed only what is counted as open.",
                ]
              : []),
          ],
        },
      ]
    : [];
  const evidence = (list: readonly string[]): Part[] =>
    list.length
      ? [
          {
            kind: "more",
            title: "Evidence",
            lines: list.map((one) => `· ${clean(one)}`),
          },
        ]
      : [];
  if (item.live)
    return [
      {
        kind: "cause",
        title: "What is wrong",
        lines: [clean(item.live.cause)],
      },
      ...(item.live.advice
        ? [
            {
              kind: "advice" as const,
              title: "What to do",
              lines: [clean(item.live.advice)],
            },
          ]
        : []),
      ...pressed,
      ...evidence(item.live.evidence),
      ...decided,
      {
        kind: "about",
        title: "About this item",
        lines: [
          "Orca reads this from the repository each time, and takes it off the list once it is fixed.",
        ],
      },
    ];
  if (item.entry) {
    const { entry } = item;
    const seen = item.seen ?? entry.seen.length;
    return [
      { kind: "cause", title: "Cause", lines: [clean(entry.cause)] },
      ...(entry.improvement
        ? [
            {
              kind: "advice" as const,
              title: "Suggested fix",
              beside: `${entry.size ? `a ${entry.size} change ` : ""}${CHANGE_IN[entry.about]}`,
              lines: [clean(entry.improvement)],
            },
          ]
        : [
            {
              kind: "more" as const,
              title: "Where to fix",
              lines: [CHANGE_IN[entry.about]],
            },
          ]),
      ...pressed,
      ...evidence(entry.evidence),
      {
        kind: "more",
        title: `Seen ${times(seen)}`,
        lines: entry.seen.flatMap((one) => [
          `· ${when(one.at)} · ${clean(one.what)}${one.where ? `, in ${clean(one.where)}` : ""}`,
          ...(one.guess
            ? [
                {
                  quiet: `  A guess of whoever noticed it: ${clean(one.guess)}. ${
                    one.guessHeld === "yes"
                      ? "The evidence held it."
                      : one.guessHeld === "partly"
                        ? "The evidence held it partly."
                        : one.guessHeld === "no"
                          ? "The evidence did not hold it."
                          : "Nobody said whether it held."
                  }`,
                },
              ]
            : []),
        ]),
      },
      ...decided,
      {
        kind: "about",
        title: "About this report",
        lines: [
          `${entry.id} · confirmed ${when(entry.at)}, last seen ${when(item.last ?? entry.updated)} · Orca ${clean(entry.orca)} · in ${clean(entry.repository)}${entry.objective ? ` · objective ${clean(entry.objective)}` : ""}${entry.confidence === undefined ? "" : ` · confidence ${entry.confidence}`}`,
        ],
      },
    ];
  }
  const { signal } = item;
  if (!signal) return [];
  return [
    {
      kind: "cause",
      title: "Noticed",
      lines: [
        `${clean(signal.what)}${signal.where ? `, in ${clean(signal.where)}` : ""}`,
        ...(signal.guess
          ? [
              {
                quiet: `A guess of whoever noticed it: ${clean(signal.guess)}.`,
              },
            ]
          : []),
      ],
    },
    {
      kind: "advice",
      title: "What came of it",
      lines: [
        signal.result
          ? `${STATES[item.state]} on ${when(signal.result.at)} · ${clean(signal.result.summary)}`
          : signal.early
            ? `Too early to tell on ${when(signal.early.at)}: it is checked once more. ${clean(signal.early.summary)}`
            : signal.failed
              ? `It waits to be checked; ${signal.failed} attempt${signal.failed === 1 ? "" : "s"} failed.`
              : "It waits to be checked, or is being checked now.",
        "Nobody confirmed it, so there is nothing to fix or to mark.",
      ],
    },
    {
      kind: "about",
      title: "About this note",
      lines: [
        `${signal.id} · seen ${times(signal.count)}, first ${when(signal.at)}, last ${when(signal.last)} · by ${signal.from.kind}${signal.from.stage ? ` (${clean(signal.from.stage)})` : ""}${signal.objective ? ` · objective ${clean(signal.objective)}` : ""}`,
      ],
    },
  ];
}

/**
 * What an item says, a row of text each and an empty one between two
 * parts: its state and whose it is first, and what only names the record
 * last and muted. With `brief` only what one reads before deciding: what
 * is wrong, what to do, and what `f` would do.
 */
export function detailText(
  item: HealthItem,
  theme: Theme,
  brief = false,
  inRoom = false,
): string[] {
  const dot = theme.fg("dim", " · ");
  const seen =
    item.kind === "entry"
      ? [`seen ${times(item.seen ?? item.entry?.seen.length ?? 0)}`]
      : [];
  const head = [
    stated(item, theme),
    ...[whose(item), ...(brief ? [] : seen)].map((text) =>
      theme.fg("muted", text),
    ),
  ].join(dot);
  const said = parts(item, inRoom).filter(
    ({ kind }) =>
      !brief || kind === "cause" || kind === "advice" || kind === "fix",
  );
  return [
    head,
    ...said.flatMap((part) => {
      const muted = part.kind === "about";
      const title = `${theme.bold(part.title)}${part.beside ? `${dot}${theme.fg("muted", part.beside)}` : ""}`;
      return [
        "",
        muted ? theme.fg("muted", title) : title,
        ...part.lines.map((line) =>
          typeof line !== "string"
            ? theme.fg("muted", line.quiet)
            : muted
              ? theme.fg("muted", line)
              : line,
        ),
      ];
    }),
  ];
}

/** What the preview ends with: it is the beginning of what `enter` shows. */
const ALL = "enter shows all of it";

/** What is true of the whole list, for its last rows. */
function asides(board: Board, theme: Theme): string[] {
  const { listing } = board;
  const hidden = listing.items.filter(hiddenBlocker).length;
  const left = listing.unread.reduce(
    (sum, { version, broken }) => sum + version + broken,
    0,
  );
  return [
    ...(hidden
      ? [
          theme.fg(
            "error",
            // What it means first: a narrow box cuts the end.
            `Builds are stopped by ${hidden === 1 ? "1 hidden item" : `${hidden} hidden items`} · u on it opens it again`,
          ),
        ]
      : []),
    ...(board.failed === undefined
      ? []
      : [
          theme.fg(
            "warning",
            `Not all of it could be read: ${clean(board.failed)}`,
          ),
        ]),
    ...(left
      ? [
          theme.fg(
            "dim",
            `${left} saved record${left === 1 ? "" : "s"} left out · /health status says why`,
          ),
        ]
      : []),
  ];
}

/** The list's title: how much is open, and what of it stops a build. */
function listTitle(board: Board | undefined, theme: Theme): string {
  if (board === undefined) return "Health";
  const { listing } = board;
  const hidden = listing.items.filter(hiddenBlocker).length;
  return [
    "Health",
    // First, so that a narrow box that has no row for the aside still says it.
    ...(hidden
      ? [
          theme.fg(
            "error",
            `${hidden} hidden ${hidden === 1 ? "stops" : "stop"} a build`,
          ),
        ]
      : []),
    ...(listing.open
      ? [`${listing.open} open`]
      : listing.items.length
        ? ["nothing open"]
        : []),
    ...(listing.blocking
      ? [
          theme.fg(
            "error",
            `${listing.blocking} ${listing.blocking === 1 ? "stops" : "stop"} a build`,
          ),
        ]
      : []),
  ].join(" · ");
}

/**
 * The list in its box: how much is open in the title, a row per item, the
 * worst first and what is settled dimmed, and on its last rows what is true
 * of all of it. What the selected item says first is in a box of its own,
 * beside the list on a wide screen and below it on a narrow one. Exactly
 * `height` rows, with the id of the item whose row it drew the cursor on
 * (`shown`), if it drew one, and how many items a page has (`room`).
 */
export function renderList(
  view: ListView,
  width: number,
  height: number,
  theme: Theme,
): { lines: string[]; shown?: string; room: number; list: Box } {
  const [columns, rows] = shape(width, height);
  const ink = themeColor(theme, ACCENT);
  const { board } = view;
  const inRoom = view.inRoom === true;
  const depth = Math.max(0, rows - 1);
  if (board === undefined) {
    const frame = listBox("Health", [], theme, {
      width: columns,
      height: depth,
      accent: ink,
      focused: true,
      empty: "Health is being read…",
    });
    return {
      lines: screenOf(
        frame.lines,
        screenHints(
          itemKeys(undefined, undefined, true, inRoom),
          "close",
          columns,
          theme,
        ),
        columns,
        rows,
      ),
      room: 0,
      list: { width: columns, height: depth },
    };
  }
  const { items } = board.listing;
  const said = asides(board, theme);
  const boxes = items.length
    ? withPreview(columns, depth, {
        beside: Math.floor(columns * 0.6),
        rows: listHeight(items.length, said.length),
      })
    : { list: { width: columns, height: depth } };
  // Between the borders: a column either side, and the cursor's two.
  const inner = Math.max(0, boxes.list.width - 6);
  const states = Math.max(0, ...items.map((item) => stateOf(item).length));
  // A narrow box keeps the mark and gives the rest to the title.
  const worded = inner >= 44;
  // Whose each item is, after its state: the first column the list gives
  // up, before the states' words. The preview says it then.
  const owners = Math.max(
    0,
    ...items.map((item) => (item.whose ?? NOBODY).length),
  );
  const titles = items.map((item) => clean(item.title));
  const shared = inner - (2 + states + 2) - (owners + 2);
  // On a narrow screen, one with the preview below, it costs no title its
  // end: every title is whole beside it, or the column is not there, so it
  // never comes back as the screen gets narrower. A wide screen keeps the
  // column while the titles have their least, unless two of them would
  // read alike for it: a row a key acts on is told from the others.
  const owned =
    worded &&
    shared >= TITLE_KEEPS &&
    (columns >= BESIDE
      ? !alike(titles, shared, shared + owners + 2)
      : titles.every((title) => wordsWithin(title, shared) === title));
  const lead = worded ? 2 + states + 2 + (owned ? owners + 2 : 0) : 2;
  const drawn = items.map((item, at) => {
    const quiet = settled(item) || item.state === "validating";
    const owner = owned
      ? `${theme.fg(quiet ? "dim" : "muted", padCell(item.whose ?? NOBODY, owners))}  `
      : "";
    const head = worded
      ? `${stated(item, theme, states)}  ${owner}`
      : marked(item, theme);
    const title = wordsWithin(titles[at] ?? "", Math.max(0, inner - lead));
    return `${head}${quiet ? theme.fg("dim", title) : title}`;
  });
  const cursor =
    view.selected === undefined
      ? Math.min(0, items.length - 1)
      : items.findIndex((item) => item.id === view.selected);
  const frame = listBox(listTitle(board, theme), drawn, theme, {
    ...boxes.list,
    accent: ink,
    focused: true,
    cursor,
    empty: "Nothing is open.",
    aside: said,
  });
  // Only a row with room for what names the item shows it: its mark alone names nothing.
  const under =
    frame.shown >= 0 && inner - lead >= 2 ? items[frame.shown] : undefined;
  const preview = boxes.preview
    ? previewBox(under, boxes.preview, inRoom, theme)
    : undefined;
  const body = !preview
    ? frame.lines
    : boxes.list.height === depth
      ? beside([frame.lines, preview], depth)
      : [...frame.lines, ...preview];
  return {
    lines: screenOf(
      body,
      screenHints(
        itemKeys(under, undefined, true, inRoom),
        "close",
        columns,
        theme,
      ),
      columns,
      rows,
    ),
    ...(under ? { shown: under.id } : {}),
    room: frame.room,
    list: boxes.list,
  };
}

/**
 * The preview of `item` in its box: the beginning of its details, and
 * that `enter` shows all of it, on the box's last row where the beginning
 * is more than fits. No key scrolls it, so its border counts nothing.
 */
function previewBox(
  item: HealthItem | undefined,
  box: Box,
  inRoom: boolean,
  theme: Theme,
): string[] {
  const ink = themeColor(theme, ACCENT);
  if (item === undefined)
    return textBox("Nothing is selected", [], 0, theme, { ...box, accent: ink })
      .lines;
  const title = clean(item.title);
  const text = detailText(item, theme, true, inRoom);
  const all = theme.fg("muted", ALL);
  const whole = textBox(title, [...text, "", all], 0, theme, {
    ...box,
    accent: ink,
    counted: false,
  });
  return whole.below === 0
    ? whole.lines
    : textBox(title, text, 0, theme, {
        ...box,
        accent: ink,
        counted: false,
        aside: [all],
      }).lines;
}

/** The mark of `item` alone, in its color, and the column after it. */
function marked(item: HealthItem, theme: Theme): string {
  const glyph = mark(item);
  if (item.state === "blocking" || hiddenBlocker(item))
    return `${theme.fg("error", glyph)} `;
  if (item.state === "warning") return `${theme.fg("warning", glyph)} `;
  return `${item.open ? glyph : theme.fg("dim", glyph)} `;
}

/**
 * One item whole in its box, scrolled to `offset`: exactly `height` rows,
 * with the rows its text got (`room`), the offset that was drawn, which is
 * never past the end, and whether a box was drawn that names it (`shown`).
 */
export function renderDetails(
  item: HealthItem | undefined,
  offset: number,
  width: number,
  height: number,
  theme: Theme,
  inRoom = false,
): { lines: string[]; room: number; offset: number; shown: boolean } {
  const [columns, rows] = shape(width, height);
  const ink = themeColor(theme, ACCENT);
  const box = {
    width: columns,
    height: Math.max(0, rows - 1),
    accent: ink,
    focused: true,
  };
  const frame = item
    ? textBox(
        clean(item.title),
        detailText(item, theme, false, inRoom),
        offset,
        theme,
        box,
      )
    : textBox(
        "Health",
        [theme.fg("dim", "It is no longer in the list.")],
        0,
        theme,
        box,
      );
  // The title in the border names it: without a box, nothing does.
  const shown = item !== undefined && box.height >= 1 && columns >= 6;
  return {
    lines: screenOf(
      frame.lines,
      screenHints(
        itemKeys(shown ? item : undefined, undefined, false, inRoom),
        "back",
        columns,
        theme,
      ),
      columns,
      rows,
    ),
    room: frame.room,
    offset: frame.offset,
    shown,
  };
}
