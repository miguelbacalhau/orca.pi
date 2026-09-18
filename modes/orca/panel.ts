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

/** How many agent rows the band draws at once; the window follows the cursor. */
const AGENT_DEPTH = 10;
/** How many transcript lines the band draws, after wrapping. */
export const TAIL_LINES = 12;
/** The stage column, wide enough for `implement` and `integrate`. */
const STAGE_WIDTH = 10;

/** The full-width section under the items table. */
export type Band = "agents" | "events" | "transcript";

/** Which list the cursor is in; `runs` exists only while no run is selected. */
export type Focus = "items" | "agents" | "runs";

/** What the mode, rather than the world, decides about the drawing. */
export interface PanelView {
  focus?: Focus;
  selectedItem?: string;
  selectedAgent?: string;
  selectedRun?: string;
  band: Band;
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

/** A section owns all of its styling, including its selected row. */
function section(
  title: string,
  rows: string[],
  width: number,
  theme: Theme,
  focused = false,
  selected = -1,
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
  rows.forEach((text, index) => {
    const row = padTo(` ${text}`, inner);
    lines.push(
      border("│") +
        (index === selected ? theme.inverse(row) : row) +
        border("│"),
    );
  });
  lines.push(border(`└${"─".repeat(inner)}┘`));
  return lines.map((line) => padTo(line, width));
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

/** One row per work item: id, stage, dependencies, findings, blocker, worktree. */
function itemRows(state: RunState, view: PanelView, theme: Theme): string[] {
  if (state.items.length === 0) {
    return [theme.fg("dim", "(no work items yet)")];
  }
  const focused = view.focus === "items";
  const idWidth = Math.max(...state.items.map((item) => item.id.length));
  return state.items.map((item) => {
    const cursor = focused && item.id === view.selectedItem ? "›" : " ";
    const where =
      item.branch !== "" ? item.branch : path.basename(item.worktree);
    return [
      `${cursor} ${theme.fg("text", item.id.padEnd(idWidth))}`,
      theme.fg(stageColor(item.stage), item.stage.padEnd(STAGE_WIDTH)),
      item.dependencies.length > 0
        ? theme.fg("dim", `← ${item.dependencies.join(",")}`)
        : "",
      item.findings > 0
        ? theme.fg(
            "warning",
            `${item.findings} finding${item.findings === 1 ? "" : "s"}`,
          )
        : "",
      item.blocker !== "" ? theme.fg("error", item.blocker) : "",
      where === "" ? "" : theme.fg("dim", where),
    ]
      .filter((cell) => cell !== "")
      .join("  ");
  });
}

/** One row per agent, running first, with how long each has been at it. */
function agentRows(
  run: RunPanel,
  view: PanelView,
  theme: Theme,
): { rows: string[]; selected: number } {
  const agents = orderedAgents(run.agents, run.state);
  if (agents.length === 0) {
    return { rows: [theme.fg("dim", "(no agents yet)")], selected: -1 };
  }
  const focused = view.focus === "agents";
  const nameWidth = Math.max(...agents.map((agent) => agent.name.length));
  const colors: Record<Liveness, ThemeColor> = {
    running: "success",
    stale: "warning",
    completed: "dim",
    failed: "error",
    aborted: "error",
  };
  const all = agents.map((agent) => {
    const live = liveness(agent, run.state);
    const started = Date.parse(agent.startedAt);
    const ended =
      agent.endedAt === undefined ? view.now : Date.parse(agent.endedAt);
    const time = Number.isNaN(started) ? "" : ` ${elapsed(ended - started)}`;
    const cursor = focused && agent.id === view.selectedAgent ? "›" : " ";
    return [
      `${cursor} ${theme.fg("text", agent.name.padEnd(nameWidth))}`,
      theme.fg(colors[live], `${live}${time}`),
      agent.model === null ? "" : theme.fg("dim", agent.model),
      agent.workflow === undefined ? "" : theme.fg("dim", agent.workflow.phase),
    ]
      .filter((cell) => cell !== "")
      .join("  ");
  });
  const cursor = focused
    ? agents.findIndex((agent) => agent.id === view.selectedAgent)
    : -1;
  if (all.length <= AGENT_DEPTH) return { rows: all, selected: cursor };
  // Window the list around the cursor, saying what is elided either side.
  const start = Math.min(
    Math.max(0, cursor - Math.floor(AGENT_DEPTH / 2)),
    all.length - AGENT_DEPTH,
  );
  const rows = all.slice(start, start + AGENT_DEPTH);
  if (start > 0) rows.unshift(theme.fg("dim", `… ${start} more`));
  const after = all.length - start - AGENT_DEPTH;
  if (after > 0) rows.push(theme.fg("dim", `… ${after} more`));
  return {
    rows,
    selected: cursor < 0 ? -1 : cursor - start + (start > 0 ? 1 : 0),
  };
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

/** The last business transitions, oldest first, so the band reads like a log. */
function eventRows(state: RunState, theme: Theme): string[] {
  if (state.recent.length === 0) {
    return [theme.fg("dim", "(no events yet)")];
  }
  return state.recent.map((event) => {
    const detail = eventDetail(event);
    return `${theme.fg("dim", event.at.slice(11, 19))}  ${theme.fg("accent", event.type)}${detail === "" ? "" : `  ${detail}`}`;
  });
}

/** The selected agent's transcript tail, wrapped to the band. */
function transcriptRows(
  view: PanelView,
  agent: AgentMetadata | undefined,
  width: number,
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
    .slice(-TAIL_LINES);
}

/** The empty state: the runs the picker would offer, with a cursor. */
function runRows(runs: PickItem[], view: PanelView, theme: Theme): string[] {
  if (runs.length === 0) {
    return [theme.fg("dim", "No runs. /orca new <description> starts one.")];
  }
  const focused = view.focus === "runs";
  return runs.map((run) => {
    const cursor = focused && run.value === view.selectedRun ? "›" : " ";
    const description =
      run.description === undefined
        ? ""
        : `  ${theme.fg("dim", run.description)}`;
    return `${cursor} ${theme.fg("text", run.label)}${description}`;
  });
}

/**
 * Two fixed sections, the run header and the work items table, then one
 * full-width band the mode cycles with Tab: the agents, the Orca events, or
 * the selected agent's transcript tail. Without a selected run the panel is
 * the run list instead. Pure, so it is unit-tested on fixed panels.
 */
export function renderPanel(
  panel: OrcaPanel | undefined,
  view: PanelView,
  width: number,
  theme: Theme,
): string[] {
  width = Math.max(0, Math.floor(width));
  if (panel === undefined) return [truncateToWidth("loading…", width, "")];
  const run = panel.run;
  if (run === undefined) {
    const selected =
      view.focus === "runs"
        ? panel.runs.findIndex((entry) => entry.value === view.selectedRun)
        : -1;
    return section(
      "Orca runs",
      runRows(panel.runs, view, theme),
      width,
      theme,
      view.focus === "runs",
      selected,
    );
  }
  const items = run.state.items;
  const selectedItem =
    view.focus === "items"
      ? items.findIndex((item) => item.id === view.selectedItem)
      : -1;
  const lines = [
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
  const agent = run.agents.find((entry) => entry.id === view.selectedAgent);
  const band =
    view.band === "transcript" && agent === undefined ? "agents" : view.band;
  if (band === "agents") {
    const { rows, selected } = agentRows(run, view, theme);
    lines.push(
      ...section(
        "Agents",
        rows,
        width,
        theme,
        view.focus === "agents",
        selected,
      ),
    );
  } else if (band === "events") {
    lines.push(...section("Events", eventRows(run.state, theme), width, theme));
  } else {
    lines.push(
      ...section(
        `Transcript · ${agent?.name ?? ""}`,
        transcriptRows(view, agent, Math.max(0, width - 3), theme),
        width,
        theme,
      ),
    );
  }
  return lines;
}
