import * as path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { fill, padTo, plainText, windowed } from "../../core/layout/api.ts";
import { formatUsage, type LiveAgent } from "../../core/subagents/api.ts";
import { type ModeColor, paint, themeColor } from "../../core/theme/api.ts";
import { isScratchName } from "../../core/worktree/api.ts";
import { AGENTS, elapsed } from "../../session/agents/api.ts";

/**
 * The agents mode's own accent, the color agents speak with in the chat:
 * pink, else pi's periwinkle, so the mode reads apart from every other mode
 * and from the warning color.
 */
export const ACCENT: ModeColor = AGENTS.color;

/** The roster's width, borders included. */
export const ROSTER_WIDTH = 24;
/** The fewest columns a roster row's label is cut to; with less room it goes. */
const LABEL_MIN_WIDTH = 10;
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
 * `text` cut to `width` columns. Without the resets a cut leaves around its
 * `…`, which would end the color and the background it is drawn in.
 */
const clip = (text: string, width: number): string =>
  plainText(truncateToWidth(text, width, "…"));

/**
 * What a pane and a roster row call an agent beside its name: the work
 * item (`W3`) for an Orca stage agent in an item worktree, otherwise the
 * directory it runs in. A temporary checkout's generated name says nothing,
 * so an agent in one has no label.
 */
export function agentLabel(agent: LiveAgent): string | undefined {
  const base = path.basename(agent.cwd);
  if (isScratchName(base)) return undefined;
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

/**
 * A pane's title: status and name, then what `box` draws muted after it:
 * whether it is scrolled, first so that a narrow pane still says it, label,
 * model, elapsed time, and tokens, once the agent has reported any: nothing
 * reported is not zero.
 */
export function paneTitle(
  agent: LiveAgent,
  now: number,
  following: boolean,
): [name: string, detail: string] {
  const label = agentLabel(agent);
  const model = agent.model?.split("/").at(-1);
  return [
    `${statusGlyph(agent, now)} ${agent.name}`,
    [
      ...(following ? [] : ["scrolled"]),
      ...(label === undefined ? [] : [label]),
      ...(model === undefined ? [] : [model]),
      elapsed((agent.endedAt ?? now) - agent.startedAt),
      ...(agent.transcript.usageReported
        ? [formatUsage(agent.transcript.usage)]
        : []),
    ].join(" · "),
  ];
}

/**
 * A bordered box exactly `width`×`height`, its title in the top rule, with
 * `detail` muted after it, and `body` drawn as is inside: the caller renders
 * it `width - 2` wide.
 */
export function box(
  title: string,
  body: readonly string[],
  width: number,
  height: number,
  theme: Theme,
  focused: boolean,
  detail = "",
): string[] {
  if (width < 2 || height < 2) return fill([], width, height);
  const inner = width - 2;
  const accent = themeColor(theme, ACCENT);
  const border = (text: string) =>
    paint(theme, focused ? accent : "borderMuted", text);
  const room = Math.max(0, inner - 1);
  const name = clip(` ${title}`, room);
  // A name that was cut has said so with its own `…`.
  const rest =
    name === ` ${title}`
      ? clip(detail ? ` · ${detail} ` : " ", room - visibleWidth(name))
      : "";
  const rule = inner - visibleWidth(name) - visibleWidth(rest);
  const lines = [
    border("┌") +
      paint(theme, focused ? accent : "text", theme.bold(name)) +
      theme.fg("muted", rest) +
      border(`${"─".repeat(Math.max(0, rule))}┐`),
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

/**
 * One roster row, `width` columns: mark, name, and in what the name leaves,
 * its label.
 */
export function rosterLine(
  row: RosterRow,
  width: number,
  theme: Theme,
): string {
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
  const room = Math.max(0, width - 2);
  const name = clip(agent.name, room);
  const left = Math.max(0, room - visibleWidth(name) - 1);
  const whole = agentLabel(agent) ?? "";
  const label =
    visibleWidth(whole) <= left || left >= LABEL_MIN_WIDTH
      ? clip(whole, left)
      : "";
  const lead = `${glyph} ${padTo(name, room - visibleWidth(label))}`;
  const hidden = mark === "hidden";
  return (
    (agent.status === "failed"
      ? theme.fg("error", lead)
      : hidden
        ? theme.fg("dim", lead)
        : lead) + theme.fg(hidden ? "dim" : "muted", label)
  );
}

/**
 * The roster box: the listed agents windowed around the cursor, its row
 * highlighted.
 */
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
    const line = padTo(` ${rosterLine(row, inner - 1, theme)}`, inner);
    return row.agent.id === cursor && active
      ? theme.bg("selectedBg", line)
      : line;
  });
  const shown = windowed(
    body,
    rows.findIndex((row) => row.agent.id === cursor),
    height - 2 - (overflow > 0 ? 1 : 0),
    (count) => theme.fg("dim", padTo(` … ${count} more`, inner)),
  ).rows;
  if (overflow > 0)
    shown.push(theme.fg("muted", padTo(` +${overflow} not tiled`, inner)));
  return box("agents", shown, width, height, theme, active);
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
