import * as path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { fill, padTo } from "../../core/layout/api.ts";
import { type ModeColor, themeColor } from "../../core/modal/api.ts";
import type { LiveAgent } from "../../core/subagents/api.ts";

/**
 * The agents mode's own accent: the `modeAgents` key its themes define, else
 * pi's type-highlight color, so the mode reads apart from insert's blue.
 */
export const ACCENT: ModeColor = { key: "modeAgents", fallback: "syntaxType" };

/** The roster's width, borders included. */
export const ROSTER_WIDTH = 24;
/** Below this many columns the roster starts hidden. */
export const ROSTER_MIN_COLUMNS = 100;
/** The narrowest pane worth tiling; narrower drops to one pane. */
export const PANE_MIN_WIDTH = 50;
/** The shortest pane worth tiling; shorter drops to one pane. */
export const PANE_MIN_HEIGHT = 8;

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** How the pane area is split this frame. */
export interface Tiling {
  /** One pane filling the area, or a grid. */
  kind: "single" | "tiles";
  cols: number;
  rows: number;
  /** The agents given a pane, in pane order. */
  tiled: string[];
  /** Shown agents with no pane this frame. */
  overflow: string[];
}

/**
 * Splits `width`×`height` among `shown`, in their order. A grid gives each
 * pane at least `PANE_MIN_WIDTH`×`PANE_MIN_HEIGHT`; when not even one such
 * pane fits, or `zoomed` asks for it, the focused agent (or the first) gets
 * the whole area. Agents a full grid has no room for overflow, except the
 * focused one, which takes the last tile.
 */
export function tile(
  shown: readonly string[],
  focus: string | undefined,
  zoomed: boolean,
  width: number,
  height: number,
): Tiling {
  if (shown.length === 0)
    return { kind: "tiles", cols: 0, rows: 0, tiled: [], overflow: [] };
  const colsMax = Math.floor(width / PANE_MIN_WIDTH);
  const rowsMax = Math.floor(height / PANE_MIN_HEIGHT);
  const target =
    focus !== undefined && shown.includes(focus) ? focus : shown[0];
  if (zoomed || colsMax < 1 || rowsMax < 1) {
    const only = target ?? "";
    return {
      kind: "single",
      cols: 1,
      rows: 1,
      tiled: [only],
      overflow: shown.filter((id) => id !== only),
    };
  }
  const count = Math.min(shown.length, colsMax * rowsMax);
  const cols = Math.min(colsMax, count);
  const rows = Math.ceil(count / cols);
  const tiled = shown.slice(0, count);
  if (focus !== undefined && shown.includes(focus) && !tiled.includes(focus))
    tiled[tiled.length - 1] = focus;
  return {
    kind: "tiles",
    cols,
    rows,
    tiled,
    overflow: shown.filter((id) => !tiled.includes(id)),
  };
}

/** Sizes of `total` split into `parts`, the remainder spread from the left. */
export function split(total: number, parts: number): number[] {
  if (parts <= 0) return [];
  const base = Math.floor(total / parts);
  const extra = total - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < extra ? 1 : 0));
}

/**
 * What a pane and a roster row call an agent beside its name: the work
 * item (`W3`) for an Orca stage agent in an item worktree, otherwise the
 * directory it runs in.
 */
export function agentLabel(agent: LiveAgent): string {
  const base = path.basename(agent.cwd);
  const item =
    agent.workflow === undefined ? null : /^orca-.+-(W\d+)$/.exec(base);
  return item?.[1] ?? base;
}

/** Spawn order, with each workflow run's agents gathered where its first one started. */
export function rosterOrder(agents: readonly LiveAgent[]): LiveAgent[] {
  const groups = new Map<string, LiveAgent[]>();
  for (const agent of agents) {
    const key = agent.workflow?.runId ?? `\0${agent.id}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [agent]);
    else group.push(agent);
  }
  return [...groups.values()].flat();
}

/** `4m12s`, `1h03m`, `9s`. */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** `950`, `38k`, `1.2M`. */
export function compact(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/** The status glyph: a spinner while running; a cancellation is never `✕`. */
export function statusGlyph(agent: LiveAgent, now: number): string {
  switch (agent.status) {
    case "running":
      return SPINNER[Math.floor(now / 100) % SPINNER.length] ?? "⠋";
    case "completed":
      return "✓";
    case "failed":
      return "✕";
    case "aborted":
      return "■";
  }
}

/** A pane's title: status, name, label, model, elapsed time, and tokens. */
export function paneTitle(
  agent: LiveAgent,
  now: number,
  following: boolean,
): string {
  const usage = agent.transcript.usage;
  const model = agent.model?.split("/").at(-1);
  return [
    `${statusGlyph(agent, now)} ${agent.name}`,
    agentLabel(agent),
    ...(model === undefined ? [] : [model]),
    elapsed((agent.endedAt ?? now) - agent.startedAt),
    compact(usage.input + usage.output),
    ...(following ? [] : ["scrolled"]),
  ].join(" · ");
}

/**
 * A bordered box exactly `width`×`height`, its title in the top rule and
 * `body` drawn as is inside: the caller renders it `width - 2` wide.
 */
export function box(
  title: string,
  body: readonly string[],
  width: number,
  height: number,
  theme: Theme,
  focused: boolean,
): string[] {
  if (width < 2 || height < 2) return fill([], width, height);
  const inner = width - 2;
  const accent = themeColor(theme, ACCENT);
  const border = (text: string) =>
    theme.fg(focused ? accent : "borderMuted", text);
  const label = truncateToWidth(` ${title} `, Math.max(0, inner - 1), "…");
  const lines = [
    border("┌") +
      (focused ? theme.fg(accent, label) : theme.fg("mdHeading", label)) +
      border(`${"─".repeat(Math.max(0, inner - visibleWidth(label)))}┐`),
  ];
  for (let row = 0; row < height - 2; row++) {
    lines.push(border("│") + padTo(body[row] ?? "", inner) + border("│"));
  }
  lines.push(border(`└${"─".repeat(inner)}┘`));
  return lines;
}

/** What a roster row marks an agent with. */
export type RosterMark = "shown" | "hidden" | "overflow";

export interface RosterRow {
  agent: LiveAgent;
  mark: RosterMark;
}

/** One roster row's text, `width` columns: mark, name, and label. */
export function rosterLine(row: RosterRow, width: number): string {
  const { agent, mark } = row;
  const glyph =
    agent.status === "failed"
      ? "✕"
      : agent.status === "aborted"
        ? "■"
        : agent.status === "completed"
          ? "✓"
          : mark === "hidden"
            ? "○"
            : mark === "overflow"
              ? "+"
              : "●";
  const label = agentLabel(agent);
  const room = Math.max(0, width - 2 - visibleWidth(label) - 1);
  return `${glyph} ${padTo(truncateToWidth(agent.name, room, "…"), room)} ${label}`;
}

/** The roster box: every listed agent, the cursor's row highlighted. */
export function renderRoster(
  rows: readonly RosterRow[],
  cursor: string | undefined,
  active: boolean,
  width: number,
  height: number,
  theme: Theme,
): string[] {
  const inner = Math.max(0, width - 2);
  const overflow = rows.filter((row) => row.mark === "overflow").length;
  const body = rows.map((row) => {
    const line = padTo(` ${rosterLine(row, inner - 1)}`, inner);
    const styled =
      row.agent.status === "failed"
        ? theme.fg("error", line)
        : row.mark === "hidden"
          ? theme.fg("dim", line)
          : line;
    return row.agent.id === cursor && active
      ? theme.bg("selectedBg", line)
      : styled;
  });
  if (overflow > 0)
    body.push(theme.fg("muted", padTo(` +${overflow} not tiled`, inner)));
  return box("agents", body, width, height, theme, active);
}

/** Lines centred in a `width`×`height` area, dimmed. */
export function centred(
  lines: readonly string[],
  width: number,
  height: number,
  theme: Theme,
): string[] {
  const top = Math.max(0, Math.floor((height - lines.length) / 2));
  const body = [
    ...Array.from({ length: top }, () => ""),
    ...lines.map((line) => {
      const pad = Math.max(0, Math.floor((width - visibleWidth(line)) / 2));
      return theme.fg("dim", `${" ".repeat(pad)}${line}`);
    }),
  ];
  return fill(body, width, height);
}

/** Blocks of equal height side by side, row by row. */
export function beside(blocks: readonly string[][], height: number): string[] {
  return Array.from({ length: height }, (_, row) =>
    blocks.map((block) => block[row] ?? "").join(""),
  );
}
