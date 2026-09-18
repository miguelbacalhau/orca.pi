import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  hyperlink,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  checkGlyph,
  hiddenThreadCount,
  type PullRequest,
  type PullRequestDetail,
  pullRequestFor,
  type ReviewThread,
  unresolvedThreads,
} from "../../core/github/api.ts";
import type {
  WorktreeEntry,
  WorktreeSnapshot,
} from "../../core/worktree/api.ts";
import type { GitPanel } from "./mode.ts";

const STATUS_DEPTH = 12;
const CONFLICTS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
/** Below this the pull-request cell is dropped rather than shown as a stub. */
const PR_CELL_MIN = 4;
/** How many review threads the review section draws before eliding. */
const THREAD_DEPTH = 8;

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

/** The full-width section under the columns: local history, or the review. */
export type Band = "log" | "pr";

/** What the mode, rather than the world, decides about the drawing. */
export interface PanelView {
  focused: boolean;
  selectedPath?: string;
  /**
   * Undefined until the first index lands — and forever when `gh`, auth, or
   * a GitHub `origin` is missing, which is exactly the promised
   * degradation: the cells stay blank and the panel is the one it was.
   */
  prs?: PullRequestIndex;
  /** A fetch is in flight, which is the only thing that draws a `…` cell. */
  prsPending?: boolean;
  /** The subject row's pull request, warmed as the cursor settles. */
  detail?: PullRequestDetail;
  band?: Band;
  /** Whether the review keeps resolved and outdated threads, and bots. */
  showAll?: boolean;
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

/**
 * Keep ANSI sequences and graphemes intact, and pad by terminal columns. A
 * row may carry an OSC 8 hyperlink, whose escape occupies no columns at
 * all, so nothing here is ever sized through `String.length`.
 */
function padTo(text: string, width: number): string {
  const clipped = truncateToWidth(text, Math.max(0, width), "");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function statusLine(line: string, theme: Theme): string {
  const pair = line.slice(0, 2);
  if (CONFLICTS.has(pair)) return theme.fg("error", pair) + line.slice(2);
  const roles: Record<string, ThemeColor> = {
    A: "toolDiffAdded",
    M: "warning",
    T: "warning",
    D: "toolDiffRemoved",
    "?": "accent",
    R: "accent",
    C: "accent",
  };
  return (
    Array.from(pair, (char) =>
      roles[char] === undefined ? char : theme.fg(roles[char], char),
    ).join("") + line.slice(2)
  );
}

function logLine(line: string, theme: Theme): string {
  const space = line.indexOf(" ");
  return space < 0
    ? theme.fg("accent", line)
    : theme.fg("accent", line.slice(0, space)) + line.slice(space);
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
 * The row's pull-request cell, degraded to whatever fits: number, verdict,
 * and review decision; then number and verdict; then the number alone. The
 * number is an OSC 8 hyperlink, which pi maps to a click in the fullscreen
 * TUI and the terminal itself handles inline — either way it costs no
 * columns. A draft renders its number dim rather than in accent, so
 * "not finished" reads without a word for it.
 *
 * When the checkout is ahead of the pull request head the verdict is
 * replaced by a dim `↑n`: a green tick beside unpushed commits would be a
 * lie about which tree was tested.
 */
function prCell(
  pr: PullRequest,
  ahead: number | undefined,
  width: number,
  theme: Theme,
): string {
  const number = theme.fg(
    pr.isDraft ? "dim" : "accent",
    hyperlink(`#${pr.number}`, pr.url),
  );
  const verdict =
    ahead === undefined || ahead === 0
      ? theme.fg(checkColor(pr), checkGlyph(pr.checks))
      : theme.fg("dim", ahead < 0 ? "↑?" : `↑${ahead}`);
  const decision = theme.fg(decisionColor(pr), `●${decisionWord(pr)}`);

  const candidates = [
    `${number} ${verdict} ${decision}`,
    `${number} ${verdict}`,
    number,
  ];
  return candidates.find((cell) => visibleWidth(cell) <= width) ?? "";
}

/** A section owns all of its styling, including its selected row. */
function section(
  title: string,
  rows: string[],
  width: number,
  theme: Theme,
  focused = false,
  selected = -1,
  height = rows.length + 2,
): string[] {
  const inner = Math.max(0, width - 2);
  const border = (text: string) =>
    theme.fg(focused ? "borderAccent" : "borderMuted", text);
  const label = truncateToWidth(` ${title} `, inner, "");
  const lines = [
    border("┌") +
      theme.fg("mdHeading", label) +
      border(`${"─".repeat(Math.max(0, inner - visibleWidth(label)))}┐`),
  ];
  for (let index = 0; index < height - 2; index++) {
    const row = padTo(` ${rows[index] ?? ""}`, inner);
    lines.push(
      border("│") +
        (index === selected ? theme.inverse(row) : row) +
        border("│"),
    );
  }
  lines.push(border(`└${"─".repeat(inner)}┘`));
  return lines.map((line) => padTo(line, width));
}

/**
 * The worktree rows: name, markers, branch, and — when the index has one
 * and the box has room — the pull request. `rowWidth` is what a row can
 * fill inside its box, so the cell degrades to the columns that are left
 * after the local facts, which come first.
 */
function worktreeRows(
  snapshot: WorktreeSnapshot,
  view: PanelView,
  selected: number,
  rowWidth: number,
  theme: Theme,
): string[] {
  return snapshot.entries.map((entry, index) => {
    const activeMarker =
      entry.path === snapshot.active ? ` ${theme.fg("success", "*")}` : "";
    const defaultBadge =
      entry.path === snapshot.default ? `  ${theme.fg("dim", "default")}` : "";
    const branch =
      entry.branch === entry.name
        ? ""
        : `  ${theme.fg(entry.branch === undefined ? "dim" : "accent", entry.branch ?? "(detached)")}`;
    const row = `${index === selected ? "›" : " "} ${theme.fg("text", entry.name)}${activeMarker}${defaultBadge}${branch}`;
    const room = rowWidth - visibleWidth(row) - 2;
    if (room < PR_CELL_MIN) return row;
    const pr = pullRequestOf(view.prs, entry);
    const cell =
      pr !== undefined
        ? prCell(pr, view.prs?.ahead.get(pr.number), room, theme)
        : view.prsPending === true && entry.branch !== undefined
          ? theme.fg("dim", "…")
          : "";
    return cell === "" ? row : `${row}  ${cell}`;
  });
}

/** One review thread: where it is, who opened it, what they said. */
function threadLines(
  thread: ReviewThread,
  width: number,
  theme: Theme,
): string[] {
  const hunk = thread.diffHunk.split("\n")[0]?.trim() ?? "";
  const lines = hunk === "" ? [] : [theme.fg("dim", `  ${hunk}`)];
  thread.comments.forEach((comment, index) => {
    lines.push(
      index === 0
        ? `  :${thread.line ?? "?"}  ${theme.fg("accent", comment.author)}`
        : `  ↳ ${theme.fg("accent", comment.author)}`,
    );
    lines.push(
      ...wrapTextWithAnsi(comment.body.trim(), Math.max(8, width - 4)).map(
        (line) => `    ${line}`,
      ),
    );
  });
  return lines;
}

/**
 * The review: unresolved threads by file, then the submitted reviews, then
 * a footer naming what was elided. It gets the full width because a review
 * comment is prose, which is also why it lives below the columns rather
 * than displacing the status box — that box is local `git status`, and
 * network data never displaces local truth.
 */
function reviewRows(
  view: PanelView,
  subject: PullRequest | undefined,
  width: number,
  theme: Theme,
): string[] {
  if (subject === undefined) {
    return [theme.fg("dim", "No pull request for this worktree")];
  }
  const detail = view.detail;
  if (detail === undefined || detail.number !== subject.number) {
    return [theme.fg("dim", "loading…")];
  }
  const showAll = view.showAll === true;

  const lines = [
    `${theme.fg("accent", `#${subject.number}`)} ${subject.title}`,
    theme.fg(
      "dim",
      [
        `${subject.branch} → ${subject.base}`,
        ...(subject.isDraft ? ["draft"] : []),
        `checks ${checkGlyph(subject.checks)}`.trimEnd(),
        subject.reviewDecision ?? "no review yet",
      ].join("  ·  "),
    ),
  ];

  const groups = unresolvedThreads(detail, {
    includeBots: showAll,
    includeResolved: showAll,
  });
  let drawn = 0;
  for (const group of groups) {
    lines.push("", theme.fg("dim", group.path));
    for (const thread of group.threads) {
      if (drawn >= THREAD_DEPTH) continue;
      drawn++;
      lines.push(...threadLines(thread, width, theme));
    }
  }
  const total = groups.reduce((sum, group) => sum + group.threads.length, 0);
  if (total === 0) {
    lines.push("", theme.fg("dim", "No unresolved review threads"));
  } else if (total > drawn) {
    lines.push(theme.fg("dim", `… ${total - drawn} more threads`));
  }

  const reviews = showAll
    ? detail.reviews
    : detail.reviews.filter((review) => !review.isBot);
  if (reviews.length > 0) {
    lines.push("", theme.fg("dim", "Reviews"));
    for (const review of reviews) {
      lines.push(
        `  ${theme.fg("accent", review.author)}  ${theme.fg("dim", review.state)}`,
      );
    }
  }

  const hidden = showAll ? 0 : hiddenThreadCount(detail);
  if (hidden > 0) {
    lines.push(
      "",
      theme.fg("dim", `${hidden} resolved or from bots (A to show)`),
    );
  }
  if (detail.truncated) {
    lines.push("", theme.fg("dim", "more on GitHub than one page shows"));
  }
  return lines;
}

/**
 * Worktrees on the left, with the Status box on the right and, in the log
 * band, the Log box under it. In the review band the log gives way to a
 * full-width Pull request box under the columns, describing the selected
 * worktree's pull request, or the active checkout's when nothing is
 * selected. Pure, so it is unit-tested on fixed panels.
 */
export function renderPanel(
  panel: GitPanel | undefined,
  view: PanelView,
  width: number,
  theme: Theme,
): string[] {
  width = Math.max(0, Math.floor(width));
  const state =
    panel === undefined
      ? "loading…"
      : panel.snapshot === undefined
        ? "not in a bare-repo worktree layout"
        : undefined;
  if (state !== undefined) return [truncateToWidth(state, width, "")];
  const snapshot = panel?.snapshot;
  if (snapshot === undefined || panel === undefined) return [];

  const status =
    snapshot.active === undefined
      ? [theme.fg("dim", "(no active checkout)")]
      : panel.status.length === 0
        ? [theme.fg("dim", "clean")]
        : panel.status
            .slice(0, STATUS_DEPTH)
            .map((line) => statusLine(line, theme));
  if (panel.status.length > STATUS_DEPTH) {
    status.push(
      theme.fg("dim", `… ${panel.status.length - STATUS_DEPTH} more`),
    );
  }
  const log =
    snapshot.active === undefined
      ? [theme.fg("dim", "(no active checkout)")]
      : panel.log.length === 0
        ? [theme.fg("dim", "(no commits)")]
        : panel.log.map((line) => logLine(line, theme));
  const selected = view.focused
    ? snapshot.entries.findIndex((entry) => entry.path === view.selectedPath)
    : -1;

  // Retain two columns even at narrow widths; each box clips its own content.
  const gap = width >= 5 ? 1 : 0;
  const leftWidth = Math.floor((width - gap) * 0.48);
  const rightWidth = width - gap - leftWidth;
  const worktrees = worktreeRows(
    snapshot,
    view,
    selected,
    Math.max(0, leftWidth - 3),
    theme,
  );
  if (worktrees.length === 0) worktrees.push(theme.fg("dim", "(no worktrees)"));

  const review = view.band === "pr";
  const right = review
    ? section("Status", status, rightWidth, theme)
    : [
        ...section("Status", status, rightWidth, theme),
        padTo("", rightWidth),
        ...section("Log", log, rightWidth, theme),
      ];
  const left = section(
    "Worktrees",
    worktrees,
    leftWidth,
    theme,
    view.focused,
    selected,
    Math.max(worktrees.length + 2, right.length),
  );
  const lines = left.map(
    (line, index) =>
      line + " ".repeat(gap) + (right[index] ?? padTo("", rightWidth)),
  );
  if (!review) return lines;

  const subjectEntry = view.focused
    ? snapshot.entries[selected]
    : snapshot.entries.find((entry) => entry.path === snapshot.active);
  const subject =
    subjectEntry === undefined
      ? undefined
      : pullRequestOf(view.prs, subjectEntry);
  lines.push(
    ...section(
      "Pull request",
      reviewRows(view, subject, Math.max(0, width - 3), theme),
      width,
      theme,
    ),
  );
  return lines;
}
