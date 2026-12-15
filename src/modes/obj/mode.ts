import { stripVTControlCharacters } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  createScreenMode,
  type ModeContext,
  type ModeDefinition,
  type Screen,
  type ScreenStack,
} from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import {
  createTranscriptView,
  type LiveAgent,
  type LiveListener,
  liveAgent,
  type RecordingSummary,
  type ReplayedSession,
  replayRecording,
  retainLiveAgent,
  subscribeLiveAgents,
  type TokenUsage,
  type TranscriptSource,
  type TranscriptView,
  type TranscriptViewOptions,
} from "../../core/subagents/api.ts";
import { locateRepo } from "../../core/worktree/api.ts";
import { logRoot } from "../../session/agents/api.ts";
import {
  loadedObjective,
  type ObjectiveListing,
  type ObjectiveView,
  objectiveListing,
  objectiveSignal,
  objectiveView,
  phaseDetails,
  recordedAgents,
  repository,
} from "../../workflows/orca/api.ts";
import {
  ACCENT,
  executorState,
  type Focus,
  listValues,
  OBJECTIVE_ROW,
  orderedAgents,
  type PanelView,
  renderOverview,
  renderTranscript,
} from "./panel.ts";

export { elapsed } from "../../session/agents/api.ts";
export {
  executorState,
  type Focus,
  type Liveness,
  listValues,
  liveness,
  OBJECTIVE_ROW,
  orderedAgents,
  type PanelView,
  renderOverview,
  renderTranscript,
  runTotal,
} from "./panel.ts";

/** The loaded objective: its view, its executor's agents, and everything it spent. */
export interface ObjectivePanel {
  view: ObjectiveView;
  /** The executor's agents, newest first, each naming its recording. */
  agents: RecordingSummary[];
  /** Every agent the objective ran, whichever stage or executor: its tokens. */
  spent: RecordingSummary[];
}

/** Everything the panel draws, read in one go when the mode opens or refreshes. */
export interface OrcaPanel {
  /** The objective loaded in this session; it takes the screen when there is one. */
  objective?: ObjectivePanel;
  /** The objectives, drawn while neither an objective nor a run is up. */
  objectives?: ObjectiveListing;
  /**
   * The session is in a conventional checkout rather than the bare layout,
   * so there is nothing to draw and `/worktree init` could convert it.
   */
  convertible?: boolean;
}

/**
 * What the mode needs from the world: the reader, a recording's replay,
 * the live run states, the live agents registry for
 * an agent still streaming, and a way to send an `/obj …` or
 * `/worktree …` line into the session. The registered mode
 * reads a live host from a `globalThis` anchor rather than closing over a
 * `pi` that a session replacement leaves stale; the `progress` store is
 * recreated by every replacement too, so it is reached through the host and
 * subscribed to per visit, never held across sessions.
 */
export interface ObjModeHost {
  readPhase?(ctx: ExtensionContext, key: string, id: string): Promise<string[]>;
  readPanel(ctx: ExtensionContext): Promise<OrcaPanel>;
  /** A recording replayed into a transcript; undefined when it cannot be read. */
  replay(file: string): Promise<ReplayedSession | undefined>;
  /** Observes changes to what the objective surfaces read; returns the unsubscribe. */
  subscribeObjectives(listener: () => void): () => void;
  /** The agent's live transcript, while `core/subagents` still holds it. */
  liveAgent(id: string): LiveAgent | undefined;
  /** Observes a session's live agents; returns the unsubscribe. */
  subscribeLive(sessionId: string, listener: LiveListener): () => void;
  /** Keeps a live agent from eviction; returns the release. */
  retainLive(id: string): () => void;
  createTranscriptView(
    agent: TranscriptSource,
    options: TranscriptViewOptions,
  ): TranscriptView;
  dispatch(line: string): void;
}

// The key keeps the value it had while the mode was named `orca`.
const HOST_KEY: unique symbol = Symbol.for("orca.pi/orca-host");

export function installObjModeHost(pi: ExtensionAPI): void {
  const holder = globalThis as Record<symbol, ObjModeHost | undefined>;
  holder[HOST_KEY] = {
    readPanel: (ctx) => readPanel(pi, ctx),
    readPhase: async (ctx, key, id) =>
      phaseDetails(pi, await repository(pi, ctx.cwd), key, id),
    replay: replayRecording,
    subscribeObjectives: (listener) => objectiveSignal.subscribe(listener),
    liveAgent,
    subscribeLive: subscribeLiveAgents,
    retainLive: retainLiveAgent,
    createTranscriptView,
    dispatch: (line) => {
      pi.sendUserMessage(line, { expandPromptTemplates: true });
    },
  };
}

export function objModeHost(): ObjModeHost {
  const host = (globalThis as Record<symbol, ObjModeHost | undefined>)[
    HOST_KEY
  ];
  if (host === undefined) {
    throw new Error("obj mode host is not installed");
  }
  return host;
}

/**
 * Reads what the mode shows through the workflow's api: the loaded
 * objective's view, its agents and spend, or the objectives grouped by state.
 */
export async function readPanel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<OrcaPanel> {
  const location = await locateRepo(pi, ctx.cwd);
  if (location.kind === "none" && location.convertible) {
    return { convertible: true };
  }
  const repo = await repository(pi, ctx.cwd);
  const key = loadedObjective(repo);
  if (key !== undefined)
    return { objective: await readObjective(pi, repo, key) };
  return {
    objectives: await objectiveListing(pi, repo),
  };
}

/**
 * The loaded objective's view, with its executor's agents and every agent
 * its tokens count: the sessions its journals refer to, each resolved once
 * under the session's log root. A recording's first and last record are
 * read, and only when its size or mtime moved.
 */
async function readObjective(
  pi: ExtensionAPI,
  repo: Awaited<ReturnType<typeof repository>>,
  key: string,
): Promise<ObjectivePanel> {
  const shown = await objectiveView(pi, repo, key);
  const logs = logRoot();
  return {
    view: shown,
    agents: recordedAgents(logs, shown.executor?.agents ?? []),
    spent: recordedAgents(logs, shown.sessions),
  };
}

/**
 * The `obj` mode: entered with `o` from normal mode, it fills the screen
 * with the loaded objective or the list. Enter opens an agent transcript or an objective.
 * `i` only moves a cursor over the phases or items, and reaching a worktree
 * is `/worktree switch`'s alone.
 * A live agent
 * live streams its transcript with pi's chat components as its child
 * writes; once it is dismissed or evicted, or for one that never was
 * live, its recording is replayed through the same reducer and drawn the
 * same way. In a conventional checkout it
 * sends `/worktree init` and leaves, so the verb's confirm is the offer to
 * convert. Keys that act turn into `/obj …` and `/orca …` lines sent
 * through the host, and the mode pops back to normal so the command's own
 * dialogs and notifications are visible. It never runs git, reads a
 * directory on a timer, or calls an executor.
 */
export function createObjMode(
  getHost: () => ObjModeHost = objModeHost,
): ModeDefinition & { screens: ScreenStack; reset(): void } {
  let panel: OrcaPanel | undefined;
  let focus: Focus | undefined;
  let selectedItem: string | undefined;
  let selectedAgent: string | undefined;
  let selectedRun: string | undefined;
  /**
   * The selected agent's recording, replayed: its view, or none when the
   * recording could not be read. `stamp` is the listing it was read at.
   */
  let replayed:
    | { agent: string; stamp: string; view: TranscriptView | undefined }
    | undefined;
  let tailPending = false;
  /** Whether a publish-driven re-read of the panel is in flight. */
  let rereading = false;
  /** Whether the transcript detail is up, which is what keeps the tail read. */
  let tailOpen = false;
  let request = 0;
  let unsubscribe: (() => void) | undefined;
  /** The transcript detail's live view, its subscription, and its lease. */
  let live:
    | {
        agent: string;
        view: TranscriptView;
        unsubscribe: () => void;
        release: () => void;
      }
    | undefined;

  const closeReplay = (): void => {
    replayed?.view?.dispose();
    replayed = undefined;
  };

  const closeLive = (): void => {
    if (live === undefined) return;
    live.unsubscribe();
    live.view.dispose();
    live.release();
    live = undefined;
  };

  // Also called by session_start: the registry outlives the editor, host, and store.
  const reset = (): void => {
    request++;
    closeLive();
    unsubscribe?.();
    unsubscribe = undefined;
    panel = undefined;
    focus = undefined;
    selectedItem = undefined;
    selectedAgent = undefined;
    selectedRun = undefined;
    closeReplay();
    tailPending = false;
    rereading = false;
  };

  /** Only the newest read in this visit and session may touch the view. */
  const guard = () => {
    const current = request;
    const host = getHost();
    return {
      host,
      isCurrent: () => current === request && host === getHost(),
    };
  };

  /** The rows `i` focuses: a run's items, an objective's phases. */
  const items = (): { id: string }[] => panel?.objective?.view.phases ?? [];
  const agents = () =>
    panel?.objective !== undefined
      ? orderedAgents(panel.objective.agents, executorState(panel.objective))
      : [];
  /** The listing's selectable values, while neither an objective nor a run is up. */
  const runs = () => listValues(panel);
  /** Whether the screen is the listing rather than an objective or a run. */
  const listing = () => panel !== undefined && panel.objective === undefined;
  /** What a replay was read at: a recording that grew or ended is read again. */
  const stampOf = (agent: RecordingSummary): string =>
    `${agent.status}:${agent.endedAt ?? ""}`;
  /** The streaming usage of every running agent the registry still holds. */
  const liveUsage = (): Record<string, TokenUsage> => {
    const host = getHost();
    const usage: Record<string, TokenUsage> = {};
    for (const agent of panel?.objective?.spent ?? []) {
      if (agent.status !== "running") continue;
      const live = host.liveAgent(agent.id);
      // One that has reported nothing yet is unreported, not zero.
      if (live?.transcript.usageReported)
        usage[agent.id] = live.transcript.usage;
    }
    return usage;
  };
  const view = (): PanelView => ({
    focus,
    selectedItem,
    selectedAgent,
    selectedRun,
    now: Date.now(),
    liveUsage: liveUsage(),
  });

  /**
   * Replays the selected agent's recording while the transcript detail
   * shows it. One read at a time: a result for an agent the cursor has left
   * is dropped and the read is issued again for the one it is on. A replay
   * is kept until the listing says its recording ended or changed status;
   * one still running elsewhere is read again on every refresh.
   */
  const loadTail = (mode: ModeContext): void => {
    const agent = agents().find((entry) => entry.id === selectedAgent);
    if (agent === undefined || !tailOpen) return;
    // A live agent's transcript streams; its recording is not read.
    if (live?.agent === agent.id) return;
    const stamp = stampOf(agent);
    if (
      replayed?.agent === agent.id &&
      replayed.stamp === stamp &&
      agent.status !== "running"
    )
      return;
    if (tailPending) return;
    const { host, isCurrent } = guard();
    tailPending = true;
    host
      .replay(agent.file)
      .then((session) => {
        if (!isCurrent()) return;
        tailPending = false;
        if (selectedAgent !== agent.id || !tailOpen) {
          loadTail(mode);
          return;
        }
        closeReplay();
        replayed = {
          agent: agent.id,
          stamp,
          view:
            session === undefined
              ? undefined
              : host.createTranscriptView(session, {
                  requestRender: () => mode.requestRender(),
                }),
        };
        mode.requestRender();
        // A refresh that arrived while this read was out was turned away:
        // if the listing has moved on since, what was read is already old.
        const current = agents().find((entry) => entry.id === agent.id);
        if (current !== undefined && stampOf(current) !== stamp) loadTail(mode);
      })
      .catch(() => {
        // An unreadable recording is a blank screen, never a toast.
        if (isCurrent()) tailPending = false;
      });
  };

  /**
   * Shows the selected agent live while the transcript detail is up and
   * `core/subagents` still holds it, else its recording replayed. The live view redraws
   * on the child's own events, with no workflow publish in between.
   */
  const syncTranscript = (mode: ModeContext): void => {
    const id = tailOpen ? selectedAgent : undefined;
    const host = getHost();
    if (
      live !== undefined &&
      live.agent === id &&
      host.liveAgent(id) !== undefined
    )
      return;
    closeLive();
    const agent = id === undefined ? undefined : host.liveAgent(id);
    if (agent !== undefined) {
      const view = host.createTranscriptView(agent, {
        requestRender: () => mode.requestRender(),
      });
      const stop = host.subscribeLive(agent.sessionId, (changed) => {
        if (!changed.has(agent.id)) return;
        // Dismissed or evicted: back to the recording on disk.
        if (host.liveAgent(agent.id) === undefined) syncTranscript(mode);
        mode.requestRender();
      });
      live = {
        agent: agent.id,
        view,
        unsubscribe: stop,
        release: host.retainLive(agent.id),
      };
      mode.requestRender();
    }
    loadTail(mode);
  };

  /**
   * A selection whose row vanished is cleared, never moved to a neighbour;
   * a transcript whose agent vanished is popped, back to the overview.
   */
  const settle = (mode: ModeContext): void => {
    if (!items().some((item) => item.id === selectedItem)) {
      selectedItem = undefined;
      if (focus === "items") focus = undefined;
    }
    if (!agents().some((agent) => agent.id === selectedAgent)) {
      selectedAgent = undefined;
      closeReplay();
      if (focus === "agents") focus = undefined;
      if (tailOpen) definition.screens.pop(mode);
    }
    if (!runs().includes(selectedRun ?? "")) {
      selectedRun = undefined;
      if (focus === "runs") focus = undefined;
    }
  };

  /**
   * Reads the panel again without blanking it, one read at a time: a
   * publish said the run list changed, or the selected run left it. A run
   * that is gone or broken drops back to the list, on the overview.
   */
  const reread = (mode: ModeContext): void => {
    if (rereading) return;
    const { host, isCurrent } = guard();
    rereading = true;
    host
      .readPanel(mode.ctx)
      .then((next) => {
        if (!isCurrent()) return;
        rereading = false;
        if (next.convertible) return;
        const identity = (read: OrcaPanel | undefined) =>
          read?.objective?.view.key;
        const changed = identity(next) !== identity(panel);
        panel = next;
        if (changed) {
          definition.screens.reset(mode);
          focus = undefined;
          selectedItem = undefined;
          selectedAgent = undefined;
          closeReplay();
        }
        settle(mode);
        if (listing()) {
          if (selectedRun === undefined) selectedRun = runs()[0];
          focus = selectedRun === undefined ? undefined : "runs";
        } else syncTranscript(mode);
        mode.requestRender();
      })
      .catch(() => {
        // The next publish tries again; `r` reports a failure.
        if (isCurrent()) rereading = false;
      });
  };

  /**
   * Follows the workflow's publishes, for this visit: a run's states, and
   * the signal that what an objective surface reads changed, on which the
   * listing and an objective are read again.
   */
  const observe = (mode: ModeContext): void => {
    unsubscribe?.();
    const { host, isCurrent } = guard();
    const objectives = host.subscribeObjectives(() => {
      if (!isCurrent() || panel === undefined) return;
      reread(mode);
    });
    unsubscribe = objectives;
  };

  /** Reads everything; the store takes over once the panel is up. */
  const load = (mode: ModeContext): void => {
    request++;
    unsubscribe?.();
    unsubscribe = undefined;
    const { host, isCurrent } = guard();
    panel = undefined;
    closeReplay();
    tailPending = false;
    rereading = false;
    mode.requestRender();
    host
      .readPanel(mode.ctx)
      .then((next) => {
        if (!isCurrent()) return;
        if (next.convertible) {
          // The verb's own before/after confirm is the prompt: consent stays
          // in one place, and declining leaves the checkout untouched.
          host.dispatch("/worktree init");
          mode.switchTo("normal");
          return;
        }
        panel = next;
        settle(mode);
        if (listing()) {
          // The list is all there is: the cursor starts on its first row.
          if (selectedRun === undefined) selectedRun = runs()[0];
          focus = selectedRun === undefined ? undefined : "runs";
        } else loadTail(mode);
        observe(mode);
        mode.requestRender();
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        mode.ctx.ui.notify(errorMessage(error), "error");
        mode.switchTo("normal");
      });
  };

  /** The next id in `ids` after `current`, wrapping; the first or last from nothing. */
  const step = (
    ids: string[],
    current: string | undefined,
    delta: 1 | -1,
  ): string | undefined => {
    if (ids.length === 0) return undefined;
    const cursor = current === undefined ? -1 : ids.indexOf(current);
    if (cursor < 0) return delta > 0 ? ids[0] : ids.at(-1);
    return ids[(cursor + delta + ids.length) % ids.length];
  };

  /** Moves the agent cursor; the transcript, when up, follows it. */
  const moveAgent = (delta: 1 | -1, mode: ModeContext): void => {
    const next = step(
      agents().map((agent) => agent.id),
      selectedAgent,
      delta,
    );
    if (next === undefined) return;
    focus = "agents";
    if (next !== selectedAgent) {
      selectedAgent = next;
      closeReplay();
      syncTranscript(mode);
    }
    mode.requestRender();
  };

  /**
   * Moves the cursor in whichever list can take it: the run list while no
   * run is selected, the items table while it has focus, otherwise the
   * agents.
   */
  const move = (delta: 1 | -1, mode: ModeContext): void => {
    if (panel === undefined) return;
    if (listing()) {
      const next = step(runs(), selectedRun, delta);
      if (next === undefined) return;
      focus = "runs";
      selectedRun = next;
      mode.requestRender();
    } else if (focus === "items") {
      selectedItem = step(
        items().map((item) => item.id),
        selectedItem,
        delta,
      );
      mode.requestRender();
    } else {
      moveAgent(delta, mode);
    }
  };

  const isDown = (data: string) => data === "j" || matchesKey(data, "down");
  const isUp = (data: string) => data === "k" || matchesKey(data, "up");

  function phaseScreen(
    key: string,
    phase: ObjectiveView["phases"][number],
  ): Screen {
    let offset = 0;
    let details: string[] = [];
    return {
      onEnter(mode) {
        const { host, isCurrent } = guard();
        if (!host.readPhase) return;
        details = ["loading…"];
        void host
          .readPhase(mode.ctx, key, phase.id)
          .catch((error) => [errorMessage(error)])
          .then((lines) => {
            if (isCurrent()) {
              details = lines;
              mode.requestRender();
            }
          });
      },
      handleInput(data, mode) {
        if (isDown(data)) offset++;
        else if (isUp(data)) offset = Math.max(0, offset - 1);
        else if (data === "g") offset = 0;
        else if (data === "G") offset = Number.MAX_SAFE_INTEGER;
        mode.requestRender();
      },
      render(width, height, theme) {
        const lines = details.flatMap((text) =>
          wrapTextWithAnsi(stripVTControlCharacters(text), Math.max(1, width)),
        );
        const room = Math.max(0, height - 2);
        offset = Math.min(offset, Math.max(0, lines.length - room));
        return [
          theme.fg(
            "accent",
            truncateToWidth(
              `${phase.id} · ${phase.title} · ${phase.mark}`,
              width,
            ),
          ),
          ...lines
            .slice(offset, offset + room)
            .map((l) => (l.startsWith("✕") ? theme.fg("error", l) : l)),
          theme.fg(
            "muted",
            truncateToWidth("j/k scroll · g/G top/end · esc back", width),
          ),
        ].slice(0, height);
      },
    };
  }
  /** The selected agent's transcript, following the cursor. */
  const transcriptScreen = (): Screen => ({
    onEnter(mode) {
      tailOpen = true;
      closeReplay();
      syncTranscript(mode);
    },
    onExit() {
      tailOpen = false;
      closeReplay();
      closeLive();
    },
    handleInput(data, mode) {
      if (isDown(data)) moveAgent(1, mode);
      else if (isUp(data)) moveAgent(-1, mode);
      else if (data === "r") load(mode);
    },
    render(width, height, theme) {
      const drawn = view();
      // Inside the section's borders and its one-column indent.
      const inner = [
        Math.max(1, Math.floor(width) - 3),
        Math.max(1, Math.floor(height) - 2),
      ] as const;
      if (live !== undefined) {
        drawn.live = {
          agent: live.agent,
          lines: live.view.render(...inner, theme),
        };
      } else if (replayed !== undefined) {
        drawn.transcript = {
          agent: replayed.agent,
          lines: replayed.view?.render(...inner, theme) ?? [],
        };
      }
      return renderTranscript(panel, drawn, width, height, theme);
    },
  });

  const overview = (): Screen => ({
    onEscape(mode) {
      // The run list is the whole empty state: Escape leaves the mode.
      if (focus === undefined || focus === "runs") return false;
      if (focus === "items") selectedItem = undefined;
      if (focus === "agents") selectedAgent = undefined;
      focus = undefined;
      mode.requestRender();
      return true;
    },
    handleInput(data, mode) {
      if (isDown(data)) {
        move(1, mode);
        return;
      }
      if (isUp(data)) {
        move(-1, mode);
        return;
      }
      if (data === "r") {
        load(mode);
        return;
      }
      if (data === "i") {
        const rows = items();
        if (rows.length === 0) return;
        focus = "items";
        if (!rows.some((item) => item.id === selectedItem)) {
          selectedItem = rows[0]?.id;
        }
        mode.requestRender();
        return;
      }
      const act = (line: string): void => {
        getHost().dispatch(line);
        mode.switchTo("normal");
      };
      if (data === "l") {
        act("/obj open");
        return;
      }
      if (data === "a") {
        if (panel !== undefined && !listing()) act("/obj archive");
        return;
      }
      if (data === "c") {
        act("/orca config");
        return;
      }
      if (!matchesKey(data, "enter") || panel === undefined) return;
      if (listing()) {
        // `/obj open`'s, the key or id given.
        if (focus === "runs" && selectedRun !== undefined) {
          act(
            `/obj open ${selectedRun.startsWith(OBJECTIVE_ROW) ? selectedRun.slice(OBJECTIVE_ROW.length) : selectedRun}`,
          );
        }
        return;
      }
      if (focus === "items" && panel.objective) {
        const phase = panel.objective.view.phases.find(
          (p) => p.id === selectedItem,
        );
        if (phase)
          definition.screens.push(
            phaseScreen(panel.objective.view.key, phase),
            mode,
          );
        return;
      }
      if (focus === "agents" && selectedAgent !== undefined) {
        definition.screens.push(transcriptScreen(), mode);
      }
      // Anything else is swallowed; Escape uses the separate modal hook.
    },
    render(width, height, theme) {
      return renderOverview(panel, view(), width, height, theme);
    },
  });

  const definition = createScreenMode({
    name: "obj",
    entryKey: "o",
    color: ACCENT,
    root: overview,
    onEnter: (mode) => {
      reset();
      load(mode);
    },
    onExit: reset,
  });
  return Object.assign(definition, { reset });
}
