import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  COLUMN_GAP,
  columnWidths,
  fill,
  fitColumns,
  grid,
  hints,
  plainText,
  section,
  shape,
  windowed,
} from "../../core/layout/api.ts";
import { SCROLL_HINT } from "../../core/modal/api.ts";
import {
  addUsage,
  emptyUsage,
  formatUsage,
  type LiveAgent,
  liveActivity,
  type RecordingSummary,
  type TokenUsage,
  validUsage,
} from "../../core/subagents/api.ts";
import {
  GIT_COLOR,
  type Ink,
  type ModeColor,
  paint,
  themeColor,
} from "../../core/theme/api.ts";
import { elapsed } from "../../session/agents/api.ts";
import {
  OBJECTIVE,
  type ObjectiveRow,
  type ObjectiveState,
  overlapLines,
  type PhaseRow,
  phaseName,
  recordingRuns,
  replyExcerpt,
  type Standing,
  standingOf,
  standingText,
} from "../../workflows/orca/api.ts";
import type { ObjectivePanel, OrcaPanel } from "./mode.ts";

/**
 * The objective chip's color, shared with every objective line in the chat,
 * so the mode reads apart from insert's blue and as the voice of objectives.
 */
export const ACCENT: ModeColor = OBJECTIVE.color;

/** What `ACCENT` draws with under `theme`. */
function accent(theme: Theme): Ink {
  return themeColor(theme, ACCENT);
}

/** The phases, the agents, or the list of objectives. */
export type Focus = "items" | "agents" | "objectives";

/** What the mode, rather than the world, decides about the drawing. */
export interface PanelView {
  focus?: Focus;
  selectedItem?: string;
  selectedAgent?: string;
  selectedObjective?: string;
  /** The selected agent's recording replayed, already drawn to fit. */
  transcript?: { agent: string; lines: string[] };
  /** The selected agent's live transcript, already drawn to fit. */
  live?: { agent: string; lines: string[] };
  /** Whether that transcript is scrolled up. */
  scrolled?: boolean;
  /** The clock elapsed times are measured against. */
  now: number;
  /** Live usage of running agents the subagents registry still holds, by id. */
  liveUsage?: Readonly<Record<string, TokenUsage>>;
  /** What was read of the selected objective; none before that. */
  status?: SelectedStatus;
}

/** The objective under the cursor of the list, as it was last read. */
export interface SelectedStatus {
  read?: ObjectivePanel;
  /** Its row was read since, and says that it does something else by now. */
  behind?: boolean;
  /** Why it did not read. */
  failed?: string;
  running?: ReturnType<typeof runningAgents>;
}

export type Liveness = "running" | "stale" | "completed" | "failed" | "aborted";

/** A recording without its `session.end` is not trusted on its own: see `recordingRuns`. */
export function liveness(
  agent: RecordingSummary,
  { view }: ObjectivePanel,
): Liveness {
  if (agent.status !== "running") return agent.status;
  return recordingRuns(agent, view) ? "running" : "stale";
}

/** Running agents first, then the rest newest first, as recordings are ordered. */
export function orderedAgents(objective: ObjectivePanel): RecordingSummary[] {
  const runs = (agent: RecordingSummary) =>
    liveness(agent, objective) === "running";
  return [
    ...objective.agents.filter(runs),
    ...objective.agents.filter((agent) => !runs(agent)),
  ];
}

/**
 * The agents that run now, newest first, each with what it does: by its live
 * transcript where this process holds one, and else what it last recorded.
 */
export function runningAgents(
  objective: ObjectivePanel,
  live: (id: string) => LiveAgent | undefined,
): { agent: RecordingSummary; step?: string }[] {
  return objective.agents
    .filter((agent) => liveness(agent, objective) === "running")
    .map((agent) => {
      const held = live(agent.id);
      const step = (held && liveActivity(held)) ?? agent.activity?.text;
      return { agent, ...(step === undefined ? {} : { step }) };
    });
}

/** One agent's tokens: live while it streams, else its recording's; absent when unreported. */
function agentUsage(
  agent: RecordingSummary,
  view: PanelView,
): TokenUsage | undefined {
  return view.liveUsage?.[agent.id] ?? validUsage(agent.usage);
}
/**
 * The run's tokens over its agents, each counted once by id: a live agent's
 * streaming usage stands in for its recording's, never beside it.
 */
export function runTotal(
  agents: readonly RecordingSummary[],
  view: PanelView,
): { total: TokenUsage; unreported: number } {
  let total = emptyUsage();
  let unreported = 0;
  for (const agent of new Map(agents.map((a) => [a.id, a])).values()) {
    const usage = agentUsage(agent, view);
    if (usage === undefined) unreported++;
    else total = addUsage(total, usage);
  }
  return { total, unreported };
}
function usageCell(usage: TokenUsage | undefined): string {
  return usage === undefined ? "" : formatUsage(usage);
}

/**
 * One row per agent, running first, with how long each has been at it. The
 * list is windowed to `depth` rows around the cursor, and what is elided on
 * either side is counted on a row of its own inside that depth.
 */
function agentRows(
  objective: ObjectivePanel,
  view: PanelView,
  depth: number,
  theme: Theme,
): { rows: string[]; selected: number } {
  const agents = orderedAgents(objective);
  if (agents.length === 0) {
    return { rows: [theme.fg("dim", "(no agents yet)")], selected: -1 };
  }
  const focused = view.focus === "agents";
  const colors: Record<Liveness, ThemeColor> = {
    running: "accent",
    stale: "warning",
    completed: "dim",
    failed: "error",
    aborted: "error",
  };
  const all = grid(
    agents.map((agent) => {
      const live = liveness(agent, objective);
      const started = Date.parse(agent.startedAt);
      const ended =
        agent.endedAt === undefined ? view.now : Date.parse(agent.endedAt);
      const cursor =
        focused && agent.id === view.selectedAgent
          ? paint(theme, accent(theme), "›")
          : " ";
      return [
        `${cursor} ${theme.fg("text", agent.name)}`,
        theme.fg(colors[live], live),
        Number.isNaN(started)
          ? ""
          : theme.fg(colors[live], elapsed(ended - started)),
        theme.fg("muted", agent.model ?? ""),
        theme.fg(
          "muted",
          agent.workflow === undefined ? "" : phaseName(agent.workflow.phase),
        ),
        theme.fg("muted", usageCell(agentUsage(agent, view))),
        // A session of several turns is one agent, however many it took.
        theme.fg(
          "muted",
          agent.turns === undefined
            ? ""
            : `${agent.turns} turn${agent.turns === 1 ? "" : "s"}`,
        ),
      ];
    }),
  );
  const cursor = focused
    ? agents.findIndex((agent) => agent.id === view.selectedAgent)
    : -1;
  // Window the list around the cursor, saying what is elided either side.
  return windowed(all, cursor, depth, (count) =>
    theme.fg("dim", `… ${count} more`),
  );
}

/** The selected agent's replayed transcript, cut to the screen's last `depth` rows. */
function transcriptRows(
  view: PanelView,
  agent: RecordingSummary | undefined,
  depth: number,
  theme: Theme,
): string[] {
  if (agent === undefined) {
    return [theme.fg("dim", "(no agent selected)")];
  }
  if (view.transcript === undefined || view.transcript.agent !== agent.id) {
    return [theme.fg("dim", "loading…")];
  }
  if (view.transcript.lines.length === 0) {
    return [theme.fg("dim", "(empty)")];
  }
  return view.transcript.lines.slice(-Math.max(0, depth));
}

/** The color an objective's derived state is said in. */
export function stateColor(state: ObjectiveState, theme: Theme): Ink {
  switch (state) {
    case "active":
      return accent(theme);
    case "blocked":
      return "error";
    case "planning":
    case "discussing":
    case "verify":
      return "warning";
    case "idle":
    case "landed":
      return "success";
    case "archived":
    case "abandoned":
      return "dim";
    default:
      return "text";
  }
}

/** Text from outside, on one line. */
const line = (text: string) => plainText(text).replace(/\s+/g, " ");

/** At least this much of the title, and of what its session does, stays. */
const TITLE_FLOOR = 16;
const STANDING_FLOOR = 24;

/**
 * One line per objective: its title, what its session does, its state and how
 * many phases are done. What does not fit in `width` is cut from the longest.
 * `ends` is the column each says its standing up to.
 */
function objectiveRows(
  listed: readonly ObjectiveRow[],
  view: PanelView,
  width: number,
  theme: Theme,
): { rows: string[]; ends: number[] } {
  const texts = listed.map(({ title, current, standing, state, progress }) => [
    line(`${current ? "◆ " : ""}${title}`),
    line(`${standing.symbol} ${standingText(standing)}`),
    state,
    progress ?? "",
  ]);
  const full = columnWidths(texts);
  const caps = full.map((of, column) =>
    column > 1 ? of : Math.min(of, column ? STANDING_FLOOR : TITLE_FLOOR),
  );
  // The cursor's column, and two between the others.
  const widths = fitColumns(full, caps, width - 8) ?? caps;
  const cells = listed.map(({ key, standing, state }, index) => {
    const [title, does, , progress] = (texts[index] ?? []).map((text, i) =>
      visibleWidth(text) > (widths[i] ?? 0)
        ? // Without the reset it ends with, which would end the row's colors.
          plainText(truncateToWidth(text, widths[i] ?? 0, "…"))
        : text,
    );
    const cursor =
      key === view.selectedObjective ? paint(theme, accent(theme), "›") : " ";
    return [
      `${cursor} ${theme.fg("text", title ?? "")}`,
      theme.fg(standing.color, does ?? ""),
      paint(theme, stateColor(state, theme), state),
      theme.fg("muted", progress ?? ""),
    ];
  });
  const [title = 0] = columnWidths(cells);
  return {
    rows: grid(cells),
    ends: cells.map(
      ([, does = ""]) => title + COLUMN_GAP.length + visibleWidth(does),
    ),
  };
}

/** What the list says below the objectives: those it does not show. */
function unlisted(panel: OrcaPanel, theme: Theme): string[] {
  const {
    objectives = [],
    archived = 0,
    unreadable = 0,
  } = panel.objectives ?? {};
  return [
    ...(objectives.length
      ? []
      : ["(no objectives · /obj new <idea> starts one)"]),
    ...(unreadable ? [`${unreadable} with records that do not read`] : []),
    ...(archived
      ? [`${archived} archived · /obj archive --undo restores one`]
      : []),
  ].map((text) => theme.fg("dim", text));
}

/** The rows the list has for objectives, in a box `height` rows high. */
const listDepth = (panel: OrcaPanel, height: number) =>
  Math.max(1, height - 2 - unlistedCount(panel));
const unlistedCount = ({ objectives: listed }: OrcaPanel): number =>
  [
    !listed?.objectives.length,
    (listed?.unreadable ?? 0) > 0,
    (listed?.archived ?? 0) > 0,
  ].filter(Boolean).length;

/** As wide as this, the screen has the status beside the list, not below. */
const BESIDE = 120;
/** The list's width beside it: its columns at their floors, and what is around them. */
const LIST_WIDTH = 66;
/** The least rows either box is of use in, with its borders. */
const STATUS_FLOOR = 9;
const LIST_FLOOR = 7;

interface Box {
  width: number;
  height: number;
}
/**
 * Where the list and the status of its selected row go, over the row of keys.
 * The list comes first: where both do not fit, it is alone. What is read or
 * selected changes nothing here, so that nothing jumps as the cursor moves.
 */
function boxes(
  panel: OrcaPanel,
  width: number,
  height: number,
): { list: Box; status?: Box } {
  height = Math.max(0, height - 1);
  const alone = { list: { width, height } };
  const count = panel.objectives?.objectives.length ?? 0;
  if (count === 0 || height < STATUS_FLOOR) return alone;
  if (width >= BESIDE) {
    const list = Math.max(LIST_WIDTH, Math.floor(width / 2));
    return {
      list: { width: list, height },
      status: { width: width - list, height },
    };
  }
  const wanted = count + unlistedCount(panel) + 2;
  const room = height - Math.max(STATUS_FLOOR, Math.floor(height * 0.4));
  if (room < Math.min(wanted, LIST_FLOOR)) return alone;
  const rows = Math.min(wanted, room);
  return {
    list: { width, height: rows },
    status: { width, height: height - rows },
  };
}

const selectedRow = (panel: OrcaPanel, view: PanelView) =>
  panel.objectives?.objectives.find(
    ({ key }) => key === view.selectedObjective,
  );

/**
 * The objective's identity, state, what its session does, branch, spend, deliverable and executor.
 * `ends` is the column up to which a row says its standing, by those that do.
 */
function objectiveHeader(
  objective: ObjectivePanel,
  view: PanelView,
  theme: Theme,
): { rows: string[]; ends: Map<number, number> } {
  const shown = objective.view;
  const { word, detail, color } = shown.standing;
  const dot = dotted(theme);
  const rows = [
    [
      theme.fg("text", line(shown.title)),
      paint(theme, stateColor(shown.state, theme), shown.state),
      theme.fg(color, word),
    ].join(dot),
    branchRow(objective, theme),
    `${theme.fg("muted", "worktree")} ${shown.worktree}`,
  ];
  const ends = new Map([[0, visibleWidth(rows[0] ?? "")]]);
  if (detail !== undefined) {
    ends.set(rows.length, visibleWidth(`session ${line(word)}`));
    rows.push(
      `${theme.fg("muted", "session")} ${theme.fg(color, line(`${word}: ${detail}`))}`,
    );
  }
  rows.push(...endedRows(objective, theme));
  rows.push(tokensRow(objective, view, theme));
  if (shown.planned) rows.push(deliverableRow(objective, theme));
  if (shown.spikes.length)
    rows.push(`${theme.fg("muted", "spikes")} ${shown.spikes.join(", ")}`);
  for (const overlap of overlapLines(shown.overlaps))
    rows.push(`${theme.fg("muted", "plans the same files as")} ${overlap}`);
  if (shown.executor !== undefined)
    rows.push(executorRow(shown.executor, theme));
  return { rows, ends };
}

/** The columns a section `width` wide has for its rows. */
const rowWidth = (width: number) => width - 3;

const dotted = (theme: Theme) => theme.fg("dim", "  ·  ");
const branchCell = ({ view }: ObjectivePanel, theme: Theme): string =>
  `${theme.fg("muted", "branch")} ${paint(theme, themeColor(theme, GIT_COLOR), view.branch)}`;
/** The branch, how far it is behind and its base: over two rows where `width` is short. */
function branchRows(
  objective: ObjectivePanel,
  width: number,
  theme: Theme,
): string[] {
  const { base, behind } = objective.view;
  const dot = dotted(theme);
  const branch = branchCell(objective, theme);
  const from = [
    ...(behind ? [theme.fg("warning", `${behind} behind`)] : []),
    `${theme.fg("muted", "base")} ${base}`,
  ].join(dot);
  const row = `${branch}${dot}${from}`;
  return visibleWidth(row) > width ? [branch, from] : [row];
}
const branchRow = (objective: ObjectivePanel, theme: Theme): string => {
  const { view } = objective;
  return [
    branchCell(objective, theme),
    `${theme.fg("muted", "base")} ${view.base}${view.behind ? theme.fg("warning", ` · ${view.behind} behind`) : ""}`,
  ].join(dotted(theme));
};
function tokensRow(
  { spent }: ObjectivePanel,
  view: PanelView,
  theme: Theme,
): string {
  const { total, unreported } = runTotal(spent, view);
  return `${theme.fg("muted", "tokens")} ${formatUsage(total)}${unreported ? theme.fg("muted", ` · ${unreported} unreported`) : ""}`;
}
const deliverableRow = ({ view }: ObjectivePanel, theme: Theme): string =>
  `${theme.fg("muted", "deliverable")} ${theme.fg(view.deliverable.startsWith("verified") ? "success" : "warning", line(view.deliverable))}`;
const executorRow = (
  { label, running }: NonNullable<ObjectivePanel["view"]["executor"]>,
  theme: Theme,
): string =>
  `${theme.fg("muted", "executor")} ${paint(theme, running ? accent(theme) : "warning", `${label} ${running ? "running" : "interrupted"}`)}`;
/** How the last build ended; the view has nothing of it while one runs. */
const endedRows = (
  { view: { ended } }: ObjectivePanel,
  theme: Theme,
): string[] =>
  ended
    ? [
        `${theme.fg("muted", "last build")} ${theme.fg(ended.level, line(ended.says))}`,
      ]
    : [];
/** What was decided for the user, a row each; the heading counts all. */
const decidedRows = ({ view }: ObjectivePanel, theme: Theme): string[] =>
  (view.decided?.lines ?? []).map((text) => theme.fg("text", line(text)));
const decidedHeading = ({ view }: ObjectivePanel): string =>
  `Decided for you · ${view.decided?.count}`;
const decisionRows = ({ view }: ObjectivePanel, theme: Theme): string[] =>
  view.open.map((d) => `${theme.fg("warning", d.id)}  ${line(d.question)}`);

function phaseColor(row: PhaseRow, theme: Theme): Ink {
  switch (row.state) {
    case "done":
      return "success";
    case "active":
      return accent(theme);
    case "blocked":
      return "error";
    default:
      return "dim";
  }
}

/** One row per phase: id, mark, title, dependencies. */
function phaseRows(
  objective: ObjectivePanel,
  view: PanelView,
  theme: Theme,
): string[] {
  const phases = objective.view.phases;
  if (phases.length === 0)
    return [
      theme.fg(
        "dim",
        objective.view.planned
          ? "(no phases)"
          : "(no plan yet · /obj start plans it)",
      ),
    ];
  const focused = view.focus === "items";
  return grid(
    phases.map((phase) => [
      `${focused && phase.id === view.selectedItem ? paint(theme, accent(theme), "›") : " "} ${theme.fg("text", phase.id)}`,
      paint(theme, phaseColor(phase, theme), phase.mark),
      theme.fg("text", line(phase.title)),
      phase.dependencies.length > 0
        ? theme.fg("muted", `← ${phase.dependencies.join(",")}`)
        : "",
    ]),
  );
}

/**
 * One objective: its header, what was decided for the user and the open
 * decisions when there are any, the phases, and its agents taking the rows
 * that are left.
 * Exactly `height` rows of `width` columns, and whether its standing is in them.
 */
function renderObjective(
  objective: ObjectivePanel,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): { lines: string[]; told: boolean } {
  const more = (count: number) => theme.fg("dim", `… ${count} more`);
  const { rows: header, ends } = objectiveHeader(objective, view, theme);
  const phases = phaseRows(objective, view, theme);
  const asides = [
    {
      title: decidedHeading(objective),
      rows: decidedRows(objective, theme),
      shown: objective.view.decided !== undefined,
    },
    {
      title: "Open decisions",
      rows: decisionRows(objective, theme),
      shown: objective.view.open.length > 0,
    },
  ].filter(({ shown }) => shown);
  // Heights are settled before anything is drawn: the agents keep one row
  // and the phases one, then the header takes what it needs of the rest,
  // the decisions what they need of what is left (at most six rows a list),
  // and the phases the remainder.
  const floor = 3;
  const phasesFloor = Math.min(phases.length + 2, floor);
  let headerHeight = Math.min(
    height < 20 ? floor : header.length + 2,
    Math.max(0, height - phasesFloor - floor - asides.length * floor),
  );
  if (headerHeight < floor) headerHeight = 0;
  let decisionsHeight = 0;
  const decisions = asides.flatMap(({ title, rows }) => {
    const left = height - headerHeight - decisionsHeight - phasesFloor - floor;
    const given = Math.min(rows.length + 2, 8, left);
    // With no rows of its own the heading says all there is.
    if (given < Math.min(rows.length + 2, floor)) return [];
    decisionsHeight += given;
    const shown = windowed(rows, -1, given - 2, more).rows;
    return section(title, shown, width, theme, { height: given });
  });
  const phasesHeight = Math.min(
    phases.length + 2,
    Math.max(phasesFloor, height - headerHeight - decisionsHeight - floor),
  );
  const activePhase = objective.view.phases.findIndex(
    (p) => p.state === "active",
  );
  const selectedPhase =
    view.focus === "items"
      ? objective.view.phases.findIndex((p) => p.id === view.selectedItem)
      : activePhase >= 0
        ? activePhase
        : objective.view.phases.findIndex((p) => p.state === "blocked");
  const shownPhases = windowed(phases, selectedPhase, phasesHeight - 2, more);
  const agentsHeight = Math.max(
    floor,
    height - headerHeight - decisionsHeight - phasesHeight,
  );
  const executor = objective.view.executor;
  const { rows, selected } = agentRows(
    objective,
    view,
    agentsHeight - 2,
    theme,
  );
  const told = [...ends].some(
    ([row, end]) => row < headerHeight - 2 && end <= rowWidth(width),
  );
  const lines = fill(
    [
      ...(headerHeight === 0
        ? []
        : section("Objective", header, width, theme, { height: headerHeight })),
      ...decisions,
      ...section("Phases", shownPhases.rows, width, theme, {
        accent: accent(theme),
        focused: view.focus === "items",
        selected: shownPhases.selected,
        height: phasesHeight,
      }),
      ...section(
        executor === undefined ? "Agents" : `Agents · ${executor.label}`,
        rows,
        width,
        theme,
        {
          accent: accent(theme),
          focused: view.focus === "agents",
          selected,
          height: agentsHeight,
        },
      ),
    ],
    width,
    height,
  );
  return { lines, told };
}

/** One part of the status. */
interface Part {
  heading?: string;
  rows: string[];
  /** How many rows it is to have before any part has more. */
  least: number;
  /** What it shows in `depth` rows, fewer than it has. */
  cut(depth: number): string[];
}

/** The rows around `at`; what is left out needs no word, as the heading counts all. */
const around = (rows: string[], at: number) => (depth: number) => {
  const start = Math.min(at - Math.floor(depth / 2), rows.length - depth);
  return rows.slice(Math.max(0, start)).slice(0, depth);
};
/** The start of a text, or its end, without its blank rows, and how much is left out. */
const excerpt =
  (rows: string[], from: "start" | "end", theme: Theme) =>
  (depth: number): string[] => {
    const packed = rows.filter((row) => row.trim() !== "");
    const more = (count: number) => theme.fg("dim", `  … ${count} more`);
    const at = from === "start" ? -1 : packed.length - 1;
    return windowed(packed, at, depth, more).rows;
  };

/**
 * `parts` in `depth` rows: each its least, the first ones first, and then
 * what is left in the same order. What does not fit goes from the end. A blank
 * row parts them where none has to go for it. `bodies` has what each shows.
 */
function placed(
  parts: Part[],
  depth: number,
  theme: Theme,
): { rows: string[]; bodies: string[][] } {
  const least = ({ rows, least }: Part) => Math.min(rows.length, least);
  const over = ({ heading }: Part) => (heading === undefined ? 0 : 1);
  const needed = parts.reduce((sum, part) => sum + over(part) + least(part), 0);
  const gap = needed + parts.length - 1 <= depth ? 1 : 0;
  let room = depth;
  const given: { part: Part; rows: number }[] = [];
  for (const part of parts) {
    const extra = over(part) + (given.length ? gap : 0);
    if (room <= extra) break;
    const rows = Math.min(least(part), room - extra);
    given.push({ part, rows });
    room -= extra + rows;
  }
  const bodies = given.map(({ part, rows }) => {
    const fits = part.rows.length <= rows + room;
    const body = fits ? part.rows : part.cut(rows + room);
    room -= body.length - rows;
    return body;
  });
  const rows = given.flatMap(({ part: { heading } }, index) => [
    ...(index && gap ? [""] : []),
    ...(heading === undefined ? [] : [theme.bold(theme.fg("text", heading))]),
    ...(bodies[index] ?? []),
  ]);
  return { rows, bodies };
}

/** `text` over rows of `width`, set in under what they belong to. */
const wrapped = (text: string, width: number): string[] =>
  wrapTextWithAnsi(
    plainText(text)
      .replace(/\t/g, "  ")
      .replace(/\n\s*\n/g, "\n\n")
      .trim(),
    Math.max(1, width - 2),
  ).map((row) => `  ${row}`);

/** How long ago `at` was, roughly: unlike what runs, it is no clock. */
function ago(at: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(at)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** `says` as a session's reply has it: the line of it that the row shows too. */
const repliedWith = (reply: string, says: string): boolean =>
  replyExcerpt({
    stopReason: "stop",
    content: [{ type: "text", text: reply }],
  }) === says;
/** Whether `rows` have all of `text`, wherever it is wrapped and whatever Markdown marks its words there. */
const holds = (rows: readonly string[], text: string): boolean => {
  const flat = (from: string) => from.replace(/[\s*_`~]/g, "");
  // A long excerpt ends with an ellipsis, which the reply has not.
  return flat(rows.join("")).includes(flat(text.replace(/…$/, "")));
};

/** What the objective of `row` does now, and `says` in full. */
function nowRows(
  row: ObjectiveRow,
  says: string | undefined,
  view: PanelView,
  width: number,
  theme: Theme,
): string[] {
  const { read, behind, running = [] } = view.status ?? {};
  // Of what it does no more, nothing is said.
  const shown = behind ? undefined : read?.view;
  const work = shown?.work;
  const since =
    work?.since === undefined
      ? ""
      : `${dotted(theme)}${theme.fg("accent", elapsed(view.now - Date.parse(work.since)))}`;
  const does = ({ symbol, word, color }: Standing) =>
    theme.fg(color, `${symbol} ${line(word)}`);
  /** With the time only where that does not cut off what it does. */
  const timed = (standing: Standing) => {
    const text = `${does(standing)}${since}`;
    return visibleWidth(text) <= width ? text : does(standing);
  };
  const standing = shown?.standing ?? row.standing;
  const working = work && standingOf({ build: work.build, planning: true });
  // A question comes before the build it is asked beside.
  const apart = working && working.word !== standing.word;
  const phase = shown?.phases.find(({ id }) => id === work?.build?.phase);
  return [
    apart ? does(standing) : timed(standing),
    ...(says === undefined ? [] : wrapped(says, width)),
    ...(apart ? [timed(working)] : []),
    ...(phase ? [`  ${line(phase.title)}`] : []),
    ...(shown
      ? grid(
          running.map(({ agent, step }) => [
            `  ${theme.fg("muted", line(agent.name))}`,
            theme.fg("accent", elapsed(view.now - Date.parse(agent.startedAt))),
            theme.fg("muted", line(step ?? "")),
          ]),
        )
      : []),
    ...(shown?.beside ?? []).map(
      (text) => `${theme.fg("accent", "●")} ${line(text)}`,
    ),
    ...(shown?.executor && !shown.executor.running
      ? [executorRow(shown.executor, theme)]
      : []),
  ];
}

/**
 * The status of the objective under the cursor, under its title: what it does
 * now, and then where it stands. Its row says the first at once, whatever is
 * still read. Exactly the rows and columns of its box, and whether its
 * standing is in them.
 */
function renderStatus(
  row: ObjectiveRow | undefined,
  view: PanelView,
  { width, height }: Box,
  theme: Theme,
): { lines: string[]; told: boolean } {
  if (!row)
    return {
      lines: section(
        "Status",
        [theme.fg("dim", "(no objective selected)")],
        width,
        theme,
        { height },
      ),
      told: false,
    };
  const inner = Math.max(1, width - 4);
  const { read, behind, failed } = view.status ?? {};
  const says = read && !behind ? read.view.says : row.standing.detail;
  const now = (text: string | undefined): Part => {
    const rows = nowRows(row, text, view, inner, theme);
    if (read && !behind) rows.push(...endedRows(read, theme));
    if (failed !== undefined) rows.push(theme.fg("error", line(failed)));
    else if (!read) rows.push(theme.fg("dim", "loading…"));
    return { rows, least: rows.length, cut: excerpt(rows, "start", theme) };
  };
  const parts = [now(says)];
  if (read) {
    const { phases, open, planned, lastReply } = read.view;
    const active = ["active", "blocked", "pending"]
      .map((state) => phases.findIndex((phase) => phase.state === state))
      .find((index) => index >= 0);
    if (read.view.decided) {
      const rows = decidedRows(read, theme).map((text) => `  ${text}`);
      parts.push({
        heading: decidedHeading(read),
        rows,
        least: 2,
        cut: excerpt(rows, "start", theme),
      });
    }
    if (phases.length) {
      const rows = phaseRows(read, view, theme);
      parts.push({
        heading: `Phases · ${phases.filter(({ state }) => state === "done").length}/${phases.length}`,
        rows,
        least: 3,
        cut: around(rows, active ?? rows.length - 1),
      });
    }
    if (open.length) {
      const rows = decisionRows(read, theme).map((text) => `  ${text}`);
      parts.push({
        heading: `Open decisions · ${open.length}`,
        rows,
        least: 2,
        cut: around(rows, 0),
      });
    }
    if (lastReply) {
      const rows = wrapped(lastReply.text, inner);
      parts.push({
        heading: `Last reply · ${ago(lastReply.at, view.now)}`,
        rows,
        least: 3,
        // Its end is where it asks.
        cut: excerpt(rows, "end", theme),
      });
    }
    const rows = [
      ...branchRows(read, inner, theme),
      tokensRow(read, view, theme),
      ...(planned ? [deliverableRow(read, theme)] : []),
    ];
    parts.push({ rows, least: rows.length, cut: around(rows, 0) });
    // It is not said twice, where the reply has the room to say all of it.
    if (lastReply && says !== undefined && repliedWith(lastReply.text, says)) {
      parts[0] = now(undefined);
      const { bodies } = placed(parts, height - 2, theme);
      if (!holds(bodies[parts.length - 2] ?? [], says)) parts[0] = now(says);
    }
  }
  const { symbol, word } = read && !behind ? read.view.standing : row.standing;
  const lines = section(
    line(row.title),
    placed(parts, height - 2, theme).rows.map((text) =>
      truncateToWidth(text, inner, "…"),
    ),
    width,
    theme,
    { height },
  );
  return { lines, told: visibleWidth(`${symbol} ${line(word)}`) <= inner };
}

/** A frame of the overview, and what the user knows by it. */
export interface Overview {
  lines: string[];
  /** The objectives, by key, whose standing is in it, not clipped away. */
  standing: string[];
  /** The one, by key, whose status is in it with the list. */
  status?: string;
}

export function renderOverview(
  panel: OrcaPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): Overview {
  [width, height] = shape(width, height);
  if (panel === undefined)
    return { lines: fill(["loading…"], width, height), standing: [] };
  if (panel.objective !== undefined) {
    const { lines, told } = renderObjective(
      panel.objective,
      view,
      width,
      Math.max(0, height - 1),
      theme,
    );
    const all = fill(
      [
        ...lines,
        hints(
          "enter go in · i phases · j/k agents · x close session · a archive · esc list",
          width,
          theme,
        ),
      ],
      width,
      height,
    );
    return { lines: all, standing: told ? [panel.objective.view.key] : [] };
  }
  const listed = panel.objectives?.objectives ?? [];
  const needing = listed.filter(({ standing }) => standing.rank === 0).length;
  const { list, status } = boxes(panel, width, height);
  const { rows, ends } = objectiveRows(listed, view, list.width - 4, theme);
  const at = listed.findIndex(({ key }) => key === view.selectedObjective);
  const depth = listDepth(panel, list.height);
  const shown = windowed(rows, at, depth, (count) =>
    theme.fg("dim", `… ${count} more`),
  );
  // Those of the same rows that say all they are to say of a standing.
  const told = windowed(
    listed.map(({ key }, index) =>
      (ends[index] ?? 0) <= rowWidth(list.width) ? key : "",
    ),
    at,
    depth,
    () => "",
  ).rows.slice(0, Math.max(0, list.height - 2));
  // The keys are always the list's, so it always wears the accent.
  const objectives = section(
    `Objectives${needing ? ` · ${needing} need${needing === 1 ? "s" : ""} you` : ""}`,
    [...shown.rows, ...unlisted(panel, theme)],
    list.width,
    theme,
    {
      accent: accent(theme),
      focused: true,
      selected: shown.selected,
      height: list.height,
    },
  );
  const row = selectedRow(panel, view);
  const selected = status && renderStatus(row, view, status, theme);
  if (selected?.told && row) told.push(row.key);
  const lines = fill(
    [
      ...(selected && list.width < width
        ? objectives.map((row, index) => `${row}${selected.lines[index] ?? ""}`)
        : [...objectives, ...(selected?.lines ?? [])]),
      hints(
        "enter go in · d details · x close session · a archive · r sort again · esc close",
        width,
        theme,
      ),
    ],
    width,
    height,
  );
  return {
    lines,
    standing: [...new Set(told)].filter((key) => key !== ""),
    ...(status && row ? { status: row.key } : {}),
  };
}

/**
 * The transcript detail: the selected agent's transcript, live or replayed
 * from its recording, with the newest output on screen until it is scrolled.
 */
export function renderTranscript(
  panel: OrcaPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): string[] {
  [width, height] = shape(width, height);
  const listed = panel?.objective?.agents;
  if (listed === undefined) return fill(["loading…"], width, height);
  const agent = listed.find((entry) => entry.id === view.selectedAgent);
  const live = agent !== undefined && view.live?.agent === agent.id;
  return fill(
    [
      ...section(
        `Transcript · ${agent?.name ?? ""}${live ? " · live" : ""}${view.scrolled ? " · scrolled" : ""}`,
        live
          ? (view.live?.lines ?? [])
          : transcriptRows(view, agent, height - 3, theme),
        width,
        theme,
        { height: Math.max(0, height - 1) },
      ),
      hints(
        `${SCROLL_HINT} · tab next · ctrl+o tools · t think · esc back`,
        width,
        theme,
      ),
    ],
    width,
    height,
  );
}
