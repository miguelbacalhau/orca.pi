import * as path from "node:path";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  fill,
  grid,
  plainText,
  section,
  shape,
  windowed,
} from "../../core/layout/api.ts";
import {
  type AgentMetadata,
  addUsage,
  emptyUsage,
  formatUsage,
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
  type RunStatus,
  runStatus,
} from "../../workflows/orca/api.ts";
import type { ObjectivePanel, OrcaPanel, RunPanel, RunState } from "./mode.ts";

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
 * Which list the cursor is in: a run's work items or an objective's phases,
 * the agents, or the list of objectives and runs shown while neither is
 * loaded.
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
  /** The tail of the selected agent's transcript, once it has been read. */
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
 * A sidecar's `running` is not trusted on its own: it stays `running`
 * forever when the host died. An agent is running only while the run is
 * owned and its owner lock beats; otherwise the same sidecar is stale.
 */
export function liveness(
  agent: AgentMetadata,
  state: Pick<RunState, "status">,
): Liveness {
  if (agent.status !== "running") return agent.status;
  return state.status === "running-recently-observed" ? "running" : "stale";
}

/** Running agents first, then the rest newest first, as `listAgents` orders them. */
export function orderedAgents(
  agents: readonly AgentMetadata[],
  state: Pick<RunState, "status">,
): AgentMetadata[] {
  return [
    ...agents.filter((agent) => liveness(agent, state) === "running"),
    ...agents.filter((agent) => liveness(agent, state) !== "running"),
  ];
}

/** `state`'s row of Orca's status table, its spinner turning with the clock. */
export function panelStatus(state: RunState, view: PanelView): RunStatus {
  return runStatus(state, Math.floor(view.now / 250));
}

function stageColor(stage: string, theme: Theme): Ink {
  switch (stage) {
    case "succeeded":
      return "success";
    case "failed":
    case "blocked":
    case "aborted":
      return "error";
    case "needs input":
      return "warning";
    case "pending":
      return "dim";
    default:
      return accent(theme);
  }
}

/** One agent's spend: live while it streams, else its sidecar's; absent when unreported. */
function agentUsage(
  agent: AgentMetadata,
  view: PanelView,
): TokenUsage | undefined {
  return view.liveUsage?.[agent.id] ?? validUsage(agent.usage);
}
/**
 * The run's spend over its agents, each counted once by id: a live agent's
 * streaming usage stands in for its sidecar, never beside it.
 */
export function runTotal(
  agents: readonly AgentMetadata[],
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

/** Stages grouped by the model that runs them: one row per distinct model. */
function modelRows(run: RunPanel, theme: Theme): string[] {
  const models = run.manifest.options.models as Record<
    string,
    { model: string; thinking?: string }
  >;
  const byModel = new Map<string, string[]>();
  for (const [stage, choice] of Object.entries(models)) {
    const label =
      choice.thinking === undefined || choice.thinking === "off"
        ? choice.model
        : `${choice.model} (${choice.thinking})`;
    byModel.set(label, [...(byModel.get(label) ?? []), stage]);
  }
  const total = Object.keys(models).length;
  return [...byModel].map(
    ([model, stages]) =>
      `${paint(theme, accent(theme), model)}  ${theme.fg("muted", stages.length === total ? "all stages" : stages.join(", "))}`,
  );
}

/** Identity, status, target, worktree, spend, and the launch options. */
function headerRows(run: RunPanel, view: PanelView, theme: Theme): string[] {
  const { manifest, state } = run;
  const status = panelStatus(state, view);
  const dot = theme.fg("dim", "  ·  ");
  const rows = [
    [
      theme.fg("text", manifest.brief.content.title),
      theme.fg("muted", manifest.id.slice(-8)),
      theme.fg(status.color, `${status.symbol} ${status.word}`),
      paint(theme, accent(theme), phaseName(state.phase)),
    ].join(dot),
  ];
  const cancellation: Record<string, string> = {
    requested: "cancellation requested",
    cancelling: "cancelling",
    drained: "drained",
  };
  // The status already says a cancellation the run is still draining.
  if (status.kind !== "cancelling" && state.cancellation in cancellation) {
    rows.push(theme.fg("warning", cancellation[state.cancellation]));
  }
  for (const resolution of state.resolutions) {
    rows.push(
      `${theme.fg("warning", `awaiting ${resolution.id}`)}  ${resolution.reason}`,
    );
  }
  rows.push(
    [
      `${theme.fg("muted", "target")} ${paint(theme, themeColor(theme, GIT_COLOR), manifest.targetRef.replace(/^refs\/heads\//, ""))}`,
      `${theme.fg("muted", "base")} ${manifest.baseCommit.slice(0, 7)}`,
    ].join(dot),
  );
  rows.push(
    run.worktree !== undefined
      ? `${theme.fg("muted", "worktree")} ${run.worktree}`
      : theme.fg("muted", `worktree ${run.worktreeProblem ?? "none yet"}`),
  );
  const spent = runTotal(run.agents, view);
  rows.push(
    `${theme.fg("muted", "usage")} ${formatUsage(spent.total)}${spent.unreported ? theme.fg("muted", ` · ${spent.unreported} unreported`) : ""}`,
  );
  const options = manifest.options;
  rows.push(
    theme.fg(
      "muted",
      [
        `concurrency ${options.concurrency}`,
        `repair ${options.repairRounds}`,
        `attempts ${options.agentAttempts}`,
        `publication ${options.publicationAttempts}`,
        `checks ${options.checks.length}${options.finalChecks.length ? ` + ${options.finalChecks.length} final` : ""}`,
      ].join(" · "),
    ),
  );
  rows.push(...modelRows(run, theme));
  return rows;
}

/** One row per work item: id, stage, title, dependencies, worktree, findings, blocker. */
function itemRows(state: RunState, view: PanelView, theme: Theme): string[] {
  if (state.items.length === 0) {
    return [theme.fg("dim", "(no work items yet)")];
  }
  const focused = view.focus === "items";
  return grid(
    state.items.map((item) => {
      const cursor =
        focused && item.id === view.selectedItem
          ? paint(theme, accent(theme), "›")
          : " ";
      // The item's branch, or its worktree when detached on a conflict.
      const where =
        item.branch !== ""
          ? paint(theme, themeColor(theme, GIT_COLOR), item.branch)
          : theme.fg("muted", path.basename(item.worktree));
      return [
        `${cursor} ${theme.fg("text", item.id)}`,
        paint(theme, stageColor(item.stage, theme), item.stage),
        theme.fg("text", item.title),
        item.dependencies.length > 0
          ? theme.fg("muted", `← ${item.dependencies.join(",")}`)
          : "",
        where,
        item.findings > 0
          ? theme.fg(
              "warning",
              `${item.findings} finding${item.findings === 1 ? "" : "s"}`,
            )
          : "",
        item.blocker !== "" ? theme.fg("error", item.blocker) : "",
      ];
    }),
  );
}

/**
 * One row per agent, running first, with how long each has been at it. The
 * list is windowed to `depth` rows around the cursor, and what is elided on
 * either side is counted on a row of its own inside that depth.
 */
function agentRows(
  listed: readonly AgentMetadata[],
  state: Pick<RunState, "status">,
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

/** What one business event says beyond its type, in a few words. */
export function eventDetail(event: RunState["recent"][number]): string {
  const data = event.data as Record<string, unknown>;
  const text = (key: string) => String(data[key] ?? "");
  switch (event.type) {
    case "phase":
      return text("phase");
    case "stage":
      return `${text("key")} in ${path.basename(text("cwd"))}`;
    case "retained-worktree":
      return `${text("key")} → ${text("cwd")}`;
    case "item":
      return `${text("id")} ${data.status === undefined ? text("type") : text("status")}${data.detail === undefined || data.detail === "" ? "" : `: ${text("detail")}`}`;
    case "review":
      return `${text("key")} round ${text("round")}: ${(data.findings as unknown[]).length} findings`;
    case "delivered":
      return text("item");
    case "terminal":
    case "interrupted":
      return text("status");
    case "resolution-required":
      return `${text("id")}: ${text("reason")}`;
    case "resolution-provided":
    case "resolution-investigation-started":
    case "resolution-investigated":
      return text("id");
    case "cleanup-error":
    case "control-error":
      return text("error");
    case "recovery-required":
      return text("reason");
    case "drained":
      return text("result");
    case "reclaimed": {
      const previous = data.previous as { pid?: unknown } | undefined;
      return `from crashed pid ${String(previous?.pid ?? "?")}`;
    }
    case "owner":
    case "heartbeat":
    case "workflow":
    case "workflow-lineage":
    case "spec-intent":
    case "contract":
    case "cancelling":
    case "cancel-acknowledged":
    case "report-ready":
    case "resolution-reopened":
    case "plan-amendment":
    case "research-intent":
      return "";
    default:
      return typeof data.key === "string" ? data.key : "";
  }
}

/** The last `depth` business transitions, oldest first, so it reads like a log. */
function eventRows(state: RunState, depth: number, theme: Theme): string[] {
  if (state.recent.length === 0) {
    return [theme.fg("dim", "(no events yet)")];
  }
  return state.recent.slice(-Math.max(0, depth)).map((event) => {
    const detail = eventDetail(event);
    return `${theme.fg("muted", event.at.slice(11, 19))}  ${paint(theme, accent(theme), event.type)}${detail === "" ? "" : `  ${detail}`}`;
  });
}

/** The selected agent's transcript tail, wrapped to the screen's last `depth` rows. */
function transcriptRows(
  view: PanelView,
  agent: AgentMetadata | undefined,
  width: number,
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
  return view.transcript.lines
    .map(plainText)
    .flatMap((line) =>
      line === "" ? [""] : wrapTextWithAnsi(line, Math.max(8, width)),
    )
    .slice(-Math.max(0, depth));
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
    ...(panel?.runs ?? []).map((run) => run.value),
  ];
}

/** One row of a listing: what it draws, and the value a cursor on it selects. */
interface ListingRow {
  text: string;
  value?: string;
}

/**
 * The listing shown while no objective is loaded and no legacy run open:
 * objectives under their state's heading, the archived ones counted, then
 * the legacy runs launched before objectives, each a row the cursor can
 * select.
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
  if (panel.runs.length > 0) {
    rows.push({ text: "" }, { text: theme.fg("muted", "Legacy runs") });
    for (const run of panel.runs)
      rows.push(row(run.value, run.label, run.description));
  }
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
    `${theme.fg("muted", "spend")} ${formatUsage(spent.total)}${spent.unreported ? theme.fg("muted", ` · ${spent.unreported} unreported`) : ""}`,
  );
  if (shown.planned)
    rows.push(
      `${theme.fg("muted", "deliverable")} ${theme.fg(shown.deliverable.startsWith("verified") ? "success" : "warning", shown.deliverable)}`,
    );
  const executor = shown.executor;
  if (executor !== undefined)
    rows.push(
      `${theme.fg("muted", "executor")} ${paint(theme, executor.running ? accent(theme) : "warning", `${executor.label} ${executor.running ? "running" : "interrupted"}`)}`,
    );
  if (shown.runs.length > 0)
    rows.push(
      `${theme.fg("muted", "runs")} ${shown.runs.map((run) => `${run.run} ${run.status}`).join(theme.fg("dim", " · "))}`,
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
export function executorState(
  objective: ObjectivePanel,
): Pick<RunState, "status"> {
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
    header.length + 2,
    Math.max(0, height - phasesFloor - floor),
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
  const selectedPhase =
    view.focus === "items"
      ? objective.view.phases.findIndex((p) => p.id === view.selectedItem)
      : -1;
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

/**
 * The root screen: the run header and the work items table, then the agents
 * taking every row that is left, windowed around the cursor. Without a
 * selected run the screen is the run list instead, and before the read
 * lands it says so. Exactly `height` rows of `width` columns, always. Pure,
 * so it is unit-tested on fixed panels.
 */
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
  const run = panel.run;
  if (run === undefined) {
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
  const items = run.state.items;
  const selectedItem =
    view.focus === "items"
      ? items.findIndex((item) => item.id === view.selectedItem)
      : -1;
  const header = headerRows(run, view, theme);
  const itemList = itemRows(run.state, view, theme);
  // Heights are settled before anything is drawn: the agents box keeps one
  // row of agents and the work items one row of items, then the header
  // takes what it needs of the rest, and the items what is left after it.
  const floor = 3;
  const itemsFloor = Math.min(itemList.length + 2, floor);
  let headerHeight = Math.min(
    header.length + 2,
    Math.max(0, height - itemsFloor - floor),
  );
  if (headerHeight < floor) headerHeight = 0;
  const itemsHeight = Math.min(
    itemList.length + 2,
    Math.max(itemsFloor, height - headerHeight - floor),
  );
  const shownItems = windowed(itemList, selectedItem, itemsHeight - 2, more);
  const agentsHeight = Math.max(floor, height - headerHeight - itemsHeight);
  const { rows, selected } = agentRows(
    run.agents,
    run.state,
    view,
    agentsHeight - 2,
    theme,
  );
  return fill(
    [
      ...(headerHeight === 0
        ? []
        : section("Run", header, width, theme, { height: headerHeight })),
      ...section("Work items", shownItems.rows, width, theme, {
        accent: accent(theme),
        focused: view.focus === "items",
        selected: shownItems.selected,
        height: itemsHeight,
      }),
      ...section("Agents", rows, width, theme, {
        accent: accent(theme),
        focused: view.focus === "agents",
        selected,
        height: agentsHeight,
      }),
    ],
    width,
    height,
  );
}

/**
 * The transcript detail: the selected agent's tail, wrapped to the box and
 * cut to its last rows so the newest output is always on screen.
 */
export function renderTranscript(
  panel: OrcaPanel | undefined,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): string[] {
  [width, height] = shape(width, height);
  const listed = panel?.objective?.agents ?? panel?.run?.agents;
  if (listed === undefined) return fill(["loading…"], width, height);
  const agent = listed.find((entry) => entry.id === view.selectedAgent);
  const live = agent !== undefined && view.live?.agent === agent.id;
  return fill(
    section(
      `Transcript · ${agent?.name ?? ""}${live ? " · live" : ""}`,
      live
        ? (view.live?.lines ?? [])
        : transcriptRows(
            view,
            agent,
            Math.max(0, width - 3),
            height - 2,
            theme,
          ),
      width,
      theme,
      { height },
    ),
    width,
    height,
  );
}

/** The events detail: the run's recent transitions, oldest first, as many as fit. */
export function renderEvents(
  panel: OrcaPanel | undefined,
  _view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): string[] {
  [width, height] = shape(width, height);
  const run = panel?.run;
  if (run === undefined) return fill(["loading…"], width, height);
  return fill(
    section("Events", eventRows(run.state, height - 2, theme), width, theme, {
      height,
    }),
    width,
    height,
  );
}
