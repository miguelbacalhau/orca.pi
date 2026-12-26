import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { beside, fill, screenOf } from "../../core/layout/api.ts";
import {
  type Cell,
  createScreenMode,
  type KeyGroup,
  type ModeContext,
  type ModeDefinition,
  moveCursor,
  runKey,
  type Screen,
  type ScreenStack,
  type Scroll,
  screenHints,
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
import { loadedVersion, versionLine } from "../../session/version/api.ts";
import { visitedAgents } from "../../workflows/orca/api.ts";
import {
  ACCENT,
  box,
  PANE_MIN_HEIGHT,
  paneInk,
  paneTitle,
  ROSTER_MIN_COLUMNS,
  ROSTER_WIDTH,
  type RosterRow,
  renderNone,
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

/** One tiled agent's view and the lease that keeps its agent retained. */
interface Pane {
  view: TranscriptView;
  release: () => void;
  /** Where the last frame drew it, borders included. */
  area: { x: number; y: number; width: number; height: number };
}

/** The box the keys work in: the roster, or an agent's pane. */
type Region = "roster" | "panes";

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
 *
 * The keys work in one box: the roster, where they move its cursor, or a
 * pane, where they scroll its transcript. The roster is beside the panes
 * from `ROSTER_MIN_COLUMNS` columns; under that there is none, and so no
 * cursor that a key could move or act on unseen.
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
  /** The agent whose pane has the keys, while a pane has them. */
  let focus: string | undefined;
  /** The roster's row. Undefined is the first. */
  let cursor: string | undefined;
  /** Undefined until a frame says which boxes there are. */
  let region: Region | undefined;
  let zoomed = false;
  /** `R` took the roster off. */
  let rosterOff = false;
  let toolsExpanded = false;
  let hideThinking = true;
  let tiling: Tiling | undefined;
  /**
   * What the last frame drew: the box its keys were for, the agent they
   * act on there, when it had a row or a pane with room, and the boxes
   * `tab` goes through. A key acts on that and on nothing else.
   */
  let drawn:
    | {
        region: Region;
        id: string | undefined;
        roster: { width: number; height: number; room: number } | undefined;
        zoomed: boolean;
        shown: readonly string[];
        /** How many transcripts have a pane. */
        tiled: number;
        /** The agent whose transcript has all the room there is, if one has. */
        sole?: string;
        offered: boolean;
      }
    | undefined;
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
    rosterOff = false;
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

  const paneAt = ({ x, y }: Cell): Pane | undefined =>
    [...panes.values()].find(
      ({ area }) =>
        x >= area.x &&
        x < area.x + area.width &&
        y >= area.y &&
        y < area.y + area.height,
    );

  /** Moves the roster's cursor, which stops at the ends. */
  const moveRoster = (by: Scroll): void => {
    const ids = present().map((agent) => agent.id);
    cursor = moveCursor(ids, cursor ?? ids[0], by, drawn?.roster?.room ?? 1);
  };

  /**
   * Scrolls the box at `at`, or without one the box the keys work in: the
   * roster's cursor moves, a pane's transcript scrolls. Only a box that the
   * last frame drew.
   */
  const scroll = (by: Scroll, at?: Cell): void => {
    if (drawn === undefined) return;
    if (at) {
      const roster = drawn.roster;
      if (roster && at.x < roster.width && at.y < roster.height) moveRoster(by);
      else {
        const pane = paneAt(at);
        if (pane) scrollView(pane.view, by, pane.area.height - 2);
      }
    } else if (drawn.region !== region) {
      // The focus went to a box that no frame has shown focused yet.
    } else if (drawn.region === "roster") {
      if (drawn.roster) moveRoster(by);
    } else if (drawn.id !== undefined && drawn.id === focus) {
      const pane = panes.get(focus);
      if (pane) scrollView(pane.view, by, pane.area.height - 2);
    }
    visit?.requestRender();
  };

  /** The agent the last frame drew as the one the keys are for, while it still is. */
  const subject = (): LiveAgent | undefined => {
    if (drawn === undefined || drawn.id === undefined) return undefined;
    if (drawn.region !== region) return undefined;
    const agents = present();
    const id = region === "roster" ? (cursor ?? agents[0]?.id) : focus;
    if (id !== drawn.id) return undefined;
    return agents.find((agent) => agent.id === id);
  };

  /** Whether the roster is on screen: always while no agent has a pane. */
  const rosterShown = (width: number, shown: number): boolean =>
    shown === 0 || (width >= ROSTER_MIN_COLUMNS && !rosterOff);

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

  /** Moves the keys to the next or the previous box: the roster, then each agent that has a pane or would. */
  const nextBox = (delta: 1 | -1): void => {
    if (drawn === undefined) return;
    const stops: (string | undefined)[] = [
      // One agent has the room of all: tab goes through the agents alone.
      ...(drawn.roster && !drawn.zoomed ? [undefined] : []),
      ...drawn.shown,
    ];
    if (stops.length < 2) return;
    const at = stops.indexOf(drawn.region === "roster" ? undefined : focus);
    const next = stops[(Math.max(0, at) + delta + stops.length) % stops.length];
    if (next === undefined) {
      region = "roster";
      focus = undefined;
    } else {
      region = "panes";
      focus = next;
    }
  };

  /**
   * The keys of the screen, for what the last frame drew: each is offered
   * only where it does something for the agent the keys are for.
   */
  const keys = (): KeyGroup[] => {
    const agent = subject();
    const inRoster = drawn?.region === "roster";
    const stops =
      (drawn?.shown.length ?? 0) + (drawn?.roster && !drawn.zoomed ? 1 : 0);
    const toggle = drawn?.offered === true;
    const anyPane = (drawn?.shown.length ?? 0) > 0;
    return [
      {
        title: "An agent",
        keys: [
          {
            keys: ["enter"],
            does: "give its transcript the room of them all; esc is back at all of them",
            hint: "zoom",
            // Not where its transcript has that room already.
            on:
              agent !== undefined &&
              (inRoster
                ? drawn?.sole !== agent.id
                : !drawn?.zoomed && (drawn?.tiled ?? 0) > 1),
            run: () => {
              if (agent === undefined) return;
              // Only one that has no pane is given one to keep: zooming
              // holds no other past its end.
              if (!isShown(agent)) show(agent.id);
              focus = agent.id;
              region = "panes";
              zoomed = true;
            },
          },
          {
            keys: ["space"],
            does: "hide its transcript, or show it again",
            hint: agent && !isShown(agent) ? "show" : "hide",
            on: agent !== undefined,
            run: () => {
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
            },
          },
          {
            keys: ["x"],
            does: "take one that ended off the list",
            hint: "dismiss",
            on: agent !== undefined && agent.status !== "running",
            run: () => {
              if (agent === undefined || agent.status === "running") return;
              const ids = present().map((entry) => entry.id);
              const at = ids.indexOf(agent.id);
              source.dismiss(agent.id);
              hidden.delete(agent.id);
              revealed.delete(agent.id);
              // The cursor stays in place: on the one that came after, or the last.
              if ((cursor ?? ids[0]) === agent.id)
                cursor = ids[at + 1] ?? ids[at - 1];
              if (focus === agent.id) {
                focus = undefined;
                zoomed = false;
              }
            },
          },
        ],
      },
      {
        title: "The screen",
        keys: [
          {
            keys: ["tab"],
            does: "the next box: the list, then each transcript; with one agent zoomed, the next agent",
            hint: drawn?.zoomed ? "next agent" : "next box",
            on: stops > 1,
            everywhere: !drawn?.zoomed,
            run: () => nextBox(1),
          },
          {
            keys: ["shift+tab"],
            does: "the previous box, or agent",
            on: stops > 1,
            everywhere: true,
            run: () => nextBox(-1),
          },
          {
            keys: ["t"],
            does: "show what the agents think, or hide it",
            hint: "thinking",
            on: anyPane,
            run: () => {
              hideThinking = !hideThinking;
              for (const pane of panes.values())
                pane.view.setHideThinking(hideThinking);
            },
          },
          {
            keys: ["ctrl+o"],
            does: "show what the tools printed whole, or short",
            hint: "tools",
            on: anyPane,
            run: () => {
              toolsExpanded = !toolsExpanded;
              for (const pane of panes.values())
                pane.view.setToolsExpanded(toolsExpanded);
            },
          },
          {
            keys: ["R"],
            does: "take the list of agents off the screen, or put it back",
            hint: "list on/off",
            on: toggle,
            run: () => {
              rosterOff = !rosterOff;
            },
          },
        ],
      },
    ];
  };

  function handleInput(data: string, mode: ModeContext): void {
    if (matchesKey(data, "ctrl+c")) {
      // Pi's abort and exit stay reachable from inside the screen.
      mode.passthrough(data);
      return;
    }
    const by = scrollKey(data);
    if (by) scroll(by);
    // The agents are read as they are for every frame: `r` asks for one.
    else if (
      data !== "r" &&
      !runKey(keys(), data, mode, definition.screens.offered)
    )
      return;
    mode.requestRender();
  }

  function render(width: number, height: number, theme: Theme): string[] {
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
      region = undefined;
      zoomed = false;
      closePanes();
      return screenOf(
        renderNone(
          source === hub
            ? [
                "No agents in this session.",
                "An objective's own are in its details: o, then v on the objective.",
              ]
            : [
                "No agents since this objective was opened.",
                "Earlier ones are in its details: o, then v on the objective.",
              ],
          width,
          Math.max(0, height - 1),
          theme,
        ),
        screenHints(keys(), "close", width, theme),
        width,
        height,
      );
    }

    // The last row says which keys there are.
    const depth = Math.max(0, height - 1);
    let shown = shownOf(agents);
    if (shown.length === 0) zoomed = false;
    const withRoster = rosterShown(width, shown.length);
    // The keys work in a box that is there: the roster first, as it opens.
    if (!withRoster || zoomed) region = "panes";
    else if (shown.length === 0 || region === undefined) region = "roster";
    if (region === "roster") focus = undefined;
    else if (focus === undefined || !shown.includes(focus)) {
      focus = shown[0];
      // Its pane is kept from now on, however it ends.
      shown = shownOf(agents);
    }
    // With no pane the roster has the screen.
    const rosterWidth = !withRoster
      ? 0
      : shown.length === 0
        ? width
        : Math.min(ROSTER_WIDTH, width);
    const area = width - rosterWidth;
    tiling = tile(shown, focus, zoomed, area, depth);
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
        ? undefined
        : renderRoster(
            rows,
            cursor ?? agents[0]?.id,
            region === "roster",
            rosterWidth,
            depth,
            theme,
            now,
          );

    /** The agent whose pane was drawn with room for its transcript. */
    let inPane: string | undefined;
    const body: string[] = [];
    if (shown.length > 0) {
      const byId = new Map(agents.map((agent) => [agent.id, agent]));
      const widths = split(area, tiling.cols);
      const heights = split(depth, tiling.rows);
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
          const roomy = paneWidth > 2 && paneHeight > 2;
          // A failure whose transcript is before the user is one they know
          // of: not one whose pane has room for its borders alone.
          if (agent.status === "failed" && !agent.acknowledged && roomy)
            source.acknowledge?.(agent.id);
          const focused = agent.id === focus && region === "panes";
          if (focused && roomy) inPane = agent.id;
          const [name, parts] = paneTitle(agent, now, pane.view.following);
          return box(
            name,
            lines,
            paneWidth,
            paneHeight,
            theme,
            focused,
            parts,
            paneInk(agent),
          );
        });
        body.push(...beside(blocks, paneHeight));
      });
    }
    drawn = {
      region,
      id:
        region === "roster"
          ? roster && roster.shown >= 0
            ? agents[roster.shown]?.id
            : undefined
          : inPane,
      roster: roster
        ? { width: rosterWidth, height: depth, room: roster.room }
        : undefined,
      zoomed,
      shown,
      tiled: tiling.tiled.length,
      ...(tiling.tiled.length === 1 && tiling.tiled[0] !== undefined
        ? { sole: tiling.tiled[0] }
        : {}),
      // Under the width that has a roster, no key brings one.
      offered: width >= ROSTER_MIN_COLUMNS && shown.length > 0,
    };
    return screenOf(
      beside([roster?.lines ?? [], body], depth),
      screenHints(keys(), zoomed ? "back" : "close", width, theme),
      width,
      height,
    );
  }

  const root = (): Screen => ({
    // One step back: from one agent on the whole screen to all of them.
    onEscape(mode) {
      if (!zoomed) return false;
      zoomed = false;
      mode.requestRender();
      return true;
    },
    onCover() {
      drawn = undefined;
    },
    keys,
    handleInput,
    scroll,
    render,
  });

  const definition = createScreenMode({
    name: "agents",
    entryKey: "a",
    inRoom: true,
    color: ACCENT,
    title: "Agents",
    about: () => {
      const version = loadedVersion();
      return version ? versionLine(version) : undefined;
    },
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
