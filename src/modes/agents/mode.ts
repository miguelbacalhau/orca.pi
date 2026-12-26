import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { fill, hints } from "../../core/layout/api.ts";
import {
  type Cell,
  createScreenMode,
  type ModeContext,
  type ModeDefinition,
  PAGE_HINT,
  SCROLL_HINT,
  type Screen,
  type ScreenStack,
  type Scroll,
  scrollKey,
  scrollView,
} from "../../core/modal/api.ts";
import { takeSelection } from "../../core/notifications/api.ts";
import {
  createTranscriptView,
  type LiveAgent,
  type TranscriptView,
} from "../../core/subagents/api.ts";
import {
  type AgentsSource,
  liveSource,
  sessionIdOf,
} from "../../session/agents/api.ts";
import { visitedAgents } from "../../workflows/orca/api.ts";
import {
  ACCENT,
  beside,
  box,
  centred,
  PANE_MIN_HEIGHT,
  paneTitle,
  ROSTER_MIN_COLUMNS,
  ROSTER_WIDTH,
  type RosterRow,
  renderRoster,
  rosterOrder,
  split,
  type Tiling,
  tile,
} from "./panel.ts";

export { elapsed } from "../../session/agents/api.ts";
export {
  agentLabel,
  PANE_MIN_HEIGHT,
  PANE_MIN_WIDTH,
  paneTitle,
  rosterOrder,
  split,
  type Tiling,
  tile,
} from "./panel.ts";

/** How often a running agent's spinner and clock move with nothing streaming. */
export const TICK_MS = 200;

/** The keys while one pane has the screen, and while they move the roster. */
const PANE_HINT = `${SCROLL_HINT} · tab next · ctrl+o tools · t think · esc back`;
const LIST_HINT = `${PAGE_HINT} · j/k list · tab pane · ctrl+o tools · t think · enter zoom · space hide · x dismiss · r roster`;

/** One tiled agent's view and the lease that keeps its agent retained. */
interface Pane {
  view: TranscriptView;
  release: () => void;
  /** Where the last frame drew it, borders included. */
  area: { x: number; y: number; width: number; height: number };
}

/**
 * The `agents` mode: entered with `a` from normal mode, it tiles the live
 * transcripts of every subagent this session is running, each drawn with
 * pi's chat components, beside a roster of them. The roster lists every
 * agent the registry still holds, settled ones included. Running agents and
 * genuine failures get a pane; a completed or cancelled agent gives its pane
 * up as it settles, unless it holds the focus, and stays in the roster to be
 * opened again. Agents can be hidden and shown one by one; both choices are
 * remembered across visits and dropped with the session. Nothing here
 * spawns, kills, or reads a file: it only watches the live registry
 * `core/subagents` keeps or, inside an objective, that objective's agents.
 */
export function createAgentsMode(
  hub: AgentsSource = liveSource,
  visited: () => AgentsSource | undefined = visitedAgents,
): ModeDefinition & {
  screens: ScreenStack;
  reset(): void;
} {
  /** Where the agents are read from, decided when the mode is entered. */
  let source = hub;
  /** Agents the user hid, though running or failed. */
  const hidden = new Set<string>();
  /** Settled agents the user opened again. */
  const revealed = new Set<string>();
  const panes = new Map<string, Pane>();
  let sessionId = "";
  let focus: string | undefined;
  let cursor: string | undefined;
  /** Which of the two cursors keys act on: the roster's or the panes'. */
  let region: "roster" | "panes" | undefined;
  let zoomed = false;
  /** Undefined follows the width; `r` pins it either way. */
  let rosterPinned: boolean | undefined;
  let toolsExpanded = false;
  let hideThinking = true;
  let lastWidth = 0;
  let tiling: Tiling | undefined;
  /**
   * What the last frame drew: the agent its keys were for, in which region,
   * and the agents that had a pane. A key acts on that and on nothing
   * else: not on a roster row no frame showed the cursor on.
   */
  let drawn: { region: typeof region; id: string | undefined } | undefined;
  let visit: ModeContext | undefined;
  let unsubscribe: (() => void) | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;

  /** Drops every pane: its components go, and its lease is released. */
  const closePanes = (keep: ReadonlySet<string> = new Set()): void => {
    for (const [id, pane] of panes) {
      if (keep.has(id)) continue;
      pane.view.dispose();
      pane.release();
      panes.delete(id);
    }
  };

  const leave = (): void => {
    unsubscribe?.();
    unsubscribe = undefined;
    if (ticker !== undefined) clearInterval(ticker);
    ticker = undefined;
    closePanes();
    visit = undefined;
    focus = undefined;
    cursor = undefined;
    region = undefined;
    zoomed = false;
    tiling = undefined;
    drawn = undefined;
  };

  // Also called by session_start: the registered definition outlives the
  // session, and a new session starts with nothing hidden.
  const reset = (): void => {
    leave();
    hidden.clear();
    revealed.clear();
    rosterPinned = undefined;
    toolsExpanded = false;
    hideThinking = true;
  };

  /** The agents in the roster: every one the registry still holds. */
  const present = (): LiveAgent[] => rosterOrder(source.liveAgents(sessionId));

  /**
   * Whether an agent gets a pane: a running one or a failure unless hidden,
   * a settled one once opened again, and the focused one however it ended.
   */
  const isShown = (agent: LiveAgent): boolean =>
    revealed.has(agent.id) ||
    (!hidden.has(agent.id) &&
      (agent.status === "running" ||
        agent.status === "failed" ||
        agent.id === focus));

  const show = (id: string): void => {
    hidden.delete(id);
    revealed.add(id);
  };

  const shownOf = (agents: readonly LiveAgent[]) =>
    agents.filter(isShown).map((agent) => agent.id);

  /** The pane keys act on: the focused one, or the only one. */
  const activePane = (): string | undefined => {
    if (focus !== undefined && panes.has(focus)) return focus;
    const only = tiling?.tiled.length === 1 ? tiling.tiled[0] : undefined;
    return only !== undefined && panes.has(only) ? only : undefined;
  };

  /** Whether one pane has the screen, and with it the keys that move the roster. */
  const filled = (): boolean =>
    zoomed || (tiling?.tiled.length === 1 && !rosterVisible(lastWidth, 1));

  const paneAt = ({ x, y }: Cell): Pane | undefined =>
    [...panes.values()].find(
      ({ area }) =>
        x >= area.x &&
        x < area.x + area.width &&
        y >= area.y &&
        y < area.y + area.height,
    );

  /** Scrolls the pane at `at`; without one the active pane, else the first, which gets the focus. */
  const scroll = (by: Scroll, at?: Cell): void => {
    if (!at && focus === undefined && activePane() === undefined) {
      focus = tiling?.tiled[0];
      region = focus === undefined ? region : "panes";
    }
    const pane = at ? paneAt(at) : panes.get(activePane() ?? "");
    if (pane) scrollView(pane.view, by, pane.area.height - 2);
  };

  /** The agent a roster or pane key targets. */
  const target = (): string | undefined =>
    region === "roster" ? cursor : (focus ?? activePane());

  /** That agent, if the last frame drew it as the one the keys are for. */
  const subject = (): string | undefined => {
    const id = target();
    return id !== undefined && drawn?.region === region && drawn?.id === id
      ? id
      : undefined;
  };

  const step = (
    ids: readonly string[],
    current: string | undefined,
    delta: 1 | -1,
  ): string | undefined => {
    if (ids.length === 0) return undefined;
    const index = current === undefined ? -1 : ids.indexOf(current);
    if (index < 0) return delta > 0 ? ids[0] : ids.at(-1);
    return ids[(index + delta + ids.length) % ids.length];
  };

  const rosterVisible = (width: number, shown: number): boolean =>
    shown === 0 || (rosterPinned ?? width >= ROSTER_MIN_COLUMNS);

  const openPane = (agent: LiveAgent): Pane => {
    let pane = panes.get(agent.id);
    if (pane === undefined) {
      pane = {
        view: createTranscriptView(agent, {
          requestRender: () => visit?.requestRender(),
          toolsExpanded,
          hideThinking,
        }),
        release: source.retain(agent.id),
        area: { x: 0, y: 0, width: 0, height: PANE_MIN_HEIGHT },
      };
      panes.set(agent.id, pane);
    }
    return pane;
  };

  function handleInput(data: string, mode: ModeContext): void {
    if (matchesKey(data, "ctrl+c")) {
      // Pi's abort and exit stay reachable from inside the screen.
      mode.passthrough(data);
      return;
    }
    const agents = present();
    const ids = agents.map((agent) => agent.id);
    const shown = shownOf(agents);
    const by = scrollKey(data);
    if (typeof by === "object" && "rows" in by && !filled()) {
      cursor = step(ids, cursor, by.rows > 0 ? 1 : -1);
      region = cursor === undefined ? region : "roster";
    } else if (by) {
      scroll(by);
    } else if (data === " ") {
      const id = subject();
      const agent = agents.find((entry) => entry.id === id);
      if (agent === undefined) return;
      if (!isShown(agent)) show(agent.id);
      else {
        hidden.add(agent.id);
        revealed.delete(agent.id);
        if (focus === agent.id) {
          focus = undefined;
          zoomed = false;
        }
      }
    } else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      focus = step(
        shown,
        focus ?? activePane(),
        matchesKey(data, "tab") ? 1 : -1,
      );
      region = focus === undefined ? region : "panes";
    } else if (matchesKey(data, "enter")) {
      if (region === "roster") {
        if (cursor === undefined || subject() !== cursor) return;
        show(cursor);
        focus = cursor;
        zoomed = true;
        region = "panes";
      } else if (focus !== undefined) {
        if (subject() !== focus) return;
        zoomed = !zoomed;
      } else if (shown[0] !== undefined) {
        // The first pane, as the last frame had it.
        const first = activePane() ?? tiling?.tiled[0];
        if (first === undefined || !panes.has(first)) return;
        focus = first;
        zoomed = true;
        region = "panes";
      }
    } else if (matchesKey(data, "ctrl+o")) {
      toolsExpanded = !toolsExpanded;
      for (const pane of panes.values())
        pane.view.setToolsExpanded(toolsExpanded);
    } else if (data === "t") {
      hideThinking = !hideThinking;
      for (const pane of panes.values())
        pane.view.setHideThinking(hideThinking);
    } else if (data === "x") {
      const id = subject();
      const agent = agents.find((entry) => entry.id === id);
      if (agent === undefined || agent.status === "running") return;
      source.dismiss(agent.id);
      hidden.delete(agent.id);
      revealed.delete(agent.id);
      if (cursor === agent.id) cursor = step(ids, cursor, 1);
      if (cursor === agent.id) cursor = undefined;
      if (focus === agent.id) {
        focus = undefined;
        zoomed = false;
      }
    } else if (data === "r") {
      rosterPinned = !rosterVisible(lastWidth, shown.length);
    } else {
      return;
    }
    mode.requestRender();
  }

  function render(width: number, height: number, theme: Theme): string[] {
    lastWidth = width;
    const now = Date.now();
    let agents = present();
    // A focus whose agent was dismissed or evicted is gone; so is its zoom.
    if (focus !== undefined && !agents.some((agent) => agent.id === focus)) {
      focus = undefined;
      zoomed = false;
      agents = present();
    }
    if (cursor !== undefined && !agents.some((agent) => agent.id === cursor))
      cursor = undefined;
    if (focus !== undefined && hidden.has(focus)) {
      focus = undefined;
      zoomed = false;
    }

    if (agents.length === 0) {
      tiling = undefined;
      drawn = undefined;
      closePanes();
      return centred(
        source === hub
          ? [
              "(no subagents in this session)",
              "(an objective's are in its details: o)",
            ]
          : [
              "(no subagents since this objective was opened)",
              "(earlier ones are in its details: o)",
            ],
        width,
        height,
        theme,
      );
    }

    // The last row says which keys there are.
    height = Math.max(0, height - 1);
    const shown = shownOf(agents);
    const rosterWidth = rosterVisible(width, shown.length)
      ? Math.min(ROSTER_WIDTH, width)
      : 0;
    const area = width - rosterWidth;
    tiling = tile(shown, focus, zoomed, area, height);
    const tiled = new Set(tiling.tiled);
    closePanes(tiled);

    const overflow = new Set(tiling.overflow);
    const rows: RosterRow[] = agents.map((agent) => ({
      agent,
      mark: !isShown(agent)
        ? "hidden"
        : overflow.has(agent.id) && tiling?.kind === "tiles"
          ? "overflow"
          : "shown",
    }));
    const roster =
      rosterWidth === 0
        ? []
        : renderRoster(
            rows,
            cursor,
            region === "roster",
            rosterWidth,
            height,
            theme,
          );

    let body: string[];
    if (shown.length === 0) {
      const anyHidden = agents.some((agent) => hidden.has(agent.id));
      body = centred(
        [
          anyHidden
            ? "(all agents hidden · space to show)"
            : "(no subagents running · enter on one to open it)",
        ],
        area,
        height,
        theme,
      );
    } else {
      const byId = new Map(agents.map((agent) => [agent.id, agent]));
      const widths = split(area, tiling.cols);
      const heights = split(height, tiling.rows);
      body = [];
      heights.forEach((paneHeight, row) => {
        let x = rosterWidth;
        const y = body.length;
        const blocks = widths.map((paneWidth, col) => {
          const area = { x, y, width: paneWidth, height: paneHeight };
          x += paneWidth;
          const agent = byId.get(
            tiling?.tiled[row * widths.length + col] ?? "",
          );
          if (agent === undefined) return fill([], paneWidth, paneHeight);
          const pane = openPane(agent);
          pane.area = area;
          const lines = pane.view.render(paneWidth - 2, paneHeight - 2, theme);
          // A failure whose transcript is before the user is one they know
          // of: not one whose pane has room for its borders alone.
          if (
            agent.status === "failed" &&
            !agent.acknowledged &&
            paneWidth > 2 &&
            paneHeight > 2
          )
            source.acknowledge?.(agent.id);
          const [name, detail] = paneTitle(agent, now, pane.view.following);
          return box(
            name,
            lines,
            paneWidth,
            paneHeight,
            theme,
            agent.id === focus && region === "panes",
            detail,
          );
        });
        body.push(...beside(blocks, paneHeight));
      });
    }
    // A roster row is on screen with the roster, since its window is around
    // the cursor; a pane's agent when it has a pane.
    const id = target();
    drawn = {
      region,
      id:
        id === undefined
          ? undefined
          : region === "roster"
            ? roster.length > 2 && rosterWidth > 2
              ? id
              : undefined
            : tiled.has(id) && panes.has(id)
              ? id
              : undefined,
    };
    return [
      ...beside([roster, body], height),
      hints(filled() ? PANE_HINT : LIST_HINT, width, theme),
    ];
  }

  const root = (): Screen => ({
    onEscape(mode) {
      if (zoomed) {
        zoomed = false;
      } else if (focus !== undefined || cursor !== undefined) {
        focus = undefined;
        cursor = undefined;
        region = undefined;
      } else {
        return false;
      }
      mode.requestRender();
      return true;
    },
    handleInput,
    scroll,
    render,
  });

  const definition = createScreenMode({
    name: "agents",
    entryKey: "a",
    inRoom: true,
    color: ACCENT,
    root,
    onEnter(mode) {
      leave();
      visit = mode;
      sessionId = sessionIdOf(mode.ctx) ?? "";
      // A notification that was opened here has the focus, and a pane. In a
      // room it is of the hub's agents, which the mode shows for that once.
      const wanted = takeSelection("agents");
      const has = (from: AgentsSource): boolean =>
        from.liveAgents(sessionId).some((agent) => agent.id === wanted);
      source = wanted !== undefined && has(hub) ? hub : (visited() ?? hub);
      if (wanted !== undefined && has(source)) {
        show(wanted);
        focus = wanted;
        cursor = wanted;
        region = "panes";
      }
      unsubscribe = source.subscribe(sessionId, () => mode.requestRender());
      // Spinners and clocks move even while nothing streams.
      ticker = setInterval(() => {
        if (
          source
            .liveAgents(sessionId)
            .some((agent) => agent.status === "running")
        )
          mode.requestRender();
      }, TICK_MS);
      ticker.unref?.();
    },
    onExit: leave,
  });
  return Object.assign(definition, { reset });
}
