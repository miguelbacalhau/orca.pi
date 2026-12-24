import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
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
 */
function objectiveRows(
  listed: readonly ObjectiveRow[],
  view: PanelView,
  width: number,
  theme: Theme,
): string[] {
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
  return grid(
    listed.map(({ key, standing, state }, index) => {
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
    }),
  );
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

/** The rows the list has for objectives, in a view `height` rows high. */
const listDepth = (panel: OrcaPanel, height: number) =>
  Math.max(1, height - 3 - unlistedCount(panel));
const unlistedCount = ({ objectives: listed }: OrcaPanel): number =>
  [
    !listed?.objectives.length,
    (listed?.unreadable ?? 0) > 0,
    (listed?.archived ?? 0) > 0,
  ].filter(Boolean).length;

/** The objectives, by key, that are on screen when the list is drawn so. */
export function visibleRows(
  panel: OrcaPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
): string[] {
  if (!panel) return [];
  [, height] = shape(width, height);
  const keys = (panel.objectives?.objectives ?? []).map(({ key }) => key);
  return windowed(
    keys,
    keys.indexOf(view.selectedObjective ?? ""),
    listDepth(panel, height),
    () => "",
  ).rows.filter((key) => key !== "");
}

/** The objective's identity, state, what its session does, branch, spend, deliverable and executor. */
function objectiveHeader(
  objective: ObjectivePanel,
  view: PanelView,
  theme: Theme,
): string[] {
  const shown = objective.view;
  const { word, detail, color } = shown.standing;
  const dot = theme.fg("dim", "  ·  ");
  const rows = [
    [
      theme.fg("text", shown.title),
      paint(theme, stateColor(shown.state, theme), shown.state),
      theme.fg(color, word),
    ].join(dot),
    [
      `${theme.fg("muted", "branch")} ${paint(theme, themeColor(theme, GIT_COLOR), shown.branch)}`,
      `${theme.fg("muted", "base")} ${shown.base}${shown.behind ? theme.fg("warning", ` · ${shown.behind} behind`) : ""}`,
    ].join(dot),
    `${theme.fg("muted", "worktree")} ${shown.worktree}`,
  ];
  if (detail !== undefined)
    rows.push(
      `${theme.fg("muted", "session")} ${theme.fg(color, line(`${word}: ${detail}`))}`,
    );
  const spent = runTotal(objective.spent, view);
  rows.push(
    `${theme.fg("muted", "tokens")} ${formatUsage(spent.total)}${spent.unreported ? theme.fg("muted", ` · ${spent.unreported} unreported`) : ""}`,
  );
  if (shown.planned)
    rows.push(
      `${theme.fg("muted", "deliverable")} ${theme.fg(shown.deliverable.startsWith("verified") ? "success" : "warning", shown.deliverable)}`,
    );
  if (shown.spikes.length)
    rows.push(`${theme.fg("muted", "spikes")} ${shown.spikes.join(", ")}`);
  for (const overlap of overlapLines(shown.overlaps))
    rows.push(`${theme.fg("muted", "plans the same files as")} ${overlap}`);
  const executor = shown.executor;
  if (executor !== undefined)
    rows.push(
      `${theme.fg("muted", "executor")} ${paint(theme, executor.running ? accent(theme) : "warning", `${executor.label} ${executor.running ? "running" : "interrupted"}`)}`,
    );
  return rows;
}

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
      theme.fg("text", phase.title),
      phase.dependencies.length > 0
        ? theme.fg("muted", `← ${phase.dependencies.join(",")}`)
        : "",
    ]),
  );
}

/**
 * One objective: its header, the phases, the open decisions when there
 * are any, and its agents taking the rows that are left.
 * Exactly `height` rows of `width` columns.
 */
function renderObjective(
  objective: ObjectivePanel,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): string[] {
  const more = (count: number) => theme.fg("dim", `… ${count} more`);
  const header = objectiveHeader(objective, view, theme);
  const phases = phaseRows(objective, view, theme);
  const decisions = objective.view.open.map(
    (d) => `${theme.fg("warning", d.id)}  ${d.question}`,
  );
  // Heights are settled before anything is drawn: the agents keep one row
  // and the phases one, then the header takes what it needs of the rest,
  // the open decisions what they need of what is left (at most six rows),
  // and the phases the remainder.
  const floor = 3;
  const phasesFloor = Math.min(phases.length + 2, floor);
  let headerHeight = Math.min(
    height < 20 ? floor : header.length + 2,
    Math.max(0, height - phasesFloor - floor - (decisions.length ? floor : 0)),
  );
  if (headerHeight < floor) headerHeight = 0;
  let decisionsHeight =
    decisions.length === 0
      ? 0
      : Math.min(
          decisions.length + 2,
          8,
          Math.max(0, height - headerHeight - phasesFloor - floor),
        );
  if (decisionsHeight < floor) decisionsHeight = 0;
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
  const shownDecisions = windowed(decisions, -1, decisionsHeight - 2, more);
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
  return fill(
    [
      ...(headerHeight === 0
        ? []
        : section("Objective", header, width, theme, { height: headerHeight })),
      ...section("Phases", shownPhases.rows, width, theme, {
        accent: accent(theme),
        focused: view.focus === "items",
        selected: shownPhases.selected,
        height: phasesHeight,
      }),
      ...(decisionsHeight === 0
        ? []
        : section("Open decisions", shownDecisions.rows, width, theme, {
            height: decisionsHeight,
          })),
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
}

export function renderOverview(
  panel: OrcaPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): string[] {
  [width, height] = shape(width, height);
  if (panel === undefined) return fill(["loading…"], width, height);
  if (panel.objective !== undefined)
    return fill(
      [
        ...renderObjective(
          panel.objective,
          view,
          width,
          Math.max(0, height - 1),
          theme,
        ),
        hints(
          "enter go in · i phases · j/k agents · x stop · a archive · esc list",
          width,
          theme,
        ),
      ],
      width,
      height,
    );
  const listed = panel.objectives?.objectives ?? [];
  const needing = listed.filter(({ standing }) => standing.rank === 0).length;
  const shown = windowed(
    objectiveRows(listed, view, width - 4, theme),
    listed.findIndex(({ key }) => key === view.selectedObjective),
    listDepth(panel, height),
    (count) => theme.fg("dim", `… ${count} more`),
  );
  return fill(
    [
      // The list is the screen's only box, so it always wears the accent.
      ...section(
        `Objectives${needing ? ` · ${needing} need${needing === 1 ? "s" : ""} you` : ""}`,
        [...shown.rows, ...unlisted(panel, theme)],
        width,
        theme,
        {
          accent: accent(theme),
          focused: true,
          selected: shown.selected,
          height: Math.max(0, height - 1),
        },
      ),
      hints(
        "enter go in · d details · x stop · a archive · r sort again · esc close",
        width,
        theme,
      ),
    ],
    width,
    height,
  );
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
