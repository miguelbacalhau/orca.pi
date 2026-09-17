import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { GitPanel } from "./mode.ts";

const STATUS_DEPTH = 12;
const CONFLICTS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export interface PanelSelection {
  focused: boolean;
  selectedPath?: string;
}

/** Keep ANSI sequences and graphemes intact, and pad by terminal columns. */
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

/** Worktrees on the left, with independent Status and Log boxes on the right. */
export function renderPanel(
  panel: GitPanel | undefined,
  selection: PanelSelection,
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
  const selected = selection.focused
    ? snapshot.entries.findIndex(
        (entry) => entry.path === selection.selectedPath,
      )
    : -1;
  const worktrees = snapshot.entries.map((entry, index) => {
    const activeMarker =
      entry.path === snapshot.active ? ` ${theme.fg("success", "*")}` : "";
    const defaultBadge =
      entry.path === snapshot.default ? `  ${theme.fg("dim", "default")}` : "";
    const branch =
      entry.branch === entry.name
        ? ""
        : `  ${theme.fg(entry.branch === undefined ? "dim" : "accent", entry.branch ?? "(detached)")}`;
    return `${index === selected ? "›" : " "} ${theme.fg("text", entry.name)}${activeMarker}${defaultBadge}${branch}`;
  });
  if (worktrees.length === 0) worktrees.push(theme.fg("dim", "(no worktrees)"));

  // Retain two columns even at narrow widths; each box clips its own content.
  const gap = width >= 5 ? 1 : 0;
  const leftWidth = Math.floor((width - gap) * 0.48);
  const rightWidth = width - gap - leftWidth;
  const right = [
    ...section("Status", status, rightWidth, theme),
    padTo("", rightWidth),
    ...section("Log", log, rightWidth, theme),
  ];
  const left = section(
    "Worktrees",
    worktrees,
    leftWidth,
    theme,
    selection.focused,
    selected,
    Math.max(worktrees.length + 2, right.length),
  );
  const lines = left.map(
    (line, index) =>
      line + " ".repeat(gap) + (right[index] ?? padTo("", rightWidth)),
  );
  return lines;
}
