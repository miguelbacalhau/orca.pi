import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  hyperlink,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  type PullRequest,
  type PullRequestDetail,
  pullRequestFor,
  type ReviewThread,
  unresolvedThreads,
} from "../../core/github/api.ts";
import {
  COLUMN_GAP,
  columnWidths,
  fill,
  fitColumns,
  grid,
  padTo,
  plainText,
  section,
  shape,
  windowed,
} from "../../core/layout/api.ts";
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

/** Which list the cursor is in. */
export type Focus = "worktrees" | "prs";

/** What the mode, rather than the world, decides about the drawing. */
export interface PanelView {
  focus?: Focus;
  selectedPath?: string;
  /** The Pull requests list's selection, by number. */
  selectedPr?: number;
  /**
   * Undefined until the first index lands — and forever when `gh`, auth, or
   * a GitHub `origin` is missing, which is exactly the promised
   * degradation: no Pull requests box, and the panel is the one it was.
   */
  prs?: PullRequestIndex;
  /** A fetch is in flight: the Pull requests box is up before its rows are. */
  prsPending?: boolean;
  /** The subject pull request, warmed as the cursor settles. */
  detail?: PullRequestDetail;
  /** Whether the review keeps resolved and outdated threads, and bots. */
  showAll?: boolean;
}

/**
 * The pull request a screen is about: the Pull requests selection while
 * that list has focus, the selected worktree's while Worktrees has it, and
 * the active checkout's otherwise.
 */
export function subjectPullRequest(
  snapshot: WorktreeSnapshot | undefined,
  view: PanelView,
): PullRequest | undefined {
  if (view.focus === "prs") {
    return view.prs?.prs.find((pr) => pr.number === view.selectedPr);
  }
  const path =
    view.focus === "worktrees" ? view.selectedPath : snapshot?.active;
  const entry = snapshot?.entries.find((candidate) => candidate.path === path);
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
 * The open pull requests as a grid: number, check verdict, review decision,
 * and last the branch, which is the one the box may clip. The number is an
 * OSC 8 hyperlink, which pi maps to a click in the fullscreen TUI and the
 * terminal itself handles inline — either way it costs no columns. A draft
 * renders its number dim rather than in accent, so "not finished" reads
 * without a word for it.
 *
 * When a checkout is ahead of the pull request head the verdict is replaced
 * by a dim `↑n`: a green tick beside unpushed commits would be a lie about
 * which tree was tested.
 */
function pullRequestRows(
  index: PullRequestIndex,
  selected: number,
  theme: Theme,
): string[] {
  return grid(
    index.prs.map((pr, row) => {
      const ahead = index.ahead.get(pr.number);
      const word = decisionWord(pr);
      return [
        `${row === selected ? paint(theme, accent(theme), "›") : " "} ${paint(
          theme,
          pr.isDraft ? "dim" : accent(theme),
          hyperlink(`#${pr.number}`, plainText(pr.url)),
        )}`,
        ahead === undefined || ahead === 0
          ? theme.fg(checkColor(pr), checkGlyph(pr.checks))
          : theme.fg("muted", ahead < 0 ? "↑?" : `↑${ahead}`),
        word === "" ? "" : theme.fg(decisionColor(pr), word),
        paint(theme, themeColor(theme, GIT_COLOR), plainText(pr.branch)),
      ];
    }),
  );
}

/** The loading and unsupported states every screen shares, or nothing. */
function placeholder(panel: GitPanel | undefined): string | undefined {
  if (panel === undefined) return "loading…";
  if (panel.snapshot === undefined) return "not in a bare-repo worktree layout";
  return undefined;
}

/**
 * The worktree rows as a grid: name and active marker, then branch.
 * `rowWidth` is what a row can fill inside its box. Both keep their full
 * width while they fit; when they do not, they are cut — the wider first,
 * never below their caps — and the box clips what is left.
 */
function worktreeRows(
  snapshot: WorktreeSnapshot,
  selected: number,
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
    rowWidth - 2 - COLUMN_GAP.length,
  ) ?? [NAME_MAX, BRANCH_MAX];

  return grid(
    entries.map((entry, index) => {
      const mark = marker(entry);
      const name = truncateToWidth(
        entry.name,
        Math.max(0, nameWidth - mark.length),
        "…",
      );
      return [
        `${index === selected ? paint(theme, accent(theme), "›") : " "} ${theme.fg("text", name)}${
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

/** One review thread: where it is, who opened it, what they said. */
function threadLines(
  thread: ReviewThread,
  width: number,
  theme: Theme,
): string[] {
  const hunk = plainText(thread.diffHunk).split("\n")[0]?.trim() ?? "";
  const lines = hunk === "" ? [] : [theme.fg("muted", `  ${hunk}`)];
  thread.comments.forEach((comment, index) => {
    const author = paint(theme, accent(theme), plainText(comment.author));
    lines.push(
      index === 0 ? `  :${thread.line ?? "?"}  ${author}` : `  ↳ ${author}`,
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

/**
 * The review: unresolved threads by file, as many as fit in `depth` rows,
 * then the submitted reviews, then a footer naming what was elided. It gets
 * the full screen because a review comment is prose.
 */
function reviewRows(
  view: PanelView,
  subject: PullRequest | undefined,
  width: number,
  depth: number,
  theme: Theme,
): string[] {
  if (subject === undefined) {
    return [theme.fg("dim", "(no pull request for this worktree)")];
  }
  const detail = view.detail;
  if (detail === undefined || detail.number !== subject.number) {
    return [theme.fg("dim", "loading…")];
  }
  const showAll = view.showAll === true;

  const lines = [
    `${paint(theme, accent(theme), `#${subject.number}`)} ${plainText(subject.title)}`,
    [
      `${paint(theme, themeColor(theme, GIT_COLOR), plainText(subject.branch))} ${theme.fg("dim", "→")} ${paint(theme, themeColor(theme, GIT_COLOR), plainText(subject.base))}`,
      ...[
        ...(subject.isDraft ? ["draft"] : []),
        `checks ${checkGlyph(subject.checks)}`.trimEnd(),
        subject.reviewDecision ?? "no review yet",
      ].map((part) => theme.fg("muted", part)),
    ].join(theme.fg("dim", "  ·  ")),
  ];

  const groups = unresolvedThreads(detail, {
    includeBots: showAll,
    includeResolved: showAll,
  });
  // A thread is drawn whole or not at all, and the last row is kept for
  // the count of what did not fit.
  let drawn = 0;
  for (const group of groups) {
    lines.push("", theme.fg("muted", plainText(group.path)));
    for (const thread of group.threads) {
      const block = threadLines(thread, width, theme);
      if (lines.length + block.length > depth - 1) continue;
      drawn++;
      lines.push(...block);
    }
  }
  const total = groups.reduce((sum, group) => sum + group.threads.length, 0);
  if (total === 0) {
    lines.push("", theme.fg("dim", "(no unresolved review threads)"));
  } else if (total > drawn) {
    lines.push(theme.fg("dim", `… ${total - drawn} more threads`));
  }

  const reviews = showAll
    ? detail.reviews
    : detail.reviews.filter((review) => !review.isBot);
  if (reviews.length > 0) {
    lines.push("", theme.fg("muted", "Reviews"));
    for (const review of reviews) {
      lines.push(
        `  ${paint(theme, accent(theme), plainText(review.author))}  ${theme.fg("muted", plainText(review.state))}`,
      );
    }
  }

  const hidden = showAll ? 0 : hiddenThreadCount(detail);
  if (hidden > 0) {
    lines.push(
      "",
      theme.fg("muted", `${hidden} resolved or from bots (A to show)`),
    );
  }
  if (detail.truncated) {
    lines.push("", theme.fg("muted", "more on GitHub than one page shows"));
  }
  return lines;
}

/**
 * The root screen: on the left the worktrees, and under them — once GitHub
 * answers — the open pull requests, up to half the column; on the right the
 * Status box, up to half the column and saying how many lines it left out,
 * with the Log box taking the rest. Exactly `height` rows of `width`
 * columns. Pure, so it is unit-tested on fixed panels.
 */
export function renderOverview(
  panel: GitPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): string[] {
  [width, height] = shape(width, height);
  const state = placeholder(panel);
  if (state !== undefined) return fill([state], width, height);
  const snapshot = panel?.snapshot;
  if (snapshot === undefined || panel === undefined)
    return fill([], width, height);

  // The gap row between the boxes, then at most half the rest for status,
  // never less than one line of it.
  const halfMax = Math.max(3, Math.floor((height - 1) / 2));
  let status: string[];
  if (snapshot.active === undefined) {
    status = [theme.fg("dim", "(no active worktree)")];
  } else if (panel.status.length === 0) {
    status = [theme.fg("dim", "clean")];
  } else if (panel.status.length <= halfMax - 2) {
    status = panel.status.map((line) => statusLine(line, theme));
  } else {
    const shown = Math.max(0, halfMax - 3);
    status = panel.status
      .slice(0, shown)
      .map((line) => statusLine(line, theme));
    status.push(theme.fg("dim", `… ${panel.status.length - shown} more`));
  }
  const statusHeight = Math.min(status.length + 2, halfMax);
  const logHeight = height - 1 - statusHeight;
  const log =
    snapshot.active === undefined
      ? [theme.fg("dim", "(no active worktree)")]
      : panel.log.length === 0
        ? [theme.fg("dim", "(no commits)")]
        : panel.log.map((line) => logLine(line, theme));
  const selected =
    view.focus === "worktrees"
      ? snapshot.entries.findIndex((entry) => entry.path === view.selectedPath)
      : -1;

  // Retain two columns even at narrow widths; each box clips its own content.
  const gap = width >= 5 ? 1 : 0;
  const leftWidth = Math.floor((width - gap) * 0.48);
  const rightWidth = width - gap - leftWidth;
  const worktrees = worktreeRows(
    snapshot,
    selected,
    Math.max(0, leftWidth - 3),
    theme,
  );
  if (worktrees.length === 0) worktrees.push(theme.fg("dim", "(no worktrees)"));

  // Without GitHub there is no box at all; with it the box is as tall as
  // its rows, up to half the column, windowed around the cursor.
  let pullRequests: string[] = [];
  if (view.prs !== undefined || view.prsPending === true) {
    const cursor =
      view.focus === "prs" && view.prs !== undefined
        ? view.prs.prs.findIndex((pr) => pr.number === view.selectedPr)
        : -1;
    const all =
      view.prs === undefined
        ? [theme.fg("dim", "…")]
        : view.prs.prs.length === 0
          ? [theme.fg("dim", "(no open pull requests)")]
          : pullRequestRows(view.prs, cursor, theme);
    const prHeight = Math.min(all.length + 2, halfMax);
    const shown = windowed(all, cursor, prHeight - 2, (count) =>
      theme.fg("dim", `… ${count} more`),
    );
    pullRequests = [
      padTo("", leftWidth),
      ...section("Pull requests", shown.rows, leftWidth, theme, {
        accent: accent(theme),
        focused: view.focus === "prs",
        selected: shown.selected,
        height: prHeight,
      }),
    ];
  }

  const worktreesHeight = height - pullRequests.length;
  const shownWorktrees = windowed(
    worktrees,
    selected,
    worktreesHeight - 2,
    (count) => theme.fg("dim", `… ${count} more`),
  );

  const right = fill(
    [
      ...section("Status", status, rightWidth, theme, { height: statusHeight }),
      padTo("", rightWidth),
      ...section("Log", log, rightWidth, theme, { height: logHeight }),
    ],
    rightWidth,
    height,
  );
  const left = fill(
    [
      ...section("Worktrees", shownWorktrees.rows, leftWidth, theme, {
        accent: accent(theme),
        focused: view.focus === "worktrees",
        selected: shownWorktrees.selected,
        height: worktreesHeight,
      }),
      ...pullRequests,
    ],
    leftWidth,
    height,
  );
  return left.map(
    (line, index) => line + " ".repeat(gap) + (right[index] ?? ""),
  );
}

/**
 * The review screen: the subject pull request — see `subjectPullRequest` —
 * filling the screen with its unresolved threads.
 */
export function renderReview(
  panel: GitPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): string[] {
  [width, height] = shape(width, height);
  const state = placeholder(panel);
  if (state !== undefined) return fill([state], width, height);
  const snapshot = panel?.snapshot;
  if (snapshot === undefined) return fill([], width, height);
  return fill(
    section(
      "Pull request",
      reviewRows(
        view,
        subjectPullRequest(snapshot, view),
        Math.max(0, width - 3),
        height - 2,
        theme,
      ),
      width,
      theme,
      // The screen's only box, so it always wears the accent.
      { accent: accent(theme), focused: true, height },
    ),
    width,
    height,
  );
}
