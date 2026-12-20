import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { fill, grid, section, shape, windowed } from "../../core/layout/api.ts";
import {
  addUsage,
  emptyUsage,
  formatUsage,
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
  type ObjectiveListing,
  type ObjectiveState,
  type PhaseRow,
  phaseName,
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

/**
 * The phases, agents or objective list.
 */
export type Focus = "items" | "agents" | "runs";

/** A listing row's value for an objective: its key behind this prefix. */
export const OBJECTIVE_ROW = "objective:";

/** What the mode, rather than the world, decides about the drawing. */
export interface PanelView {
  focus?: Focus;
  selectedItem?: string;
  selectedAgent?: string;
  selectedRun?: string;
  /** The selected agent's recording replayed, already drawn to fit. */
  transcript?: { agent: string; lines: string[] };
  /** The selected agent's live transcript, already drawn to fit. */
  live?: { agent: string; lines: string[] };
  /** The clock elapsed times are measured against. */
  now: number;
  /** Live usage of running agents the subagents registry still holds, by id. */
  liveUsage?: Readonly<Record<string, TokenUsage>>;
}

export type Liveness = "running" | "stale" | "completed" | "failed" | "aborted";

/**
 * A recording without its `session.end` is not trusted on its own: it reads
 * `running` forever when the host died. An agent is running only while the
 * run is owned and its owner lock beats; otherwise the same recording is
 * stale.
 */
export function liveness(
  agent: RecordingSummary,
  state: { status: string },
): Liveness {
  if (agent.status !== "running") return agent.status;
  return state.status === "running-recently-observed" ? "running" : "stale";
}

/** Running agents first, then the rest newest first, as `listRecordings` orders them. */
export function orderedAgents(
  agents: readonly RecordingSummary[],
  state: { status: string },
): RecordingSummary[] {
  return [
    ...agents.filter((agent) => liveness(agent, state) === "running"),
    ...agents.filter((agent) => liveness(agent, state) !== "running"),
  ];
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
  listed: readonly RecordingSummary[],
  state: { status: string },
  view: PanelView,
  depth: number,
  theme: Theme,
  empty = "(no agents yet)",
): { rows: string[]; selected: number } {
  const agents = orderedAgents(listed, state);
  if (agents.length === 0) {
    return { rows: [theme.fg("dim", empty)], selected: -1 };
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
      const live = liveness(agent, state);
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

/** The values the listing's cursor moves over, in order: objectives, then runs. */
export function listValues(panel: OrcaPanel | undefined): string[] {
  return [
    ...(panel?.objectives?.groups ?? []).flatMap((group) =>
      group.objectives.map((entry) => `${OBJECTIVE_ROW}${entry.key}`),
    ),
  ];
}

/** One row of a listing: what it draws, and the value a cursor on it selects. */
interface ListingRow {
  text: string;
  value?: string;
}

/** Objectives grouped by state, with archived objectives counted.
 */
function listingRows(
  panel: OrcaPanel,
  view: PanelView,
  theme: Theme,
): ListingRow[] {
  const focused = view.focus === "runs";
  const row = (value: string, label: string, description?: string) => ({
    value,
    text: `${focused && value === view.selectedRun ? paint(theme, accent(theme), "›") : " "} ${theme.fg("text", label)}${description === undefined ? "" : `  ${theme.fg("muted", description)}`}`,
  });
  const listing: ObjectiveListing = panel.objectives ?? {
    groups: [],
    archived: 0,
  };
  const rows: ListingRow[] = [];
  for (const group of listing.groups) {
    rows.push({
      text: paint(theme, stateColor(group.state, theme), group.state),
    });
    for (const entry of group.objectives)
      rows.push(
        row(
          `${OBJECTIVE_ROW}${entry.key}`,
          entry.title,
          `${entry.branch} · ${entry.progress}`,
        ),
      );
  }
  if (listing.archived > 0)
    rows.push({
      text: theme.fg(
        "dim",
        `${listing.archived} archived · /obj archive --undo restores one`,
      ),
    });
  if (rows.length === 0)
    rows.push({
      text: theme.fg("dim", "(no objectives · /obj new <idea> starts one)"),
    });
  return rows;
}

/** The objective's identity, state, branch, spend, deliverable, executor and runs. */
function objectiveHeader(
  objective: ObjectivePanel,
  view: PanelView,
  theme: Theme,
): string[] {
  const shown = objective.view;
  const dot = theme.fg("dim", "  ·  ");
  const rows = [
    [
      theme.fg("text", shown.title),
      paint(theme, stateColor(shown.state, theme), shown.state),
    ].join(dot),
    [
      `${theme.fg("muted", "branch")} ${paint(theme, themeColor(theme, GIT_COLOR), shown.branch)}`,
      `${theme.fg("muted", "base")} ${shown.base}`,
    ].join(dot),
    `${theme.fg("muted", "worktree")} ${shown.worktree}`,
  ];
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
          : "(no plan yet · /obj plan writes one)",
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

/** Whether `objective`'s executor is running, in the shape agent liveness reads. */
export function executorState(objective: ObjectivePanel): { status: string } {
  return {
    status: objective.view.executor?.running
      ? "running-recently-observed"
      : "interrupted",
  };
}

/**
 * A loaded objective: its header, the phases, the open decisions when there
 * are any, and the agents of its executor taking the rows that are left.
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
    objective.agents,
    executorState(objective),
    view,
    agentsHeight - 2,
    theme,
    executor === undefined ? "(no executor running)" : "(no agents yet)",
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
  const more = (count: number) => theme.fg("dim", `… ${count} more`);
  if (panel.objective !== undefined)
    return renderObjective(panel.objective, view, width, height, theme);
  const listed = listingRows(panel, view, theme);
  const selected =
    view.focus === "runs"
      ? listed.findIndex((row) => row.value === view.selectedRun)
      : -1;
  const shown = windowed(
    listed.map((row) => row.text),
    selected,
    height - 2,
    more,
  );
  return fill(
    // The list is the screen's only box, so it always wears the accent;
    // focus still decides the cursor and the selected row.
    section("Orca objectives", shown.rows, width, theme, {
      accent: accent(theme),
      focused: true,
      selected: shown.selected,
      height,
    }),
    width,
    height,
  );
}

/**
 * The transcript detail: the selected agent's transcript, live or replayed
 * from its recording, with the newest output on screen.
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
    section(
      `Transcript · ${agent?.name ?? ""}${live ? " · live" : ""}`,
      live
        ? (view.live?.lines ?? [])
        : transcriptRows(view, agent, height - 2, theme),
      width,
      theme,
      { height },
    ),
    width,
    height,
  );
}
