import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { fill } from "../../core/layout/api.ts";
import {
  createScreenMode,
  type ModeContext,
  type ModeDefinition,
  type Screen,
  type ScreenStack,
} from "../../core/modal/api.ts";
import {
  createTranscriptView,
  dismissLiveAgent,
  type LiveAgent,
  liveAgents,
  retainLiveAgent,
  subscribeLiveAgents,
  type TranscriptView,
} from "../../core/subagents/api.ts";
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

export {
  agentLabel,
  compact,
  elapsed,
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

/** The spawning session's id; a context without a session manager has none. */
export function sessionIdOf(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager?.getSessionId() ?? "";
  } catch {
    return "";
  }
}

/**
 * Where the mode reads agents from: the live registry of `core/subagents`,
 * which is already anchored across reloads, so no per-session host is
 * needed. Tests hand in their own.
 */
export interface AgentsSource {
  liveAgents(sessionId: string): readonly LiveAgent[];
  subscribe(sessionId: string, listener: () => void): () => void;
  retain(id: string): () => void;
  dismiss(id: string): void;
}

export const liveSource: AgentsSource = {
  liveAgents,
  subscribe: subscribeLiveAgents,
  retain: retainLiveAgent,
  dismiss: dismissLiveAgent,
};

/** One tiled agent's view and the lease that keeps its agent retained. */
interface Pane {
  view: TranscriptView;
  release: () => void;
  /** The body rows the last frame gave it, for half-page scrolls. */
  height: number;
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
 * `core/subagents` keeps.
 */
export function createAgentsMode(
  source: AgentsSource = liveSource,
): ModeDefinition & {
  screens: ScreenStack;
  reset(): void;
} {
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

  /** The agent a roster or pane key targets. */
  const target = (): string | undefined =>
    region === "roster" ? cursor : (focus ?? activePane());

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
        height: PANE_MIN_HEIGHT,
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
    if (data === "j" || matchesKey(data, "down")) {
      cursor = step(ids, cursor, 1);
      region = cursor === undefined ? region : "roster";
    } else if (data === "k" || matchesKey(data, "up")) {
      cursor = step(ids, cursor, -1);
      region = cursor === undefined ? region : "roster";
    } else if (data === " ") {
      const id = target();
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
      focus = step(shown, focus, matchesKey(data, "tab") ? 1 : -1);
      region = focus === undefined ? region : "panes";
    } else if (matchesKey(data, "enter")) {
      if (region === "roster" && cursor !== undefined) {
        show(cursor);
        focus = cursor;
        zoomed = true;
        region = "panes";
      } else if (focus !== undefined) {
        zoomed = !zoomed;
      } else if (shown[0] !== undefined) {
        focus = activePane() ?? shown[0];
        zoomed = true;
        region = "panes";
      }
    } else if (matchesKey(data, "ctrl+u") || matchesKey(data, "ctrl+d")) {
      const id = activePane();
      const pane = id === undefined ? undefined : panes.get(id);
      if (pane === undefined) return;
      const half = Math.max(1, Math.floor(pane.height / 2));
      pane.view.scrollBy(matchesKey(data, "ctrl+u") ? -half : half);
    } else if (data === "G") {
      const id = activePane();
      if (id !== undefined) panes.get(id)?.view.follow();
    } else if (matchesKey(data, "ctrl+o")) {
      toolsExpanded = !toolsExpanded;
      for (const pane of panes.values())
        pane.view.setToolsExpanded(toolsExpanded);
    } else if (data === "t") {
      hideThinking = !hideThinking;
      for (const pane of panes.values())
        pane.view.setHideThinking(hideThinking);
    } else if (data === "x") {
      const id = target();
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
      closePanes();
      return centred(["no subagents in this session"], width, height, theme);
    }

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
            ? "all agents hidden — space to show"
            : "no subagents running — enter on one to open it",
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
        const blocks = widths.map((paneWidth, col) => {
          const agent = byId.get(
            tiling?.tiled[row * widths.length + col] ?? "",
          );
          if (agent === undefined) return fill([], paneWidth, paneHeight);
          const pane = openPane(agent);
          pane.height = Math.max(1, paneHeight - 2);
          const lines = pane.view.render(paneWidth - 2, paneHeight - 2, theme);
          return box(
            paneTitle(agent, now, pane.view.following),
            lines,
            paneWidth,
            paneHeight,
            theme,
            agent.id === focus && region === "panes",
          );
        });
        body.push(...beside(blocks, paneHeight));
      });
    }
    return beside([roster, body], height);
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
    render,
  });

  const definition = createScreenMode({
    name: "agents",
    entryKey: "a",
    color: ACCENT,
    root,
    onEnter(mode) {
      leave();
      visit = mode;
      sessionId = sessionIdOf(mode.ctx);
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
