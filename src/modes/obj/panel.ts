import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  sliceByColumn,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  BESIDE,
  type Box,
  beside,
  columnWidths,
  fill,
  fitColumns,
  grid,
  listBox,
  listHeight,
  plainText,
  screenOf,
  section,
  shape,
  textBox,
  windowed,
  withPreview,
  wordsWithin,
} from "../../core/layout/api.ts";
import {
  type KeyGroup,
  type ModeContext,
  screenHints,
} from "../../core/modal/api.ts";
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
  aheadSays,
  OBJECTIVE,
  type ObjectiveRow,
  type ObjectiveState,
  type ObjectiveView,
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
 * The objective's color, shared with every objective line in the chat,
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
  /** The selected agent's recording replayed, already drawn to fit; `missing` when it could not be read. */
  transcript?: { agent: string; lines: string[]; missing?: boolean };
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
  /** Why the objectives could not be read, when they could not. */
  failed?: string;
  /** What did not read is one objective: esc is back at the list of them. */
  failedOne?: boolean;
  /** What the last key came to, when it has to be said: the last row of the list's box. */
  note?: string;
  /** Another screen is being read: no key acts until it is there, and none is offered. */
  opening?: boolean;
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

/** What an agent's row says it does, after its mark. */
const LIVENESS: Record<Liveness, [mark: string, color: ThemeColor]> = {
  running: ["●", "accent"],
  stale: ["◌", "warning"],
  completed: ["✓", "success"],
  failed: ["✕", "error"],
  aborted: ["■", "error"],
};

/** One row per agent, running first, with how long each has been at it. */
function agentRows(
  objective: ObjectivePanel,
  view: PanelView,
  theme: Theme,
): string[] {
  return grid(
    orderedAgents(objective).map((agent) => {
      const live = liveness(agent, objective);
      const [mark, color] = LIVENESS[live];
      const started = Date.parse(agent.startedAt);
      const ended =
        agent.endedAt === undefined ? view.now : Date.parse(agent.endedAt);
      return [
        theme.fg("text", line(agent.name)),
        theme.fg(color, `${mark} ${live}`),
        Number.isNaN(started) ? "" : elapsed(ended - started),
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
}

/** The selected agent's replayed transcript, cut to the screen's last `depth` rows. */
function transcriptRows(
  view: PanelView,
  agent: RecordingSummary | undefined,
  depth: number,
  theme: Theme,
): string[] {
  if (agent === undefined) {
    return [theme.fg("dim", "This agent is no longer listed.")];
  }
  if (view.transcript === undefined || view.transcript.agent !== agent.id) {
    return [theme.fg("dim", "Reading its recording…")];
  }
  if (view.transcript.missing) {
    return [theme.fg("dim", "Its recording could not be read.")];
  }
  if (view.transcript.lines.length === 0) {
    return [theme.fg("dim", "It has said nothing yet.")];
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
    case "researching":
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
 * many phases are done. What does not fit in `width`, the list's columns
 * with its cursor's, is cut from the longest.
 */
function objectiveRows(
  listed: readonly ObjectiveRow[],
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
  const cells = listed.map(({ standing, state }, index) => {
    const [title, does, , progress] = (texts[index] ?? []).map((text, i) =>
      wordsWithin(text, widths[i] ?? 0),
    );
    return [
      theme.fg("text", title ?? ""),
      theme.fg(standing.color, does ?? ""),
      paint(theme, stateColor(state, theme), state),
      theme.fg("muted", progress ?? ""),
    ];
  });
  return grid(cells);
}

/** What the list says on its last rows: the objectives it does not show. */
function unlisted(panel: OrcaPanel, theme: Theme): string[] {
  const { archived = 0, unreadable = 0 } = panel.objectives ?? {};
  return [
    ...(unreadable ? [`${unreadable} with records that do not read`] : []),
    ...(archived
      ? [`${archived} archived · /obj archive --undo restores one`]
      : []),
  ].map((text) => theme.fg("dim", text));
}

const unlistedCount = ({ objectives: listed }: OrcaPanel): number =>
  [(listed?.unreadable ?? 0) > 0, (listed?.archived ?? 0) > 0].filter(Boolean)
    .length;

/** The list's width beside the status: its columns at their floors, and what is around them. */
const LIST_WIDTH = 66;
/** The phases and agents' width beside the objective's own box. */
const DETAIL_WIDTH = 72;

/**
 * Where the list and the status of its selected row go, over the row of keys.
 * The list comes first: where both do not fit, it is alone, as it is while
 * there is no objective. What is read or selected changes nothing here, so
 * that nothing jumps as the cursor moves.
 */
function boxes(
  panel: OrcaPanel,
  width: number,
  height: number,
  said = 0,
): { list: Box; status?: Box } {
  height = Math.max(0, height - 1);
  const count = panel.objectives?.objectives.length ?? 0;
  if (count === 0) return { list: { width, height } };
  const { list, preview } = withPreview(width, height, {
    beside: Math.max(LIST_WIDTH, Math.floor(width / 2)),
    rows: listHeight(count, unlistedCount(panel) + said),
  });
  return { list, ...(preview ? { status: preview } : {}) };
}

const selectedRow = (panel: OrcaPanel, view: PanelView) =>
  panel.objectives?.objectives.find(
    ({ key }) => key === view.selectedObjective,
  );

/**
 * What is said of one objective beside its phases and agents: what waits for
 * the user first, then what it does, and last where it lives. `waiting` is
 * how many of the rows are the open decisions, which come first.
 */
function sideRows(
  objective: ObjectivePanel,
  view: PanelView,
  theme: Theme,
  width: number,
): { rows: string[]; waiting: number } {
  const shown = objective.view;
  const { symbol, color } = shown.standing;
  const heading = (text: string) => theme.bold(theme.fg("text", text));
  const decisions = [
    ...(shown.open.length
      ? [
          heading(openHeading(objective)),
          ...decisionRows(objective, theme).map((text) => `  ${text}`),
        ]
      : []),
    ...(shown.decided
      ? [
          heading(decidedHeading(objective)),
          ...decidedRows(objective, theme).map((text) => `  ${text}`),
        ]
      : []),
  ];
  const waiting = shown.open.length ? shown.open.length + 1 : 0;
  const rows = [
    ...decisions,
    ...(decisions.length ? [""] : []),
    theme.fg(color, `${symbol} ${line(standingText(shown.standing))}`),
    ...(shown.executor === undefined
      ? []
      : [executorRow(shown.executor, theme)]),
    ...aheadRows(objective, theme, width),
    ...endedRows(objective, theme),
    ...(shown.planned ? deliverableRows(objective, theme) : []),
    "",
    branchCell(objective, theme),
    ...(shown.behind ? [theme.fg("warning", `${shown.behind} behind`)] : []),
    `${theme.fg("muted", "from")} ${shown.base}`,
    `${theme.fg("muted", "worktree")} ${shown.worktree}`,
    tokensRow(objective, view, theme),
    ...(shown.spikes.length
      ? [`${theme.fg("muted", "spikes")} ${shown.spikes.join(", ")}`]
      : []),
    ...overlapLines(shown.overlaps).map(
      (overlap) => `${theme.fg("muted", "plans the same files as")} ${overlap}`,
    ),
  ];
  return { rows, waiting };
}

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
    `${theme.fg("muted", "from")} ${base}`,
  ].join(dot);
  const row = `${branch}${dot}${from}`;
  return visibleWidth(row) > width ? [branch, from] : [row];
}
function tokensRow(
  { spent }: ObjectivePanel,
  view: PanelView,
  theme: Theme,
): string {
  const { total, unreported } = runTotal(spent, view);
  return `${theme.fg("muted", "tokens")} ${formatUsage(total)}${unreported ? theme.fg("muted", ` · ${unreported === 1 ? "1 agent has" : `${unreported} agents have`} not said`) : ""}`;
}
/** The delivery, and a row for each thing that is open of it. */
const deliverableRows = ({ view }: ObjectivePanel, theme: Theme): string[] => [
  `${theme.fg("muted", "deliverable")} ${theme.fg(view.deliverable.startsWith("verified") ? "success" : "warning", line(view.deliverable))}`,
  ...view.unverified.map((text) => `  ${line(text)}`),
];
const executorRow = (
  { label, running }: NonNullable<ObjectivePanel["view"]["executor"]>,
  theme: Theme,
): string =>
  `${theme.fg("muted", "build")} ${paint(theme, running ? accent(theme) : "warning", `${running ? "running" : "interrupted"}${label === "loop" ? "" : ` · ${label}`}`)}`;
/**
 * The approval in advance that stands: a build comes of it that nobody orders
 * again.
 */
const aheadRows = (
  { view: { ahead } }: ObjectivePanel,
  theme: Theme,
  width: number,
): string[] =>
  ahead
    ? wrapped(aheadSays(ahead), width).map((text) => theme.fg("warning", text))
    : [];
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
const openHeading = ({ view }: ObjectivePanel): string =>
  `Open decision${view.open.length === 1 ? "" : "s"} · ${view.open.length}`;
/** How far the plan is: `1 of 4 done`. */
const phasesDone = ({ view: { phases } }: ObjectivePanel): string => {
  const kept = phases.filter(({ dropped }) => !dropped);
  return `${kept.filter(({ state }) => state === "done").length} of ${kept.length} done`;
};

function phaseColor(row: PhaseRow, theme: Theme): Ink {
  if (row.dropped) return "dim";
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

/**
 * One row per phase: its id, its name, what it does, and with `last` what it
 * comes after.
 */
function phaseRows(
  objective: ObjectivePanel,
  theme: Theme,
  last: boolean,
  width: number,
): string[] {
  const { phases } = objective.view;
  const after = (phase: (typeof phases)[number]): string =>
    last && phase.dependencies.length > 0
      ? `after ${phase.dependencies.join(", ")}`
      : "";
  // A long title gives way before any phase loses how it stands.
  const widest = (cell: (phase: (typeof phases)[number]) => string) =>
    Math.max(0, ...phases.map((phase) => visibleWidth(cell(phase))));
  const rest =
    widest((phase) => phase.id) +
    widest((phase) => phase.mark) +
    widest(after) +
    (widest(after) > 0 ? 6 : 4);
  const room = Math.max(8, width - rest);
  return grid(
    phases.map((phase) => [
      theme.fg("text", phase.id),
      theme.fg("text", wordsWithin(line(phase.title), room)),
      paint(theme, phaseColor(phase, theme), phase.mark),
      ...(last ? [after(phase) ? theme.fg("muted", after(phase)) : ""] : []),
    ]),
  );
}

/** The phase the cursor starts on: the one that is built, else the one that is stuck, else the next. */
export function firstPhase({ phases }: ObjectiveView): string | undefined {
  return (
    ["active", "blocked", "pending"]
      .map((state) => phases.find((phase) => phase.state === state))
      .find((phase) => phase !== undefined) ??
    phases.find((phase) => !phase.dropped) ??
    phases[0]
  )?.id;
}

/** What one objective's screen drew, and where. */
interface ObjectiveFrame {
  lines: string[];
  /** The phase and the agent whose rows were drawn with the cursor on them. */
  item?: string;
  agent?: string;
  /** How many rows each list has room for: a page of it. */
  rooms: { items: number; agents: number };
  /** Where each list is, from the top left, for the wheel. */
  areas: { items?: Area; agents?: Area };
}

/** A box and where it is on screen. */
export interface Area extends Box {
  x: number;
  y: number;
}

/**
 * A row of ours on at most `columns`, in its colors: its words up to the
 * last that fits whole (`wordsWithin`), never cut inside one.
 */
function within(row: string, columns: number): string {
  if (visibleWidth(row) <= columns) return row;
  const plain = plainText(row);
  // Its indent is kept: `wordsWithin` begins at the first word.
  const indent = plain.length - plain.trimStart().length;
  const cut = wordsWithin(plain.trimStart(), Math.max(0, columns - indent));
  if (!cut.endsWith("…")) return `${" ".repeat(indent)}${cut}`;
  return `${sliceByColumn(row, 0, indent + visibleWidth(cut) - 1, true)}…`;
}

/**
 * The rows that fit in `room`, the last of them saying how many do not.
 * Where the first `must` rows are all the room there is, they have it and
 * nothing is counted.
 */
function counted(
  rows: string[],
  room: number,
  must: number,
  theme: Theme,
): string[] {
  if (rows.length <= room || room === must || room < 1) return rows;
  const kept = rows.slice(0, room - 1);
  return [...kept, theme.fg("muted", `… ${rows.length - kept.length} more`)];
}

/**
 * One objective: its phases and its agents, each a list with a cursor, and
 * what is said of it as a whole beside them from `BESIDE` columns, below
 * them under that. There each list has its rows, and the objective's own
 * box the rest, which is never less than its open decisions; a screen too
 * short for all three has the lists, and one shorter still the list the
 * keys work in.
 * Exactly `height` rows of `width` columns.
 */
function renderObjective(
  objective: ObjectivePanel,
  view: PanelView,
  width: number,
  height: number,
  theme: Theme,
): ObjectiveFrame {
  const shown = objective.view;
  const title = line(shown.title);
  const phases = shown.phases;
  const agents = orderedAgents(objective);
  const onAgents = view.focus === "agents";
  const wide = width >= BESIDE;
  const left = wide
    ? Math.min(width, Math.max(DETAIL_WIDTH, Math.floor(width * 0.6)))
    : width;
  const floor = 3;
  const { rows: side, waiting } = sideRows(
    objective,
    view,
    theme,
    (wide ? width - left : width) - 4,
  );
  // Heights are settled before anything is drawn.
  let phasesHeight: number;
  let agentsHeight: number;
  let sideHeight = 0;
  if (height < 2 * floor) {
    // Room for one box: the one the keys work in.
    phasesHeight = onAgents ? 0 : height;
    agentsHeight = onAgents ? height : 0;
  } else if (wide) {
    // Two spare rows, so that a phase that is added moves nothing.
    phasesHeight = Math.min(
      listHeight(phases.length) + 2,
      Math.max(floor, Math.floor(height / 2)),
    );
    agentsHeight = height - phasesHeight;
    sideHeight = height;
  } else {
    // What waits for the user keeps its rows before a list has more than one.
    const need = Math.max(floor, Math.min(waiting, 6) + 2);
    // What the last key came to has a row in the box the keys are in.
    const said = view.note === undefined ? 0 : 1;
    const wants = [
      listHeight(phases.length, onAgents ? 0 : said),
      listHeight(agents.length, onAgents ? said : 0),
    ];
    if (height >= 2 * floor + need) {
      let spare = height - 2 * floor - need;
      const [more, most] = wants.map((want) => {
        const given = Math.min(spare, Math.max(0, want - floor));
        spare -= given;
        return floor + given;
      });
      phasesHeight = more ?? floor;
      agentsHeight = most ?? floor;
      sideHeight = need + spare;
    } else {
      phasesHeight = Math.min(wants[0] ?? floor, height - floor);
      agentsHeight = height - phasesHeight;
    }
  }
  // What the last key came to needs a second row in the box the keys are
  // in: taken from a box that has more than its one, where one has.
  if (
    view.note !== undefined &&
    (onAgents ? agentsHeight : phasesHeight) === floor
  ) {
    if ((onAgents ? phasesHeight : agentsHeight) > floor) {
      phasesHeight += onAgents ? -1 : 1;
      agentsHeight += onAgents ? 1 : -1;
    } else if (!wide && sideHeight > floor) {
      sideHeight -= 1;
      if (onAgents) agentsHeight += 1;
      else phasesHeight += 1;
    }
  }
  const ink = accent(theme);
  // What the last key came to, on the last row of the box that has the keys.
  const noted = view.note === undefined ? undefined : [line(view.note)];
  const phaseBox = listBox(
    phases.length
      ? `${title} · phases · ${phasesDone(objective)}`
      : `${title} · phases`,
    phaseRows(objective, theme, true, left - 6),
    theme,
    {
      width: left,
      height: phasesHeight,
      accent: ink,
      focused: !onAgents,
      cursor: phases.findIndex((phase) => phase.id === view.selectedItem),
      empty: shown.planned ? "No phases." : "No plan yet · /obj start plans it",
      ...(noted && !onAgents ? { aside: noted } : {}),
    },
  );
  const running = agents.filter(
    (agent) => liveness(agent, objective) === "running",
  ).length;
  const agentBox = listBox(
    // Alone on the screen, it says whose they are: the keys act on that objective too.
    `${phasesHeight === 0 ? `${title} · agents` : "Agents"} · ${running === 0 ? "none" : running} running`,
    agentRows(objective, view, theme),
    theme,
    {
      width: left,
      height: agentsHeight,
      accent: ink,
      focused: onAgents,
      cursor: agents.findIndex((agent) => agent.id === view.selectedAgent),
      empty: "No agents yet.",
      ...(noted && onAgents ? { aside: noted } : {}),
    },
  );
  const sideWidth = wide ? width - left : width;
  const inner = Math.max(0, sideWidth - 4);
  const sideBox =
    sideHeight === 0 || sideWidth === 0
      ? []
      : section(
          wordsWithin(title, inner),
          counted(
            // Under the lists every row counts: none is left blank.
            wide ? side : side.filter((row) => row !== ""),
            sideHeight - 2,
            waiting,
            theme,
          ).map((row) => within(row, inner)),
          sideWidth,
          theme,
          { height: sideHeight },
        );
  const lists = [...phaseBox.lines, ...agentBox.lines];
  const item = phasesHeight > 0 ? phases[phaseBox.shown]?.id : undefined;
  const agent = agentsHeight > 0 ? agents[agentBox.shown]?.id : undefined;
  return {
    lines: fill(
      wide ? beside([lists, sideBox], height) : [...lists, ...sideBox],
      width,
      height,
    ),
    ...(item === undefined ? {} : { item }),
    ...(agent === undefined ? {} : { agent }),
    rooms: { items: phaseBox.room, agents: agentBox.room },
    areas: {
      ...(phasesHeight > 0
        ? { items: { x: 0, y: 0, width: left, height: phasesHeight } }
        : {}),
      ...(agentsHeight > 0
        ? {
            agents: {
              x: 0,
              y: phasesHeight,
              width: left,
              height: agentsHeight,
            },
          }
        : {}),
    },
  };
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
 * still read. Exactly the rows and columns of its box.
 */
function renderStatus(
  row: ObjectiveRow | undefined,
  view: PanelView,
  { width, height }: Box,
  theme: Theme,
): string[] {
  if (!row) return section("Nothing is selected", [], width, theme, { height });
  const inner = Math.max(1, width - 4);
  const { read, behind, failed } = view.status ?? {};
  const says = read && !behind ? read.view.says : row.standing.detail;
  const now = (text: string | undefined): Part => {
    const rows = nowRows(row, text, view, inner, theme);
    if (read && !behind)
      rows.push(...aheadRows(read, theme, inner), ...endedRows(read, theme));
    if (failed !== undefined) rows.push(theme.fg("error", line(failed)));
    else if (!read) rows.push(theme.fg("dim", "Reading…"));
    return { rows, least: rows.length, cut: excerpt(rows, "start", theme) };
  };
  const parts = [now(says)];
  /** Where what it does now is among them. */
  let nowAt = 0;
  if (read) {
    const { phases, open, planned, lastReply } = read.view;
    const active = ["active", "blocked", "pending"]
      .map((state) => phases.findIndex((phase) => phase.state === state))
      .find((index) => index >= 0);
    // What waits for the user comes before everything.
    if (open.length) {
      const rows = decisionRows(read, theme).map((text) => `  ${text}`);
      parts.unshift({
        heading: openHeading(read),
        rows,
        least: 2,
        cut: around(rows, 0),
      });
      nowAt = 1;
    }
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
      const rows = phaseRows(read, theme, false, inner - 2).map(
        (text) => `  ${text}`,
      );
      parts.push({
        heading: `Phases · ${phasesDone(read)}`,
        rows,
        least: 3,
        cut: around(rows, active ?? rows.length - 1),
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
      ...(planned ? deliverableRows(read, theme).slice(0, 1) : []),
    ];
    parts.push({ rows, least: rows.length, cut: around(rows, 0) });
    // It is not said twice, where the reply has the room to say all of it.
    if (lastReply && says !== undefined && repliedWith(lastReply.text, says)) {
      parts[nowAt] = now(undefined);
      const { bodies } = placed(parts, height - 2, theme);
      if (!holds(bodies[parts.length - 2] ?? [], says))
        parts[nowAt] = now(says);
    }
  }
  return section(
    wordsWithin(line(row.title), inner),
    placed(parts, height - 2, theme).rows.map((text) => within(text, inner)),
    width,
    theme,
    { height },
  );
}

/** What the keys of the list do, each for the objective the last frame drew selected. */
export interface ListActs {
  goIn(mode: ModeContext): void;
  details(mode: ModeContext): void;
  close(mode: ModeContext): void;
  archive(mode: ModeContext): void;
  config(mode: ModeContext): void;
}

/** The settings are the repository's: the key needs no row. */
const config = (
  hint: boolean,
  run?: (mode: ModeContext) => void,
): KeyGroup => ({
  title: "The repository",
  keys: [
    {
      keys: ["c"],
      does: "the settings: which model does what",
      ...(hint ? { hint: "config" } : {}),
      ...(run ? { run } : {}),
    },
  ],
});

/** What `X` and `A` do, wherever an objective is shown. */
const ends = (
  hosted: boolean,
  on: boolean,
  acts?: Pick<ListActs, "close" | "archive">,
): KeyGroup["keys"] => [
  {
    keys: ["X"],
    does: "close its session here; what still runs there is named first, and nothing is stopped",
    hint: "close session",
    // Only a session that this Pi runs is there to close.
    on: on && hosted,
    ...(acts ? { run: acts.close } : {}),
  },
  {
    keys: ["A"],
    does: "archive it, when all of it has landed",
    hint: "archive",
    on,
    ...(acts ? { run: acts.archive } : {}),
  },
];

/**
 * The keys of the list, for the objective `row` they would act on: none
 * of them is offered without one. `acts` is what the mode does for each.
 */
export function listKeys(
  row: ObjectiveRow | undefined,
  acts?: ListActs,
): KeyGroup[] {
  const on = row !== undefined;
  return [
    {
      title: "An objective",
      keys: [
        {
          keys: ["enter"],
          does: "go into its conversation",
          hint: "go in",
          on,
          ...(acts ? { run: acts.goIn } : {}),
        },
        {
          keys: ["v"],
          does: "its details: the phases, the agents and where it lives",
          hint: "details",
          on,
          ...(acts ? { run: acts.details } : {}),
        },
        ...ends(row?.hosted === true, on, acts),
      ],
    },
    config(true, acts?.config),
  ];
}

/** What one objective's screen has for its keys to act on. */
export interface DetailFacts {
  /** The objective, once the frame drew it. */
  view?: ObjectiveView;
  /** The list the keys work in. */
  focus: "items" | "agents";
  /** Whether the frame drew the cursor on a row of that list. */
  row: boolean;
  /** Whether the other list has rows, and a box on screen. */
  other: boolean;
}

export interface DetailActs extends Omit<ListActs, "details"> {
  open(mode: ModeContext): void;
  /** To the other list, forward or back: there are two. */
  tab(mode: ModeContext): void;
}

/** The keys of one objective's screen; see `listKeys`. */
export function detailKeys(facts: DetailFacts, acts?: DetailActs): KeyGroup[] {
  const on = facts.view !== undefined;
  const onAgents = facts.focus === "agents";
  return [
    {
      title: "A phase or an agent",
      keys: [
        {
          keys: ["enter"],
          does: "open it: a phase's steps and checks, an agent's transcript",
          hint: onAgents ? "open the transcript" : "open the phase",
          on: on && facts.row,
          ...(acts ? { run: acts.open } : {}),
        },
        {
          keys: ["tab"],
          does: "the other list",
          hint: onAgents ? "phases" : "agents",
          on: on && facts.other,
          everywhere: true,
          ...(acts ? { run: acts.tab } : {}),
        },
        {
          keys: ["shift+tab"],
          does: "the other list",
          on: on && facts.other,
          everywhere: true,
          ...(acts ? { run: acts.tab } : {}),
        },
      ],
    },
    {
      title: "The objective",
      keys: [
        {
          keys: ["i"],
          does: "go into its conversation",
          hint: "go in",
          on,
          ...(acts ? { run: acts.goIn } : {}),
        },
        ...ends(facts.view?.hosted === true, on, acts),
      ],
    },
    config(false, acts?.config),
  ];
}

export interface TranscriptActs {
  next(mode: ModeContext): void;
  previous(mode: ModeContext): void;
  thinking(mode: ModeContext): void;
  tools(mode: ModeContext): void;
}

/** The keys of an agent's transcript, of which the objective has `agents`. */
export function transcriptKeys(
  agents: number,
  acts?: TranscriptActs,
): KeyGroup[] {
  return [
    {
      title: "The transcript",
      keys: [
        {
          keys: ["tab"],
          does: "the next agent's",
          hint: "next agent",
          on: agents > 1,
          ...(acts ? { run: acts.next } : {}),
        },
        {
          keys: ["shift+tab"],
          does: "the previous agent's",
          on: agents > 1,
          ...(acts ? { run: acts.previous } : {}),
        },
        {
          keys: ["t"],
          does: "show what the agent thinks, or hide it",
          hint: "thinking",
          ...(acts ? { run: acts.thinking } : {}),
        },
        {
          keys: ["ctrl+o"],
          does: "show what the tools printed whole, or short",
          hint: "tools",
          ...(acts ? { run: acts.tools } : {}),
        },
      ],
    },
  ];
}

/** A frame of the overview. */
export interface Overview {
  lines: string[];
  /** The one, by key, whose status is in it with the list. */
  status?: string;
  /**
   * What was drawn with a cursor on it, or as the screen's subject: the
   * objective, and on its own screen the phase and the agent. A key acts
   * on these and on nothing else.
   */
  objective?: string;
  item?: string;
  agent?: string;
  /** How many rows each list has room for: a page of it. */
  rooms: { objectives: number; items: number; agents: number };
  /** Where the lists are, for the wheel. */
  areas: { objectives?: Area; items?: Area; agents?: Area };
}

/** A screen that is one box, with what there is to say and no key but the way out. */
function alone(
  title: string,
  rows: string[],
  out: "close" | "back",
  width: number,
  height: number,
  theme: Theme,
): string[] {
  return screenOf(
    textBox(title, rows, 0, theme, {
      width,
      height: Math.max(0, height - 1),
      accent: accent(theme),
      focused: true,
      counted: false,
    }).lines,
    screenHints([], out, width, theme),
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
): Overview {
  [width, height] = shape(width, height);
  const none = { objectives: 0, items: 0, agents: 0 };
  if (panel === undefined)
    return {
      lines: alone(
        "Objectives",
        view.failed === undefined
          ? [theme.fg("dim", "Reading the objectives…")]
          : view.failedOne
            ? [
                `The objective could not be read: ${line(view.failed)}`,
                "",
                theme.fg("muted", "r reads it again · esc is back at the list"),
              ]
            : [
                `The objectives could not be read: ${line(view.failed)}`,
                "",
                theme.fg("muted", "r reads them again"),
              ],
        view.failed !== undefined && view.failedOne ? "back" : "close",
        width,
        height,
        theme,
      ),
      rooms: none,
      areas: {},
    };
  if (panel.objective !== undefined) {
    const depth = Math.max(0, height - 1);
    const frame = renderObjective(panel.objective, view, width, depth, theme);
    const onAgents = view.focus === "agents";
    // With room for its borders alone, a box names nothing a key could act on.
    const drawn = depth >= 3 && width >= 6;
    const shown = panel.objective.view;
    const facts: DetailFacts = {
      ...(drawn ? { view: shown } : {}),
      focus: onAgents ? "agents" : "items",
      row: (onAgents ? frame.agent : frame.item) !== undefined,
      other:
        (onAgents ? frame.areas.items : frame.areas.agents) !== undefined &&
        (onAgents
          ? shown.phases.length > 0
          : panel.objective.agents.length > 0),
    };
    return {
      lines: screenOf(
        frame.lines,
        // While the list is read again, no key acts and esc leaves.
        view.opening
          ? screenHints([], "close", width, theme)
          : screenHints(detailKeys(facts), "back", width, theme),
        width,
        height,
      ),
      ...(drawn ? { objective: shown.key } : {}),
      ...(frame.item === undefined ? {} : { item: frame.item }),
      ...(frame.agent === undefined ? {} : { agent: frame.agent }),
      rooms: { objectives: 0, ...frame.rooms },
      areas: frame.areas,
    };
  }
  const listed = panel.objectives?.objectives ?? [];
  const needing = listed.filter(({ standing }) => standing.rank === 0).length;
  // What the last key came to has a row of the list's box.
  const { list, status } = boxes(
    panel,
    width,
    height,
    view.note === undefined ? 0 : 1,
  );
  const rows = objectiveRows(listed, list.width - 4, theme);
  const at = listed.findIndex(({ key }) => key === view.selectedObjective);
  // The keys are always the list's, so it always wears the accent.
  const objectives = listBox(
    listed.length
      ? `Objectives · ${listed.length}${needing ? ` · ${theme.fg("warning", `${needing} need${needing === 1 ? "s" : ""} you`)}` : ""}`
      : "Objectives",
    rows,
    theme,
    {
      ...list,
      accent: accent(theme),
      focused: true,
      cursor: at,
      empty: "No objectives yet · /obj new <idea> starts one",
      aside: [
        ...(view.note === undefined ? [] : [line(view.note)]),
        ...unlisted(panel, theme),
      ],
    },
  );
  const row = selectedRow(panel, view);
  const selected = status && renderStatus(row, view, status, theme);
  const on = listed[objectives.shown];
  return {
    lines: screenOf(
      selected && list.width < width
        ? beside([objectives.lines, selected], list.height)
        : [...objectives.lines, ...(selected ?? [])],
      screenHints(view.opening ? [] : listKeys(on), "close", width, theme),
      width,
      height,
    ),
    ...(status && row ? { status: row.key } : {}),
    ...(on ? { objective: on.key } : {}),
    rooms: { ...none, objectives: objectives.room },
    areas: { objectives: { x: 0, y: 0, ...list } },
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
  if (listed === undefined)
    return alone(
      "Transcript",
      panel === undefined && view.failed !== undefined
        ? [
            `The objective could not be read: ${line(view.failed)}`,
            "",
            theme.fg("muted", "r reads it again"),
          ]
        : [theme.fg("dim", "Reading the objective…")],
      "back",
      width,
      height,
      theme,
    );
  const agent = listed.find((entry) => entry.id === view.selectedAgent);
  const live = agent !== undefined && view.live?.agent === agent.id;
  return screenOf(
    section(
      wordsWithin(
        `Transcript${agent ? ` · ${line(agent.name)}` : ""}${live ? " · live" : ""}${view.scrolled ? " · scrolled" : ""}`,
        Math.max(0, width - 4),
      ),
      live
        ? (view.live?.lines ?? [])
        : transcriptRows(view, agent, height - 3, theme),
      width,
      theme,
      {
        height: Math.max(0, height - 1),
        accent: accent(theme),
        focused: true,
      },
    ),
    screenHints(transcriptKeys(listed.length), "back", width, theme),
    width,
    height,
  );
}

/** A phase's steps and checks, a text that scrolls; `rows` are as they were read. */
export function renderPhase(
  title: string,
  rows: readonly string[],
  offset: number,
  width: number,
  height: number,
  theme: Theme,
): { lines: string[]; room: number; offset: number } {
  [width, height] = shape(width, height);
  const frame = textBox(
    line(title),
    rows.map((row) => {
      const text = plainText(row);
      return text.startsWith("✕") ? theme.fg("error", text) : text;
    }),
    offset,
    theme,
    {
      width,
      height: Math.max(0, height - 1),
      accent: accent(theme),
      focused: true,
    },
  );
  return {
    lines: screenOf(
      frame.lines,
      screenHints([], "back", width, theme),
      width,
      height,
    ),
    room: frame.room,
    offset: frame.offset,
  };
}
