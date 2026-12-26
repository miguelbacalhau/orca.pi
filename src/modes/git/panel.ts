import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  hyperlink,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  type PullRequest,
  type PullRequestDetail,
  pullRequestFor,
  type ReviewSummary,
  type ReviewThread,
  unresolvedThreads,
} from "../../core/github/api.ts";
import {
  BESIDE,
  type Box,
  beside,
  COLUMN_GAP,
  columnWidths,
  fitColumns,
  grid,
  listBox,
  plainText,
  screenOf,
  section,
  shape,
  textBox,
  wordsWithin,
} from "../../core/layout/api.ts";
import {
  type Key,
  type KeyGroup,
  type ModeContext,
  screenHints,
} from "../../core/modal/api.ts";
import {
  GIT_COLOR,
  type Ink,
  type ModeColor,
  paint,
  themeColor,
} from "../../core/theme/api.ts";
import type {
  WorktreeEntry,
  WorktreeSnapshot,
} from "../../core/worktree/api.ts";
import { checkGlyph, hiddenThreadCount } from "../../session/github/api.ts";
import { GIT } from "../../session/worktrees/api.ts";
import type { GitPanel } from "./mode.ts";

/** Git's own accent, the color it speaks with in the chat. */
export const ACCENT: ModeColor = GIT.color;

/** What `ACCENT` draws with under `theme`. */
function accent(theme: Theme): Ink {
  return themeColor(theme, ACCENT);
}

const CONFLICTS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
/**
 * How far a crowded row may cut the name column, active marker included.
 * A row with room is never cut.
 */
const NAME_MAX = 24;
/** How far a crowded row may cut the branch column; see `NAME_MAX`. */
const BRANCH_MAX = 32;

/** The open pull requests of the layout, joined to the local checkouts. */
export interface PullRequestIndex {
  prs: PullRequest[];
  /**
   * Local commits each pull request's branch has and the pull request does
   * not, by number; `-1` when the pull request head is not a local object.
   * Anything but `0` greys the row's check glyph and gates a write.
   */
  ahead: ReadonlyMap<number, number>;
}

/** Which list the keys work in. */
export type Focus = "worktrees" | "prs";

/** What the mode, rather than the world, decides about the drawing. */
export interface PanelView {
  /** The list the keys work in. Default: the worktrees. */
  focus?: Focus;
  /** The Worktrees list's cursor, by path. */
  selectedPath?: string;
  /** The Pull requests list's cursor, by number. */
  selectedPr?: number;
  /**
   * Undefined until the first index lands, and forever when `gh`, auth, or
   * a GitHub `origin` is missing, which is exactly the promised
   * degradation: no Pull requests box, and the panel is the one it was.
   */
  prs?: PullRequestIndex;
  /** A fetch is in flight: the Pull requests box is up before its rows are. */
  prsPending?: boolean;
  /** The subject pull request, warmed as the cursor settles. */
  detail?: PullRequestDetail;
  /** The pull request whose review did not read, and why. */
  detailFailed?: { number: number; says: string };
  /** Why the pull requests could not be read, when they could not. */
  prsFailed?: string;
  /** The pull request the review screen is of: its own, whatever the cursors are on. */
  review?: number;
  /** The screen is an objective's: see `OverviewFacts.room`. */
  room?: boolean;
  /** Whether the review keeps resolved and outdated threads, and bots. */
  showAll?: boolean;
  /** How far the review is scrolled. */
  offset?: number;
  /** Why the repository could not be read, when it could not. */
  failed?: string;
}

/**
 * The pull request a screen is about: the one a review was opened for
 * (`review`), else the Pull requests list's selection while that list has
 * the focus, and the selected worktree's otherwise.
 */
export function subjectPullRequest(
  snapshot: WorktreeSnapshot | undefined,
  view: PanelView,
): PullRequest | undefined {
  if (view.review !== undefined)
    return view.prs?.prs.find((pr) => pr.number === view.review);
  if (view.focus === "prs") {
    return view.prs?.prs.find((pr) => pr.number === view.selectedPr);
  }
  const entry = snapshot?.entries.find(
    (candidate) => candidate.path === view.selectedPath,
  );
  return entry === undefined ? undefined : pullRequestOf(view.prs, entry);
}

/**
 * The pull request joined to one worktree row: by branch name, and only
 * ever here. An index that has not landed, a detached checkout, or a branch
 * nobody opened anything for all read as no pull request.
 */
export function pullRequestOf(
  index: PullRequestIndex | undefined,
  entry: WorktreeEntry,
): PullRequest | undefined {
  return entry.branch === undefined || index === undefined
    ? undefined
    : pullRequestFor(index.prs, entry.branch);
}

/** What the keys of the overview go by: where the cursor was drawn, and on what. */
export interface OverviewFacts {
  focus: Focus;
  /** The worktree a frame drew the cursor on, while that list has the focus. */
  entry?: WorktreeEntry;
  /** The active worktree's path. */
  active?: string;
  /** The default worktree's path: never removed. */
  default?: string;
  /** Whether `/git pr` opens a browser from here: see `browsable`. */
  browsable: boolean;
  /** The pull request the cursor's row is about. */
  pr?: PullRequest;
  /** How many pull requests are open: the other list is there to go to. */
  open: number;
  /** Whether the Worktrees list has a box on this screen, to go back to. */
  worktrees: boolean;
  /** Whether the lists are what the frame drew: not while they are read, or could not be. */
  lists: boolean;
  /**
   * Inside an objective, which runs nothing about the repository's
   * worktrees: those keys only get its answer, and so have no hint.
   */
  room?: boolean;
}

/** What the mode does for each key of the overview; without it the keys are only said. */
export interface OverviewActs {
  switchTo(mode: ModeContext): void;
  review(mode: ModeContext): void;
  makeDefault(mode: ModeContext): void;
  remove(mode: ModeContext): void;
  browse(mode: ModeContext): void;
  commit(mode: ModeContext): void;
  add(mode: ModeContext): void;
  other(mode: ModeContext): void;
}

/**
 * The keys of the overview, declared once: `groups` as the `?` screen lists
 * them, and `hints` the same keys in the order the last row offers them. A
 * key is offered only where it does something for the row the cursor is on:
 * nothing switches to or removes the active worktree, and nothing reviews
 * a worktree without a pull request. Only the list with the focus
 * has its keys run.
 */
export function overviewKeys(
  facts: OverviewFacts,
  acts?: OverviewActs,
): { groups: KeyGroup[]; hints: KeyGroup[] } {
  const { entry, pr } = facts;
  const inWorktrees = facts.focus === "worktrees";
  const other = entry !== undefined && entry.path !== facts.active;
  const run = (
    mine: boolean,
    act: ((mode: ModeContext) => void) | undefined,
  ) => (mine && act ? { run: act } : {});
  /** What the last row calls a key that changes the worktrees, where that is done. */
  const said = (hint: string) => (facts.room ? {} : { hint });
  const switchTo: Key = {
    keys: ["enter"],
    does: "switch to it",
    ...said("switch"),
    on: inWorktrees && other,
    ...run(inWorktrees, acts?.switchTo),
  };
  const reviewOf: Key = {
    keys: ["v"],
    does: "review its pull request here",
    hint: "review",
    on: inWorktrees && entry !== undefined && pr !== undefined,
    ...run(inWorktrees, acts?.review),
  };
  const makeDefault: Key = {
    keys: ["d"],
    does: "make it the default",
    ...said("default"),
    on: inWorktrees && entry !== undefined,
    ...run(inWorktrees, acts?.makeDefault),
  };
  const remove: Key = {
    keys: ["X"],
    does: "remove it",
    ...said("remove"),
    // Neither the default worktree nor a locked one is ever removed.
    on: inWorktrees && other && entry?.path !== facts.default && !entry?.locked,
    ...run(inWorktrees, acts?.remove),
  };
  const review: Key = {
    keys: ["enter", "v"],
    does: "review it here",
    hint: "review",
    on: !inWorktrees && pr !== undefined,
    ...run(!inWorktrees, acts?.review),
  };
  const browse: Key = {
    keys: ["o"],
    does: "open it in the browser",
    hint: "open in the browser",
    on: !inWorktrees && pr !== undefined && facts.browsable,
    ...run(!inWorktrees, acts?.browse),
  };
  const all: Key = {
    keys: ["A"],
    does: "in a review: show resolved threads and those of bots too",
  };
  const commit: Key = {
    keys: ["c"],
    does: "commit what is changed in the active worktree",
    hint: "commit",
    // In the active worktree: without one there is nothing to commit in.
    on: facts.lists && facts.active !== undefined,
    ...run(true, acts?.commit),
  };
  const add: Key = {
    keys: ["a"],
    does: "add a worktree",
    ...said("add"),
    on: facts.lists,
    ...run(true, acts?.add),
  };
  const tab: Key = {
    keys: ["tab", "shift+tab"],
    does: "the other list",
    hint: inWorktrees ? "pull requests" : "worktrees",
    on: inWorktrees ? facts.open > 0 : facts.worktrees,
    everywhere: true,
    ...run(true, acts?.other),
  };
  return {
    groups: [
      {
        title: "A worktree",
        keys: [switchTo, reviewOf, makeDefault, remove],
      },
      { title: "A pull request", keys: [review, browse, all] },
      { title: "The repository", keys: [commit, add, tab] },
    ],
    hints: [
      {
        title: "",
        keys: [
          switchTo,
          reviewOf,
          review,
          browse,
          commit,
          add,
          makeDefault,
          remove,
          tab,
        ],
      },
    ],
  };
}

/**
 * Whether `/git pr #N web` opens a browser from here: the command finds the
 * repository through the active worktree's branch, and refuses at the bare
 * root and on a detached HEAD.
 */
export const browsable = (panel: GitPanel | undefined): boolean => {
  const snapshot = panel?.snapshot;
  return (
    [...(snapshot?.entries ?? []), ...(snapshot?.scratch ?? [])].find(
      (entry) => entry.path === snapshot?.active,
    )?.branch !== undefined
  );
};

/** The keys of a review: the browser where `open`, and what the threads leave out. */
export function reviewKeys(
  pr: PullRequest | undefined,
  showAll: boolean,
  open: boolean,
  acts?: { browse(mode: ModeContext): void; all(mode: ModeContext): void },
): KeyGroup[] {
  return [
    {
      title: "A review",
      keys: [
        {
          keys: ["o"],
          does: "open the pull request in the browser",
          hint: "open in the browser",
          on: pr !== undefined && open,
          ...(acts ? { run: acts.browse } : {}),
        },
        {
          keys: ["A"],
          does: "show resolved threads and those of bots too, or leave them out again",
          hint: showAll
            ? "leave out resolved and bots"
            : "show resolved and bots too",
          on: pr !== undefined,
          ...(acts ? { run: acts.all } : {}),
        },
      ],
    },
  ];
}

function statusLine(raw: string, theme: Theme): string {
  const line = plainText(raw);
  const pair = line.slice(0, 2);
  if (CONFLICTS.has(pair)) return theme.fg("error", pair) + line.slice(2);
  const roles: Record<string, Ink> = {
    A: "toolDiffAdded",
    M: "warning",
    T: "warning",
    D: "toolDiffRemoved",
    "?": accent(theme),
    R: accent(theme),
    C: accent(theme),
  };
  return (
    Array.from(pair, (char) =>
      roles[char] === undefined ? char : paint(theme, roles[char], char),
    ).join("") + line.slice(2)
  );
}

function logLine(raw: string, theme: Theme): string {
  const line = plainText(raw);
  const space = line.indexOf(" ");
  return space < 0
    ? paint(theme, accent(theme), line)
    : paint(theme, accent(theme), line.slice(0, space)) + line.slice(space);
}

function checkColor(pr: PullRequest): ThemeColor {
  switch (pr.checks) {
    case "passing":
      return "success";
    case "failing":
      return "error";
    case "pending":
      return "warning";
    case "none":
      return "dim";
  }
}

function decisionColor(pr: PullRequest): ThemeColor {
  switch (pr.reviewDecision) {
    case "approved":
      return "success";
    case "changes-requested":
      return "error";
    default:
      return "dim";
  }
}

/** The review decision in the few columns a row can spare. */
function decisionWord(pr: PullRequest): string {
  switch (pr.reviewDecision) {
    case "approved":
      return "approved";
    case "changes-requested":
      return "changes";
    case "review-required":
      return "review";
    case undefined:
      return "";
  }
}

/**
 * The open pull requests as a grid: number, check verdict and review
 * decision, branch, and last the title, as much of it as `rowWidth` has
 * room for. The number is an OSC 8 hyperlink, which pi maps to a click in
 * the fullscreen TUI and the terminal itself handles inline; either way it
 * costs no columns. A draft renders its number dim rather than in accent,
 * so "not finished" reads without a word for it.
 *
 * When a checkout is ahead of the pull request head the verdict is replaced
 * by a dim `↑n`: a green tick beside unpushed commits would be a lie about
 * which tree was tested.
 */
function pullRequestRows(
  index: PullRequestIndex,
  rowWidth: number,
  theme: Theme,
): string[] {
  const cells = index.prs.map((pr) => {
    const ahead = index.ahead.get(pr.number);
    const word = decisionWord(pr);
    return [
      paint(
        theme,
        pr.isDraft ? "dim" : accent(theme),
        hyperlink(`#${pr.number}`, plainText(pr.url)),
      ),
      [
        ahead === undefined || ahead === 0
          ? theme.fg(checkColor(pr), checkGlyph(pr.checks))
          : theme.fg("muted", ahead < 0 ? "↑?" : `↑${ahead}`),
        ...(word === "" ? [] : [theme.fg(decisionColor(pr), word)]),
      ]
        .filter((cell) => visibleWidth(cell) > 0)
        .join(" "),
      paint(theme, themeColor(theme, GIT_COLOR), plainText(pr.branch)),
    ];
  });
  const taken = columnWidths(cells).reduce(
    (sum, width) => sum + width + COLUMN_GAP.length,
    0,
  );
  return grid(
    cells.map((row, at) => [
      ...row,
      wordsWithin(
        plainText(index.prs[at]?.title ?? "")
          .replace(/\s+/g, " ")
          .trim(),
        Math.max(0, rowWidth - taken),
      ),
    ]),
  ).map((row) => row.trimEnd());
}

/**
 * The worktree rows as a grid: name and active marker, then branch.
 * `rowWidth` is what a row can fill inside its box. Both keep their full
 * width while they fit; when they do not, they are cut, the wider first,
 * never below their caps, and the box clips what is left.
 */
function worktreeRows(
  snapshot: WorktreeSnapshot,
  rowWidth: number,
  theme: Theme,
): string[] {
  const entries = snapshot.entries;
  const marker = (entry: WorktreeEntry) =>
    entry.path === snapshot.active ? " *" : "";
  const branchText = (entry: WorktreeEntry) => entry.branch ?? "(detached)";
  const full = columnWidths(
    entries.map((entry) => [entry.name + marker(entry), branchText(entry)]),
  );
  const [nameWidth = 0, branchWidth = 0] = fitColumns(
    full,
    [NAME_MAX, BRANCH_MAX],
    rowWidth - COLUMN_GAP.length,
  ) ?? [NAME_MAX, BRANCH_MAX];

  return grid(
    entries.map((entry) => {
      const mark = marker(entry);
      const name = truncateToWidth(
        entry.name,
        Math.max(0, nameWidth - mark.length),
        "…",
      );
      return [
        `${theme.fg("text", name)}${
          mark === "" ? "" : ` ${theme.fg("success", "*")}`
        }`,
        paint(
          theme,
          entry.branch === undefined ? "dim" : themeColor(theme, GIT_COLOR),
          truncateToWidth(branchText(entry), branchWidth, "…"),
        ),
      ];
    }),
  );
}

/** What a submitted review came to, in words. */
const REVIEWED: Record<ReviewSummary["state"], string> = {
  approved: "approved",
  "changes-requested": "asked for changes",
  commented: "commented",
  dismissed: "dismissed",
  pending: "not submitted yet",
};

/** One review thread: where it is, who opened it, what they said. */
function threadLines(
  thread: ReviewThread,
  width: number,
  theme: Theme,
): string[] {
  const hunk = plainText(thread.diffHunk).split("\n")[0]?.trim() ?? "";
  const lines =
    hunk === ""
      ? []
      : [theme.fg("dim", truncateToWidth(`  ${hunk}`, Math.max(0, width)))];
  thread.comments.forEach((comment, index) => {
    const author = paint(theme, accent(theme), plainText(comment.author));
    lines.push(
      index === 0
        ? `  ${theme.fg("muted", thread.line === undefined ? "the file" : `line ${thread.line}`)}  ${author}`
        : `  ↳ ${author}`,
    );
    lines.push(
      ...wrapTextWithAnsi(
        plainText(comment.body).trim(),
        Math.max(8, width - 4),
      ).map((line) => `    ${line}`),
    );
  });
  return lines;
}

/** How the pull request stands with its reviewers, in words. */
function decisionSays(pr: PullRequest, theme: Theme): string {
  switch (pr.reviewDecision) {
    case "approved":
      return theme.fg("success", "approved");
    case "changes-requested":
      return theme.fg("error", "changes requested");
    case "review-required":
      return theme.fg("muted", "review required");
    case undefined:
      return theme.fg("muted", "no review yet");
  }
}

/**
 * The review as rows of text, all of it: where it stands, the threads by
 * file, each whole, and the submitted reviews. Its box scrolls, so nothing
 * is left out for want of room.
 */
function reviewText(
  subject: PullRequest,
  detail: PullRequestDetail,
  showAll: boolean,
  width: number,
  theme: Theme,
): { rows: string[]; threads: number } {
  const dot = theme.fg("dim", "  ·  ");
  const branch = (name: string) =>
    paint(theme, themeColor(theme, GIT_COLOR), plainText(name));
  const rows = [
    [
      `${branch(subject.branch)} ${theme.fg("dim", "→")} ${branch(subject.base)}`,
      ...(subject.isDraft ? [theme.fg("muted", "draft")] : []),
      `checks ${theme.fg(checkColor(subject), checkGlyph(subject.checks))}`.trimEnd(),
      decisionSays(subject, theme),
    ].join(dot),
  ];
  const groups = unresolvedThreads(detail, {
    includeBots: showAll,
    includeResolved: showAll,
  });
  for (const group of groups) {
    rows.push("", theme.bold(plainText(group.path)));
    for (const thread of group.threads)
      rows.push(...threadLines(thread, width, theme));
  }
  const threads = groups.reduce((sum, group) => sum + group.threads.length, 0);
  const reviews = showAll
    ? detail.reviews
    : detail.reviews.filter((review) => !review.isBot);
  if (reviews.length > 0) {
    rows.push("", theme.bold("Reviews"));
    for (const review of reviews) {
      rows.push(
        `  ${paint(theme, accent(theme), plainText(review.author))}  ${theme.fg("muted", REVIEWED[review.state])}`,
      );
    }
  }
  return { rows, threads };
}

/** A box on screen and where it is, for the wheel. */
export interface Region extends Box {
  x: number;
  y: number;
}

/** What a frame of the overview drew, for the keys and the wheel. */
export interface OverviewFrame {
  lines: string[];
  /** The path of the worktree whose row has the cursor, if a row was drawn for it. */
  path?: string;
  /** The number of the pull request whose row has the cursor, likewise. */
  pr?: number;
  /** How many rows a page of each list has. */
  rooms: Record<Focus, number>;
  /** Where each list is, when it is drawn. */
  boxes: Partial<Record<Focus, Region>>;
}

/** One box for a state that has no lists: being read, no layout, a failure. */
function alone(
  rows: string[],
  columns: number,
  height: number,
  theme: Theme,
  out: "close" | "back" = "close",
): OverviewFrame {
  // Nothing scrolls here, so no count of what is below.
  const frame = textBox("Git", rows, 0, theme, {
    width: columns,
    height: Math.max(0, height - 1),
    accent: accent(theme),
    focused: true,
    counted: false,
  });
  return {
    lines: screenOf(
      frame.lines,
      screenHints([], out, columns, theme),
      columns,
      height,
    ),
    rooms: { worktrees: 0, prs: 0 },
    boxes: {},
  };
}

/** What there is to say while there are no worktrees to list: the rows of the one box. */
function unread(
  panel: GitPanel | undefined,
  view: PanelView,
  theme: Theme,
): string[] | undefined {
  if (view.failed !== undefined)
    return [
      `The repository could not be read: ${plainText(view.failed).replace(/\s+/g, " ").trim()}`,
      "",
      theme.fg("muted", "r reads it again"),
    ];
  if (panel === undefined) return [theme.fg("dim", "Reading the worktrees…")];
  if (panel.snapshot === undefined)
    return [
      "Not in a bare-repo worktree layout.",
      "",
      theme.fg("muted", "/git worktree init converts this repository"),
    ];
  return undefined;
}

/**
 * How high the boxes of one column are, top to bottom, in `depth` rows.
 * `wants` is what each asks for and `caps` the most it gets while another
 * still wants room; the last takes what is left. The one that has the
 * focus (`first`) is served first, so a short screen keeps the list the
 * keys work in. The first `lists` of them are lists a key goes to.
 */
function stack(
  depth: number,
  wants: readonly number[],
  caps: readonly number[],
  first: number,
  lists = 1,
): number[] {
  const heights = wants.map(() => 0);
  const last = wants.length - 1;
  let left = Math.max(0, depth);
  const others = wants.map((_, at) => at).filter((at) => at !== first);
  // The focused list has a few rows before any other box has its first.
  // But never the rows another list needs to be there at all: `tab` goes
  // to it, and has to find the way back at the same size.
  const beside = others.filter((at) => at < lists).length;
  const own = Math.min(
    left,
    Math.max(3, Math.min(wants[first] ?? 0, 5, left - 3 * beside)),
  );
  heights[first] = own;
  left -= own;
  for (const at of others) {
    if (left < 3) break;
    heights[at] = 3;
    left -= 3;
  }
  for (const at of [first, ...others]) {
    if (at === last || (heights[at] ?? 0) === 0) continue;
    const more = Math.min(
      Math.max(0, Math.min(wants[at] ?? 0, caps[at] ?? 0) - (heights[at] ?? 0)),
      left,
    );
    heights[at] = (heights[at] ?? 0) + more;
    left -= more;
  }
  // What is left is the last one's, or the focused list's where that has no box.
  const rest = (heights[last] ?? 0) > 0 ? last : first;
  heights[rest] = (heights[rest] ?? 0) + left;
  return heights;
}

/**
 * The root screen: the worktrees, the open pull requests once GitHub
 * answers, and of the active worktree its status and as much of its log as
 * fits. From 120 columns the lists are on the left and the active worktree
 * on the right; under that all four are one column. The cursor of each list
 * is drawn from the first frame, with the bar on the list the keys work in.
 * Exactly `height` rows of `width` columns, with what it drew the cursors
 * on. Pure, so it is unit-tested on fixed panels.
 */
export function renderOverview(
  panel: GitPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): OverviewFrame {
  [width, height] = shape(width, height);
  const state = unread(panel, view, theme);
  if (state) return alone(state, width, height, theme);
  const snapshot = panel?.snapshot;
  if (panel === undefined || snapshot === undefined)
    return alone([], width, height, theme);

  const depth = Math.max(0, height - 1);
  const focus: Focus = view.focus ?? "worktrees";
  const ink = accent(theme);
  const entries = snapshot.entries;
  // A scratch worktree is on no list, and still the one the session may be in.
  const active = [...entries, ...snapshot.scratch].find(
    (entry) => entry.path === snapshot.active,
  );
  const hasPrs = view.prs !== undefined || view.prsPending === true;
  const open = view.prs?.prs ?? [];

  // Where the boxes go, and how high each is.
  const wide = width >= BESIDE;
  const leftWidth = wide ? Math.round(width * 0.48) : width;
  const rightWidth = wide ? width - leftWidth : width;
  const wants = {
    worktrees: Math.max(1, entries.length) + 2,
    prs: Math.max(1, open.length) + 2,
    status: Math.max(1, panel.status.length) + 2,
  };
  const half = Math.max(3, Math.floor(depth / 2));
  let heights: { worktrees: number; prs: number; status: number; log: number };
  if (wide) {
    // The pull requests keep to the foot of their column, the worktrees have the rest.
    const prs = hasPrs && depth >= 6 ? Math.min(wants.prs, half) : 0;
    const status = depth >= 6 ? Math.min(wants.status, half) : depth;
    heights = {
      worktrees: focus === "prs" && depth < 6 && hasPrs ? 0 : depth - prs,
      prs: focus === "prs" && depth < 6 && hasPrs ? depth : prs,
      status,
      log: depth - status,
    };
  } else {
    const third = Math.max(3, Math.floor(depth / 3));
    const quarter = Math.max(3, Math.floor(depth / 4));
    const column = hasPrs
      ? stack(
          depth,
          [wants.worktrees, wants.prs, wants.status, 3],
          [third, third, quarter, depth],
          focus === "prs" ? 1 : 0,
          2,
        )
      : stack(
          depth,
          [wants.worktrees, wants.status, 3],
          [third, quarter, depth],
          0,
        );
    const [worktrees = 0, second = 0, third_ = 0, fourth = 0] = column;
    heights = hasPrs
      ? { worktrees, prs: second, status: third_, log: fourth }
      : { worktrees, prs: 0, status: second, log: third_ };
  }

  const worktrees = listBox(
    `Worktrees${entries.length ? ` · ${entries.length}` : ""}`,
    worktreeRows(snapshot, Math.max(0, leftWidth - 6), theme),
    theme,
    {
      width: leftWidth,
      height: heights.worktrees,
      accent: ink,
      focused: focus === "worktrees",
      cursor: entries.findIndex((entry) => entry.path === view.selectedPath),
      empty: "No worktrees.",
    },
  );
  const prs = listBox(
    `Pull requests${open.length ? ` · ${open.length}` : ""}`,
    view.prs === undefined
      ? []
      : pullRequestRows(view.prs, Math.max(0, leftWidth - 6), theme),
    theme,
    {
      width: leftWidth,
      height: heights.prs,
      accent: ink,
      focused: focus === "prs",
      cursor: open.findIndex((pr) => pr.number === view.selectedPr),
      empty: view.prs === undefined ? "Reading…" : "No open pull requests.",
    },
  );

  const room = Math.max(0, heights.status - 2);
  const status =
    active === undefined
      ? [theme.fg("dim", "No active worktree.")]
      : panel.status.length === 0
        ? [theme.fg("dim", "clean")]
        : panel.status.length <= room
          ? panel.status.map((line) => statusLine(line, theme))
          : [
              ...panel.status
                .slice(0, Math.max(0, room - 1))
                .map((line) => statusLine(line, theme)),
              theme.fg(
                "dim",
                `… ${panel.status.length - Math.max(0, room - 1)} more`,
              ),
            ];
  const log =
    active === undefined
      ? []
      : panel.log.length === 0
        ? [theme.fg("dim", "No commits yet.")]
        : panel.log.map((line) => logLine(line, theme));
  const whose = active ? ` of ${plainText(active.name)}` : "";
  const box = (title: string, rows: string[], rows_: number): string[] =>
    rows_ < 1
      ? []
      : section(title, rows, rightWidth, theme, { height: rows_ }).slice(
          0,
          rows_,
        );
  const statusBox = box(
    `Status${whose}${active && panel.status.length ? ` · ${panel.status.length} changed` : ""}`,
    status,
    heights.status,
  );
  const logBox = box(`Log${whose}`, log, heights.log);

  const left = [
    ...(heights.worktrees > 0 ? worktrees.lines : []),
    ...(heights.prs > 0 ? prs.lines : []),
  ];
  const right = [...statusBox, ...logBox];
  const body = wide ? beside([left, right], depth) : [...left, ...right];

  // A row says which one it is only with room, after its cursor, for a
  // pull request's whole number or the start of a worktree's name.
  const named = leftWidth - 6;
  const shownPath =
    named >= 4 && heights.worktrees > 0 && worktrees.shown >= 0
      ? entries[worktrees.shown]?.path
      : undefined;
  const at = heights.prs > 0 && prs.shown >= 0 ? open[prs.shown] : undefined;
  const shownPr =
    at !== undefined && named >= `#${at.number}`.length ? at.number : undefined;
  const entry =
    focus === "worktrees"
      ? entries.find((candidate) => candidate.path === shownPath)
      : undefined;
  const pr =
    focus === "prs"
      ? open.find((candidate) => candidate.number === shownPr)
      : entry && pullRequestOf(view.prs, entry);
  const keys = overviewKeys({
    focus,
    ...(entry ? { entry } : {}),
    ...(snapshot.active === undefined ? {} : { active: snapshot.active }),
    ...(pr ? { pr } : {}),
    open: heights.prs > 0 ? open.length : 0,
    worktrees: heights.worktrees > 0,
    lists: heights.worktrees > 0 || heights.prs > 0,
    ...(snapshot.default === undefined ? {} : { default: snapshot.default }),
    browsable: browsable(panel),
    ...(view.room ? { room: true } : {}),
  });
  return {
    lines: screenOf(
      body,
      screenHints(keys.hints, "close", width, theme),
      width,
      height,
    ),
    ...(shownPath === undefined ? {} : { path: shownPath }),
    ...(shownPr === undefined ? {} : { pr: shownPr }),
    rooms: { worktrees: worktrees.room, prs: prs.room },
    boxes: {
      ...(heights.worktrees > 0
        ? {
            worktrees: {
              x: 0,
              y: 0,
              width: leftWidth,
              height: heights.worktrees,
            },
          }
        : {}),
      ...(heights.prs > 0
        ? {
            prs: {
              x: 0,
              y: heights.worktrees,
              width: leftWidth,
              height: heights.prs,
            },
          }
        : {}),
    },
  };
}

/** What a frame of the review drew. */
export interface ReviewFrame {
  lines: string[];
  /** The rows the text has: a page of it. */
  room: number;
  /** The offset that was drawn, never past the end. */
  offset: number;
  /** The number of the pull request the box names, if one is drawn. */
  subject?: number;
}

/**
 * The review screen: the subject pull request (see `subjectPullRequest`)
 * in one box that scrolls, with every thread whole. Its title says which
 * one it is and how many threads are open; what the threads leave out is
 * said on the box's last rows.
 */
export function renderReview(
  panel: GitPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): ReviewFrame {
  [width, height] = shape(width, height);
  const state = unread(panel, view, theme);
  if (state) {
    const { lines } = alone(state, width, height, theme, "back");
    return { lines, room: 0, offset: 0 };
  }
  const box = {
    width,
    height: Math.max(0, height - 1),
    accent: accent(theme),
    // The screen's only box, so it always wears the accent.
    focused: true,
  };
  const subject = subjectPullRequest(panel?.snapshot, view);
  const showAll = view.showAll === true;
  const done = (
    frame: { lines: string[]; room: number; offset: number },
    named: boolean,
  ): ReviewFrame => ({
    lines: screenOf(
      frame.lines,
      screenHints(
        reviewKeys(named ? subject : undefined, showAll, browsable(panel)),
        "back",
        width,
        theme,
      ),
      width,
      height,
    ),
    room: frame.room,
    offset: frame.offset,
    ...(named && subject ? { subject: subject.number } : {}),
  });
  /** A state of the whole screen, said in the box: nothing scrolls there. */
  const says = (title: string, rows: string[], named: boolean): ReviewFrame =>
    done(textBox(title, rows, 0, theme, { ...box, counted: false }), named);
  const again = theme.fg("muted", "r reads it again");
  const flat = (text: string) => plainText(text).replace(/\s+/g, " ").trim();
  if (subject === undefined) {
    // Not known to be gone while the list that would have it is not read.
    if (view.prs === undefined)
      return says(
        "Pull request",
        view.prsPending
          ? [theme.fg("dim", "Reading the pull requests…")]
          : [
              view.prsFailed === undefined
                ? "The pull requests could not be read."
                : `The pull requests could not be read: ${flat(view.prsFailed)}`,
              "",
              again,
            ],
        false,
      );
    return says(
      "Pull request",
      [
        theme.fg(
          "dim",
          // Not that it is closed: the list is GitHub's first hundred, and
          // one that is not on it may only have fallen off its end.
          "This pull request is not among the open ones GitHub lists any more.",
        ),
      ],
      false,
    );
  }
  // The title in the border names it by its number: where that has no room, nothing does.
  const number = `#${subject.number}`;
  const inner = Math.max(0, width - 4);
  const named = box.height >= 1 && inner > number.length;
  const name = `${number} ${flat(subject.title)}`;
  /** The name, and `count` after it where the number still has room before it. */
  const titled = (count?: string): string => {
    const room = inner - (count === undefined ? 0 : count.length + 3);
    return count !== undefined && room > number.length
      ? `${wordsWithin(name, room)} · ${count}`
      : wordsWithin(name, inner);
  };
  const detail = view.detail;
  if (detail === undefined || detail.number !== subject.number) {
    const failed =
      view.detailFailed?.number === subject.number
        ? view.detailFailed.says
        : undefined;
    return says(
      titled(),
      failed === undefined
        ? [theme.fg("dim", "Reading the review…")]
        : [`The review could not be read: ${flat(failed)}`, "", again],
      named,
    );
  }
  const { rows, threads } = reviewText(
    subject,
    detail,
    showAll,
    Math.max(0, width - 4),
    theme,
  );
  const hidden = showAll ? 0 : hiddenThreadCount(detail);
  const count = showAll
    ? // All that were read: GitHub may have more, which the last rows say.
      detail.truncated
      ? `the first ${threads} threads`
      : `${threads} thread${threads === 1 ? "" : "s"} in all`
    : threads === 0
      ? // Left out is not closed: an outdated thread may still be open.
        hidden > 0
        ? "no thread is shown"
        : "no thread is open"
      : `${threads} thread${threads === 1 ? " is" : "s are"} open`;
  const stale =
    view.detailFailed?.number === subject.number
      ? view.detailFailed.says
      : undefined;
  const aside = [
    // What is drawn is the read before: said, never passed off as new.
    ...(stale === undefined
      ? []
      : [
          theme.fg(
            "warning",
            `It could not be read again: ${flat(stale)} · r tries again`,
          ),
        ]),
    ...(hidden > 0
      ? [theme.fg("muted", `${hidden} resolved or from bots · A shows them`)]
      : []),
    ...(detail.truncated
      ? [
          theme.fg(
            "muted",
            browsable(panel)
              ? "GitHub has more than one page shows · o opens it in the browser"
              : "GitHub has more than one page shows",
          ),
        ]
      : []),
  ];
  return done(
    textBox(titled(count), rows, view.offset ?? 0, theme, { ...box, aside }),
    named,
  );
}
