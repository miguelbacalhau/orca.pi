import * as path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  fill,
  type ListFrame,
  listBox,
  padTo,
  plainText,
  textBox,
} from "../../core/layout/api.ts";
import { formatUsage, type LiveAgent } from "../../core/subagents/api.ts";
import { type ModeColor, paint, themeColor } from "../../core/theme/api.ts";
import { isScratchName } from "../../core/worktree/api.ts";
import { AGENTS_COLOR, elapsed } from "../../session/agents/api.ts";

/**
 * The agents mode's own accent, the color agents speak with in the chat:
 * pink, else pi's periwinkle, so the mode reads apart from every other mode
 * and from the warning color.
 */
export const ACCENT: ModeColor = AGENTS_COLOR;

/** The roster's width beside the panes, borders included. */
export const ROSTER_WIDTH = 26;
/** Below this many columns there is no roster beside the panes. */
export const ROSTER_MIN_COLUMNS = 80;
/** The narrowest pane worth tiling; narrower drops to one pane. */
export const PANE_MIN_WIDTH = 50;
/** The shortest pane worth tiling; shorter drops to one pane. Three are above each other on 24 rows. */
export const PANE_MIN_HEIGHT = 7;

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
 * A pane's title: status and name, then what `box` draws muted after it,
 * part by part: whether it is scrolled, first so that a narrow pane still
 * says it, label, model, elapsed time, and tokens, once the agent has
 * reported any: nothing reported is not zero.
 */
export function paneTitle(
  agent: LiveAgent,
  now: number,
  following: boolean,
): [name: string, parts: string[]] {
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
    ],
  ];
}

/** The ink of a pane's name: what the agent does says more than the focus. */
export function paneInk(agent: LiveAgent): "error" | "accent" | "text" {
  return agent.status === "failed"
    ? "error"
    : agent.status === "running"
      ? "accent"
      : "text";
}

/**
 * A bordered box exactly `width`×`height` for a transcript, which draws
 * itself: its title in the top rule, with `parts` muted after it, of which
 * those that do not fit go whole, from the end. `body` is drawn as is
 * inside: the caller renders it `width - 2` wide. Its border has the
 * mode's color while the keys work in it.
 */
export function box(
  title: string,
  body: readonly string[],
  width: number,
  height: number,
  theme: Theme,
  focused: boolean,
  parts: readonly string[] = [],
  ink: "error" | "accent" | "text" = "text",
): string[] {
  if (width < 2 || height < 2) return fill([], width, height);
  const inner = width - 2;
  const accent = themeColor(theme, ACCENT);
  const border = (text: string) =>
    paint(theme, focused ? accent : "borderMuted", text);
  const room = Math.max(0, inner - 1);
  const name = clip(` ${title}`, room);
  // A name that was cut has said so with its own `…`.
  const kept = name === ` ${title}` ? [...parts] : [];
  const said = () => kept.map((part) => ` · ${part}`).join("");
  while (kept.length && visibleWidth(name) + visibleWidth(said()) + 1 > room)
    kept.pop();
  const rest = visibleWidth(name) < room ? `${said()} ` : "";
  const rule = inner - visibleWidth(name) - visibleWidth(rest);
  const lines = [
    border("┌") +
      paint(theme, ink === "accent" ? accent : ink, theme.bold(name)) +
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
 * One roster row, `width` columns: mark and name, how long it runs or ran
 * at the right edge, and between them its label where both fit whole.
 */
export function rosterLine(
  row: RosterRow,
  width: number,
  theme: Theme,
  now: number,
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
  const hidden = mark === "hidden";
  const quiet = hidden ? "dim" : "muted";
  const whole = elapsed((agent.endedAt ?? now) - agent.startedAt);
  // The name comes first: a row too narrow for both says no time.
  const time = visibleWidth(whole) + 4 <= width ? whole : "";
  const room = Math.max(0, width - 2 - (time ? visibleWidth(time) + 1 : 0));
  const name = clip(agent.name, room);
  const label = agentLabel(agent) ?? "";
  const beside =
    label && visibleWidth(name) + 2 + visibleWidth(label) <= room
      ? `  ${label}`
      : "";
  const lead =
    agent.status === "failed"
      ? theme.fg("error", `${glyph} ${name}`)
      : hidden
        ? theme.fg("dim", `${glyph} ${name}`)
        : agent.status === "completed"
          ? `${theme.fg("success", glyph)} ${name}`
          : `${glyph} ${name}`;
  return `${lead}${theme.fg(quiet, beside)}${" ".repeat(
    Math.max(
      0,
      width -
        2 -
        visibleWidth(name) -
        visibleWidth(beside) -
        visibleWidth(time),
    ),
  )}${theme.fg(quiet, time)}`;
}

/** What the roster's title says after its name: how many run. */
export function rosterTitle(rows: readonly RosterRow[]): string {
  const running = rows.filter((row) => row.agent.status === "running").length;
  return `Agents · ${running === 0 ? "none" : running} running`;
}

/**
 * The roster in its box: every agent, the cursor's row marked, and on its
 * last rows what is true of all of them.
 */
export function renderRoster(
  rows: readonly RosterRow[],
  cursor: string | undefined,
  focused: boolean,
  width: number,
  height: number,
  theme: Theme,
  now: number,
): ListFrame {
  const overflow = rows.filter((row) => row.mark === "overflow").length;
  const none = rows.every((row) => row.mark === "hidden");
  const aside = none
    ? [
        theme.fg(
          "muted",
          rows.some((row) => row.agent.status === "running")
            ? "All that run are hidden · space shows one"
            : "None runs · enter opens one",
        ),
      ]
    : overflow > 0
      ? [
          theme.fg(
            "muted",
            `${overflow} more ${overflow === 1 ? "has" : "have"} no room`,
          ),
        ]
      : [];
  const box = listBox(
    rosterTitle(rows),
    rows.map((row) => rosterLine(row, Math.max(0, width - 6), theme, now)),
    theme,
    {
      width,
      height,
      accent: themeColor(theme, ACCENT),
      focused,
      cursor: rows.findIndex((row) => row.agent.id === cursor),
      aside,
    },
  );
  // A row with its mark alone says of no agent which one it is.
  return width - 8 >= 2 ? box : { ...box, shown: -1 };
}

/** The whole screen while there is no agent: said in a box, as everything is. */
export function renderNone(
  lines: readonly string[],
  width: number,
  height: number,
  theme: Theme,
): string[] {
  return textBox(
    "Agents",
    lines.map((line) => theme.fg("dim", line)),
    0,
    theme,
    // Nothing scrolls here, so no count of what is below.
    {
      width,
      height,
      accent: themeColor(theme, ACCENT),
      focused: true,
      counted: false,
    },
  ).lines;
}
