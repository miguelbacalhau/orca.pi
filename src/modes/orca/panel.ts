import * as path from "node:path";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { PickItem } from "../../core/picker/api.ts";
import type { AgentMetadata } from "../../core/subagents/api.ts";
import type { OrcaPanel, RunPanel, RunState } from "./mode.ts";

/** The space between two columns of a table. */
const COLUMN_GAP = "  ";

/** Which list the cursor is in; `runs` exists only while no run is selected. */
export type Focus = "items" | "agents" | "runs";

/** What the mode, rather than the world, decides about the drawing. */
export interface PanelView {
  focus?: Focus;
  selectedItem?: string;
  selectedAgent?: string;
  selectedRun?: string;
  /** The tail of the selected agent's transcript, once it has been read. */
  transcript?: { agent: string; lines: string[] };
  /** The clock elapsed times are measured against. */
  now: number;
}

export type Liveness = "running" | "stale" | "completed" | "failed" | "aborted";

/**
 * A sidecar's `running` is not trusted on its own: it stays `running`
 * forever when the host died. An agent is running only while the run is
 * owned and heartbeating; otherwise the same sidecar is stale.
 */
export function liveness(agent: AgentMetadata, state: RunState): Liveness {
  if (agent.status !== "running") return agent.status;
  return state.status === "running-recently-observed" ? "running" : "stale";
}

/** Running agents first, then the rest newest first, as `listAgents` orders them. */
export function orderedAgents(
  agents: readonly AgentMetadata[],
  state: RunState,
): AgentMetadata[] {
  return [
    ...agents.filter((agent) => liveness(agent, state) === "running"),
    ...agents.filter((agent) => liveness(agent, state) !== "running"),
  ];
}

/** `42s`, `3m12s`, `1h05m`. */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Keep ANSI sequences and graphemes intact, and pad by terminal columns. */
function padTo(text: string, width: number): string {
  const clipped = truncateToWidth(text, Math.max(0, width), "");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

/**
 * Rows of cells as a table: every column is as wide as its widest cell, the
 * last is left ragged, and a column no row fills is dropped.
 */
function grid(rows: string[][]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => visibleWidth(row[column]))),
  );
  const last = widths.findLastIndex((width) => width > 0);
  return rows.map((row) =>
    row
      .slice(0, last + 1)
      .flatMap((cell, column) =>
        widths[column] === 0
          ? []
          : [column === last ? cell : padTo(cell, widths[column])],
      )
      .join(COLUMN_GAP)
      .trimEnd(),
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
        (index === selected ? theme.bg("selectedBg", row) : row) +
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

/** The status word and its color: what the footer says, in one word. */
export function statusWord(state: RunState): [string, ThemeColor] {
  const outcome = (state.outcome as { status?: string } | undefined)?.status;
  switch (state.status) {
    case "finished":
      return outcome === "blocked"
        ? ["blocked", "error"]
        : [outcome ?? "finished", "success"];
    case "awaiting-resolution":
      return ["needs input", "warning"];
    case "running-recently-observed":
      return ["running", "success"];
    case "owned-or-uncertain":
      return ["unobserved", "warning"];
    default:
      return ["interrupted", "error"];
  }
}

function stageColor(stage: string): ThemeColor {
  switch (stage) {
    case "succeeded":
      return "success";
    case "failed":
    case "blocked":
    case "aborted":
      return "error";
    case "planned":
      return "dim";
    default:
      return "accent";
  }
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
      `${theme.fg("accent", model)}  ${theme.fg("dim", stages.length === total ? "all stages" : stages.join(", "))}`,
  );
}

/** Identity, status, target, worktree, and the launch options. */
function headerRows(run: RunPanel, theme: Theme): string[] {
  const { manifest, state } = run;
  const [word, color] = statusWord(state);
  const dot = theme.fg("dim", "  ·  ");
  const rows = [
    [
      theme.fg("text", manifest.brief.content.title),
      theme.fg("dim", manifest.id.slice(-8)),
      theme.fg(color, word),
      theme.fg("accent", state.phase),
    ].join(dot),
  ];
  const cancellation: Record<string, string> = {
    requested: "cancellation requested",
    cancelling: "cancelling",
    drained: "drained",
  };
  if (state.cancellation in cancellation) {
    rows.push(theme.fg("warning", cancellation[state.cancellation]));
  }
  for (const resolution of state.resolutions) {
    rows.push(
      `${theme.fg("warning", `awaiting ${resolution.id}`)}  ${resolution.reason}`,
    );
  }
  rows.push(
    [
      `${theme.fg("dim", "target")} ${theme.fg("accent", manifest.targetRef.replace(/^refs\/heads\//, ""))}`,
      `${theme.fg("dim", "base")} ${manifest.baseCommit.slice(0, 7)}`,
    ].join(dot),
  );
  rows.push(
    run.worktree !== undefined
      ? `${theme.fg("dim", "worktree")} ${run.worktree}`
      : theme.fg("dim", `worktree ${run.worktreeProblem ?? "none yet"}`),
  );
  const options = manifest.options;
  rows.push(
    theme.fg(
      "dim",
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
          ? theme.fg("accent", "›")
          : " ";
      const where =
        item.branch !== "" ? item.branch : path.basename(item.worktree);
      return [
        `${cursor} ${theme.fg("text", item.id)}`,
        theme.fg(stageColor(item.stage), item.stage),
        theme.fg("text", item.title),
        item.dependencies.length > 0
          ? theme.fg("dim", `← ${item.dependencies.join(",")}`)
          : "",
        theme.fg("dim", where),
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
  run: RunPanel,
  view: PanelView,
  depth: number,
  theme: Theme,
): { rows: string[]; selected: number } {
  const agents = orderedAgents(run.agents, run.state);
  if (agents.length === 0) {
    return { rows: [theme.fg("dim", "(no agents yet)")], selected: -1 };
  }
  const focused = view.focus === "agents";
  const colors: Record<Liveness, ThemeColor> = {
    running: "success",
    stale: "warning",
    completed: "dim",
    failed: "error",
    aborted: "error",
  };
  const all = grid(
    agents.map((agent) => {
      const live = liveness(agent, run.state);
      const started = Date.parse(agent.startedAt);
      const ended =
        agent.endedAt === undefined ? view.now : Date.parse(agent.endedAt);
      const cursor =
        focused && agent.id === view.selectedAgent
          ? theme.fg("accent", "›")
          : " ";
      return [
        `${cursor} ${theme.fg("text", agent.name)}`,
        theme.fg(colors[live], live),
        Number.isNaN(started)
          ? ""
          : theme.fg(colors[live], elapsed(ended - started)),
        theme.fg("dim", agent.model ?? ""),
        theme.fg("dim", agent.workflow?.phase ?? ""),
      ];
    }),
  );
  const cursor = focused
    ? agents.findIndex((agent) => agent.id === view.selectedAgent)
    : -1;
  if (all.length <= depth) return { rows: all, selected: cursor };
  // Window the list around the cursor, saying what is elided either side.
  // An elision row costs one of the depth, so the window shrinks by one for
  // each side that needs one: the widest window that still fits wins.
  for (let size = depth - 1; size >= 1; size--) {
    const start = Math.min(
      Math.max(0, cursor - Math.floor(size / 2)),
      all.length - size,
    );
    const after = all.length - start - size;
    if (size + (start > 0 ? 1 : 0) + (after > 0 ? 1 : 0) > depth) continue;
    const rows = all.slice(start, start + size);
    if (start > 0) rows.unshift(theme.fg("dim", `… ${start} more`));
    if (after > 0) rows.push(theme.fg("dim", `… ${after} more`));
    return {
      rows,
      selected: cursor < 0 ? -1 : cursor - start + (start > 0 ? 1 : 0),
    };
  }
  return { rows: [], selected: -1 };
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
    return `${theme.fg("dim", event.at.slice(11, 19))}  ${theme.fg("accent", event.type)}${detail === "" ? "" : `  ${detail}`}`;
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
    return [theme.fg("dim", "No agent selected")];
  }
  if (view.transcript === undefined || view.transcript.agent !== agent.id) {
    return [theme.fg("dim", "loading…")];
  }
  if (view.transcript.lines.length === 0) {
    return [theme.fg("dim", "(empty)")];
  }
  return view.transcript.lines
    .flatMap((line) =>
      line === "" ? [""] : wrapTextWithAnsi(line, Math.max(8, width)),
    )
    .slice(-Math.max(0, depth));
}

/** The empty state: the runs the picker would offer, with a cursor. */
function runRows(runs: PickItem[], view: PanelView, theme: Theme): string[] {
  if (runs.length === 0) {
    return [theme.fg("dim", "No runs. /orca new <description> starts one.")];
  }
  const focused = view.focus === "runs";
  return runs.map((run) => {
    const cursor =
      focused && run.value === view.selectedRun ? theme.fg("accent", "›") : " ";
    const description =
      run.description === undefined
        ? ""
        : `  ${theme.fg("dim", run.description)}`;
    return `${cursor} ${theme.fg("text", run.label)}${description}`;
  });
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
  const run = panel.run;
  if (run === undefined) {
    const selected =
      view.focus === "runs"
        ? panel.runs.findIndex((entry) => entry.value === view.selectedRun)
        : -1;
    return fill(
      section(
        "Orca runs",
        runRows(panel.runs, view, theme),
        width,
        theme,
        view.focus === "runs",
        selected,
        height,
      ),
      width,
      height,
    );
  }
  const items = run.state.items;
  const selectedItem =
    view.focus === "items"
      ? items.findIndex((item) => item.id === view.selectedItem)
      : -1;
  const fixed = [
    ...section("Run", headerRows(run, theme), width, theme),
    ...section(
      "Work items",
      itemRows(run.state, view, theme),
      width,
      theme,
      view.focus === "items",
      selectedItem,
    ),
  ];
  // The agents box is whatever is left, never less than one row of agents.
  const agentsHeight = Math.max(3, height - fixed.length);
  const { rows, selected } = agentRows(run, view, agentsHeight - 2, theme);
  return fill(
    [
      ...fixed,
      ...section(
        "Agents",
        rows,
        width,
        theme,
        view.focus === "agents",
        selected,
        agentsHeight,
      ),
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
  const run = panel?.run;
  if (run === undefined) return fill(["loading…"], width, height);
  const agent = run.agents.find((entry) => entry.id === view.selectedAgent);
  return fill(
    section(
      `Transcript · ${agent?.name ?? ""}`,
      transcriptRows(view, agent, Math.max(0, width - 3), height - 2, theme),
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
    section(
      "Events",
      eventRows(run.state, height - 2, theme),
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
