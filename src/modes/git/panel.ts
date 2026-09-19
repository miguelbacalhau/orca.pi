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

const CONFLICTS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
/**
 * How far a crowded row may cut the name column, active marker included,
 * before the pull request gives up parts instead. A row with room is never cut.
 */
const NAME_MAX = 24;
/** How far a crowded row may cut the branch column; see `NAME_MAX`. */
const BRANCH_MAX = 32;
/** Columns between the grid's columns; the pull-request parts sit one apart. */
const COLUMN_GAP = "  ";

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
 * One row's pull-request parts, each styled and unpadded: the number, the
 * verdict, and the review decision. The number is an OSC 8 hyperlink, which
 * pi maps to a click in the fullscreen TUI and the terminal itself handles
 * inline — either way it costs no columns. A draft renders its number dim
 * rather than in accent, so "not finished" reads without a word for it.
 *
 * When the checkout is ahead of the pull request head the verdict is
 * replaced by a dim `↑n`: a green tick beside unpushed commits would be a
 * lie about which tree was tested.
 */
function prParts(
  pr: PullRequest,
  ahead: number | undefined,
  theme: Theme,
): [string, string, string] {
  const number = theme.fg(
    pr.isDraft ? "dim" : "accent",
    hyperlink(`#${pr.number}`, pr.url),
  );
  const verdict =
    ahead === undefined || ahead === 0
      ? theme.fg(checkColor(pr), checkGlyph(pr.checks))
      : theme.fg("dim", ahead < 0 ? "↑?" : `↑${ahead}`);
  const word = decisionWord(pr);
  const decision = word === "" ? "" : theme.fg(decisionColor(pr), word);
  return [number, verdict, decision];
}

/**
 * Pad a cell by terminal columns without clipping it, so a hyperlink's
 * escapes are never cut through.
 */
function padCell(cell: string, width: number): string {
  return cell + " ".repeat(Math.max(0, width - visibleWidth(cell)));
}

/** The widest cell in a column. */
function columnWidth(cells: string[]): number {
  return cells.reduce(
    (widest, cell) => Math.max(widest, visibleWidth(cell)),
    0,
  );
}

/**
 * A section owns all of its styling, including its selected row. Given a
 * `height` it is exactly that tall: rows past it are clipped, missing ones
 * are blank.
 */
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

/** Exactly `height` rows of `width` columns: blank rows added, extra ones cut. */
function fill(lines: string[], width: number, height: number): string[] {
  const out = lines
    .slice(0, Math.max(0, height))
    .map((line) => padTo(line, width));
  while (out.length < height) out.push(" ".repeat(width));
  return out;
}

/** The screen's shape, normalised once per render. */
function shape(width: number, height: number): [number, number] {
  return [Math.max(0, Math.floor(width)), Math.max(0, Math.floor(height))];
}

/** The loading and unsupported states every screen shares, or nothing. */
function placeholder(panel: GitPanel | undefined): string | undefined {
  if (panel === undefined) return "loading…";
  if (panel.snapshot === undefined) return "not in a bare-repo worktree layout";
  return undefined;
}

/**
 * Column widths summing to at most `room`: each column's full width when
 * they fit, otherwise the widest cut first, none below its cap. Undefined
 * when even the caps do not fit.
 */
function fitColumns(
  full: number[],
  caps: number[],
  room: number,
): number[] | undefined {
  const widths = [...full];
  let excess = widths.reduce((sum, w) => sum + w, 0) - room;
  while (excess > 0) {
    let widest = -1;
    widths.forEach((w, i) => {
      if (w > (caps[i] ?? 0) && (widest < 0 || w > (widths[widest] ?? 0)))
        widest = i;
    });
    if (widest < 0) return undefined;
    widths[widest] = (widths[widest] ?? 0) - 1;
    excess--;
  }
  return widths;
}

/**
 * The worktree rows as a grid: name and active marker, branch, then — when
 * the index has one and the box has room — the pull request's number,
 * verdict, and decision, each in its own column. `rowWidth` is what a row
 * can fill inside its box. Names and branches keep their full width while
 * everything fits; when it does not, they are cut — the wider first, never
 * below their caps — before the pull-request columns degrade together,
 * decision first, then verdict, then all of them, so every row shows the
 * same parts.
 */
function worktreeRows(
  snapshot: WorktreeSnapshot,
  view: PanelView,
  selected: number,
  rowWidth: number,
  theme: Theme,
): string[] {
  const entries = snapshot.entries;
  const marker = (entry: WorktreeEntry) =>
    entry.path === snapshot.active ? " *" : "";
  const branchText = (entry: WorktreeEntry) => entry.branch ?? "(detached)";
  const fullName = columnWidth(entries.map((e) => e.name + marker(e)));
  const fullBranch = columnWidth(entries.map(branchText));

  const prs = entries.map((entry): [string, string, string] | undefined => {
    const pr = pullRequestOf(view.prs, entry);
    if (pr !== undefined)
      return prParts(pr, view.prs?.ahead.get(pr.number), theme);
    return view.prsPending === true && entry.branch !== undefined
      ? [theme.fg("dim", "…"), "", ""]
      : undefined;
  });
  const drawn = prs.filter((parts) => parts !== undefined);
  const widths = [0, 1, 2].map((part) =>
    columnWidth(drawn.map((parts) => parts[part])),
  );
  // The richest pull request that fits beside the local columns cut at
  // most to their caps, dropping a part nobody has; failing all of them,
  // the caps, and the box clips what is left.
  let parts = 0;
  let nameWidth = Math.min(fullName, NAME_MAX);
  let branchWidth = Math.min(fullBranch, BRANCH_MAX);
  for (let count = 3; count >= 0; count--) {
    if (count > 0 && (widths[count - 1] ?? 0) === 0) continue;
    const pr =
      count === 0
        ? 0
        : widths.slice(0, count).reduce((sum, w) => sum + w + 1, -1) +
          COLUMN_GAP.length;
    const fit = fitColumns(
      [fullName, fullBranch],
      [NAME_MAX, BRANCH_MAX],
      rowWidth - 2 - COLUMN_GAP.length - pr,
    );
    if (fit !== undefined) {
      [nameWidth, branchWidth] = fit;
      parts = count;
      break;
    }
  }

  return entries.map((entry, index) => {
    const mark = marker(entry);
    const name = truncateToWidth(
      entry.name,
      Math.max(0, nameWidth - mark.length),
      "…",
    );
    const nameCell =
      theme.fg("text", name) +
      (mark === "" ? "" : ` ${theme.fg("success", "*")}`);
    const branch = truncateToWidth(branchText(entry), branchWidth, "…");
    const branchCell = theme.fg(
      entry.branch === undefined ? "dim" : "accent",
      branch,
    );
    let row = `${index === selected ? "›" : " "} ${padCell(nameCell, nameWidth)}${COLUMN_GAP}${padCell(branchCell, branchWidth)}`;
    const cells = prs[index];
    if (parts > 0 && cells !== undefined) {
      row += `${COLUMN_GAP}${cells
        .slice(0, parts)
        .map((cell, part) => padCell(cell, widths[part] ?? 0))
        .join(" ")}`;
    }
    return row.trimEnd();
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
  // A thread is drawn whole or not at all, and the last row is kept for
  // the count of what did not fit.
  let drawn = 0;
  for (const group of groups) {
    lines.push("", theme.fg("dim", group.path));
    for (const thread of group.threads) {
      const block = threadLines(thread, width, theme);
      if (lines.length + block.length > depth - 1) continue;
      drawn++;
      lines.push(...block);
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
 * The root screen: worktrees on the left for the whole height; on the
 * right the Status box, up to half the column and saying how many lines
 * it left out, with the Log box taking the rest. Exactly `height` rows of
 * `width` columns. Pure, so it is unit-tested on fixed panels.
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
  const statusMax = Math.max(3, Math.floor((height - 1) / 2));
  let status: string[];
  if (snapshot.active === undefined) {
    status = [theme.fg("dim", "(no active checkout)")];
  } else if (panel.status.length === 0) {
    status = [theme.fg("dim", "clean")];
  } else if (panel.status.length <= statusMax - 2) {
    status = panel.status.map((line) => statusLine(line, theme));
  } else {
    const shown = Math.max(0, statusMax - 3);
    status = panel.status
      .slice(0, shown)
      .map((line) => statusLine(line, theme));
    status.push(theme.fg("dim", `… ${panel.status.length - shown} more`));
  }
  const statusHeight = Math.min(status.length + 2, statusMax);
  const logHeight = height - 1 - statusHeight;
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

  const right = fill(
    [
      ...section("Status", status, rightWidth, theme, false, -1, statusHeight),
      padTo("", rightWidth),
      ...section("Log", log, rightWidth, theme, false, -1, logHeight),
    ],
    rightWidth,
    height,
  );
  const left = fill(
    section(
      "Worktrees",
      worktrees,
      leftWidth,
      theme,
      view.focused,
      selected,
      height,
    ),
    leftWidth,
    height,
  );
  return left.map(
    (line, index) => line + " ".repeat(gap) + (right[index] ?? ""),
  );
}

/**
 * The review screen: the subject row's pull request, the selection when a
 * row is focused and the active checkout otherwise, filling the screen
 * with its unresolved threads.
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
  const subjectEntry = view.focused
    ? snapshot.entries.find((entry) => entry.path === view.selectedPath)
    : snapshot.entries.find((entry) => entry.path === snapshot.active);
  const subject =
    subjectEntry === undefined
      ? undefined
      : pullRequestOf(view.prs, subjectEntry);
  return fill(
    section(
      "Pull request",
      reviewRows(view, subject, Math.max(0, width - 3), height - 2, theme),
      width,
      theme,
      false,
      -1,
      height,
    ),
    width,
    height,
  );
}
