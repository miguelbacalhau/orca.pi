import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import {
  createScreenMode,
  type ModeContext,
  type ModeDefinition,
  type Screen,
  type ScreenStack,
} from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import type { PickItem } from "../../core/picker/api.ts";
import {
  type AgentMetadata,
  createTranscriptView,
  type LiveAgent,
  type LiveListener,
  listAgents,
  liveAgent,
  retainLiveAgent,
  subscribeLiveAgents,
  type TokenUsage,
  type TranscriptView,
  type TranscriptViewOptions,
} from "../../core/subagents/api.ts";
import { locateRepo } from "../../core/worktree/api.ts";
import { refreshWorktrees } from "../../session/worktrees/api.ts";
import {
  activeRun,
  loadedObjective,
  type Manifest,
  type ObjectiveListing,
  type ObjectiveView,
  objectiveListing,
  objectiveSignal,
  objectiveView,
  progress,
  repository,
  runChoices,
  runWorktree,
  view,
} from "../../workflows/orca/api.ts";
import {
  ACCENT,
  executorState,
  type Focus,
  listValues,
  OBJECTIVE_ROW,
  orderedAgents,
  type PanelView,
  renderEvents,
  renderOverview,
  renderTranscript,
} from "./panel.ts";

export { elapsed } from "../../session/agents/api.ts";
export {
  eventDetail,
  executorState,
  type Focus,
  type Liveness,
  listValues,
  liveness,
  OBJECTIVE_ROW,
  orderedAgents,
  type PanelView,
  panelStatus,
  renderEvents,
  renderOverview,
  renderTranscript,
  runTotal,
} from "./panel.ts";

/** One run's projection, as `view()` builds it and the `progress` store carries it. */
export type RunState = ReturnType<typeof view>;

/** How much of a transcript's end is read for its tail. */
const TAIL_BYTES = 32 * 1024;

/** Lines read for a transcript tail before the first frame has said how tall it is. */
const DEFAULT_TAIL_LINES = 40;

/** The open legacy run: its frozen manifest, its projection, and its agents. */
export interface RunPanel {
  manifest: Manifest;
  state: RunState;
  /** The retained base worktree's path, once the run has one. */
  worktree?: string;
  /** Why the base worktree could not be resolved, when it could not. */
  worktreeProblem?: string;
  /** Every sidecar under the run's `agents/` directory, newest first. */
  agents: AgentMetadata[];
}

/** The loaded objective: its view, its executor's agents, and everything it spent. */
export interface ObjectivePanel {
  view: ObjectiveView;
  /** The executor's agents, newest first, each naming its transcript file. */
  agents: AgentMetadata[];
  /** Every agent the objective ran, whichever stage or executor: its spend. */
  spent: AgentMetadata[];
}

/** Everything the panel draws, read in one go when the mode opens or refreshes. */
export interface OrcaPanel {
  /** The objective loaded in this session; it takes the screen when there is one. */
  objective?: ObjectivePanel;
  /** The legacy run `/obj open <id>` opened, read-only, while no objective is loaded. */
  run?: RunPanel;
  /** The objectives, drawn while neither an objective nor a run is up. */
  objectives?: ObjectiveListing;
  /** The selectable legacy runs, listed below the objectives. */
  runs: PickItem[];
  /**
   * The session is in a conventional checkout rather than the bare layout,
   * so there is nothing to draw and `/worktree init` could convert it.
   */
  convertible?: boolean;
}

/**
 * What the mode needs from the world: the reader, the agents listing, a
 * transcript tail reader, the live run states, the live agents registry for
 * an agent still streaming, and a way to send an `/obj …` or
 * `/worktree …` line into the session. The registered mode
 * reads a live host from a `globalThis` anchor rather than closing over a
 * `pi` that a session replacement leaves stale; the `progress` store is
 * recreated by every replacement too, so it is reached through the host and
 * subscribed to per visit, never held across sessions.
 */
export interface ObjModeHost {
  readPanel(ctx: ExtensionContext): Promise<OrcaPanel>;
  listAgents(dir: string): AgentMetadata[];
  readTail(file: string, lines: number): Promise<string[]>;
  /** Observes the run states the workflow publishes; returns the unsubscribe. */
  subscribe(listener: (states: RunState[]) => void): () => void;
  /** Observes changes to what the objective surfaces read; returns the unsubscribe. */
  subscribeObjectives(listener: () => void): () => void;
  /** The agent's live transcript, while `core/subagents` still holds it. */
  liveAgent(id: string): LiveAgent | undefined;
  /** Observes a session's live agents; returns the unsubscribe. */
  subscribeLive(sessionId: string, listener: LiveListener): () => void;
  /** Keeps a live agent from eviction; returns the release. */
  retainLive(id: string): () => void;
  createTranscriptView(
    agent: LiveAgent,
    options: TranscriptViewOptions,
  ): TranscriptView;
  dispatch(line: string): void;
}

const agentLists = new Map<
  string,
  { mtimeMs: number; agents: AgentMetadata[] }
>();
/**
 * `listAgents`, read again only when the directory changed: a sidecar is
 * replaced by rename, which moves the directory's mtime.
 */
export function cachedAgents(dir: string): AgentMetadata[] {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(dir).mtimeMs;
  } catch {
    agentLists.delete(dir);
    return listAgents(dir);
  }
  const cached = agentLists.get(dir);
  if (cached?.mtimeMs === mtimeMs) return cached.agents;
  const agents = listAgents(dir);
  agentLists.set(dir, { mtimeMs, agents });
  return agents;
}

// The key keeps the value it had while the mode was named `orca`.
const HOST_KEY: unique symbol = Symbol.for("orca.pi/orca-host");

export function installObjModeHost(pi: ExtensionAPI): void {
  const holder = globalThis as Record<symbol, ObjModeHost | undefined>;
  holder[HOST_KEY] = {
    readPanel: (ctx) => readPanel(pi, ctx),
    listAgents: cachedAgents,
    readTail,
    subscribe: (listener) => progress.subscribe(listener),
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
 * objective's view, its executor's agents and every agent its spend counts;
 * else the legacy run this session opened, its projection, its base worktree
 * resolved against a freshly refreshed `worktrees` snapshot (a run, possibly
 * another process's, may have created it since anything last looked), and
 * its agent sidecars; else the objectives grouped by state and the legacy
 * runs the picker offers. A conventional checkout reads as convertible
 * instead of failing, so the mode can offer the conversion; anywhere else
 * outside the layout throws the reason. Everything here already exists on
 * disk; nothing is written but the session's worktree read model.
 */
export async function readPanel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<OrcaPanel> {
  const location = await locateRepo(pi, ctx.cwd);
  if (location.kind === "none" && location.convertible) {
    return { runs: [], convertible: true };
  }
  const repo = await repository(pi, ctx.cwd);
  const key = loadedObjective(repo);
  if (key !== undefined)
    return { objective: await readObjective(pi, repo, key), runs: [] };
  const manifest = activeRun(repo);
  if (manifest === undefined)
    return {
      objectives: await objectiveListing(pi, repo),
      runs: runChoices(repo),
    };
  const state = view(manifest);
  const run: RunPanel = {
    manifest,
    state,
    agents: cachedAgents(state.agents),
  };
  const snapshot = await refreshWorktrees(pi, ctx.cwd, location);
  if (snapshot !== undefined) {
    try {
      run.worktree = runWorktree(manifest, snapshot)?.path;
    } catch (error) {
      run.worktreeProblem = errorMessage(error);
    }
  }
  return { run, runs: [] };
}

/**
 * The loaded objective's view, with its executor's agents (each naming the
 * file its transcript is in) and every agent its spend counts.
 */
async function readObjective(
  pi: ExtensionAPI,
  repo: Awaited<ReturnType<typeof repository>>,
  key: string,
): Promise<ObjectivePanel> {
  const shown = await objectiveView(pi, repo, key);
  const dir = shown.executor?.agents;
  return {
    view: shown,
    agents:
      dir === undefined
        ? []
        : cachedAgents(dir).map((agent) => ({
            ...agent,
            outputFile: agent.outputFile ?? path.join(dir, `${agent.id}.txt`),
          })),
    spent: shown.spend.flatMap((spend) => cachedAgents(spend)),
  };
}

/**
 * The last `lines` lines of `file`, read from its end rather than whole: a
 * transcript grows for as long as its agent runs. A missing file is an
 * empty tail, not an error, because a sidecar can exist before its output.
 */
export async function readTail(file: string, lines: number): Promise<string[]> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const all = buffer.toString("utf8").split("\n");
    if (all.at(-1) === "") all.pop();
    // A read that started mid-file begins with a partial line.
    if (length < size) all.shift();
    return all.slice(-lines);
  } finally {
    await handle.close();
  }
}

/**
 * The `obj` mode: entered with `o` from normal mode, it fills the screen
 * with the loaded objective (header, phases, open decisions, and its
 * executor's agents), else the legacy run `/obj open` opened, read-only
 * (identity and worktree, one row per work item, the agents), else the
 * list of objectives and legacy runs. Enter on an agent pushes its
 * transcript tail; `e` pushes a legacy run's recent events; Escape pops
 * back, and from the root leaves. Enter on a phase or item switches to its
 * worktree; on a listed objective or legacy run it sends `/obj open <key>`
 * or `/obj open <id>`.
 * The panel is read when the mode opens and on `r`; between reads it
 * follows the run states the workflow publishes and the objectives signal
 * the session's tick publishes when what an objective surface reads
 * changed, on which an objective or the list is read again. A publish that
 * omits the selected run reads the panel again too: a run that is gone or
 * broken drops back to the list. An agent `core/subagents` still holds
 * live streams its transcript with pi's chat components as its child
 * writes, and falls back to the `.txt` tail once it is dismissed or
 * evicted, or for one that never was live. In a conventional checkout it
 * sends `/worktree init` and leaves, so the verb's confirm is the offer to
 * convert. Keys that act turn into `/obj …` and `/worktree …` lines sent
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
  let transcript: PanelView["transcript"];
  let tailPending = false;
  /** Whether a publish-driven re-read of the panel is in flight. */
  let rereading = false;
  /** Whether the transcript detail is up, which is what keeps the tail read. */
  let tailOpen = false;
  /** How many lines the last transcript frame could show. */
  let tailLines = DEFAULT_TAIL_LINES;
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
    transcript = undefined;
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

  /** The rows Enter switches worktrees from: a run's items, an objective's phases. */
  const items = (): { id: string; worktree: string }[] =>
    panel?.objective?.view.phases ?? panel?.run?.state.items ?? [];
  const agents = () =>
    panel?.objective !== undefined
      ? orderedAgents(panel.objective.agents, executorState(panel.objective))
      : panel?.run === undefined
        ? []
        : orderedAgents(panel.run.agents, panel.run.state);
  /** The listing's selectable values, while neither an objective nor a run is up. */
  const runs = () => listValues(panel);
  /** Whether the screen is the listing rather than an objective or a run. */
  const listing = () =>
    panel !== undefined &&
    panel.objective === undefined &&
    panel.run === undefined;
  const agentFile = (agent: AgentMetadata): string | undefined =>
    agent.outputFile ??
    (panel?.run === undefined
      ? undefined
      : path.join(panel.run.state.agents, `${agent.id}.txt`));
  /** The streaming usage of every running agent the registry still holds. */
  const liveUsage = (): Record<string, TokenUsage> => {
    const host = getHost();
    const usage: Record<string, TokenUsage> = {};
    for (const agent of panel?.objective?.spent ?? panel?.run?.agents ?? []) {
      if (agent.status !== "running") continue;
      const live = host.liveAgent(agent.id);
      if (live !== undefined) usage[agent.id] = live.transcript.usage;
    }
    return usage;
  };
  const view = (): PanelView => ({
    focus,
    selectedItem,
    selectedAgent,
    selectedRun,
    transcript,
    now: Date.now(),
    liveUsage: liveUsage(),
  });

  /**
   * Reads the selected agent's tail while the transcript detail shows it.
   * One read at a time: a result for an agent the cursor has left is dropped
   * and the read is issued again for the one it is on.
   */
  const loadTail = (mode: ModeContext): void => {
    const agent = agents().find((entry) => entry.id === selectedAgent);
    const file = agent === undefined ? undefined : agentFile(agent);
    if (agent === undefined || file === undefined || !tailOpen) return;
    // A live agent's transcript streams; its tail is not read.
    if (live?.agent === agent.id) return;
    if (tailPending) return;
    const { host, isCurrent } = guard();
    tailPending = true;
    host
      .readTail(file, tailLines)
      .then((lines) => {
        if (!isCurrent()) return;
        tailPending = false;
        if (selectedAgent === agent.id) {
          transcript = { agent: agent.id, lines };
          mode.requestRender();
        } else {
          loadTail(mode);
        }
      })
      .catch(() => {
        // An unreadable transcript is a blank screen, never a toast.
        if (isCurrent()) tailPending = false;
      });
  };

  /**
   * Shows the selected agent live while the transcript detail is up and
   * `core/subagents` still holds it, else its tail. The live view redraws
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
        // Dismissed or evicted: back to the tail on disk.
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
      transcript = undefined;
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
          read?.objective?.view.key ?? read?.run?.manifest.id;
        const changed = identity(next) !== identity(panel);
        panel = next;
        if (changed) {
          definition.screens.reset(mode);
          focus = undefined;
          selectedItem = undefined;
          selectedAgent = undefined;
          transcript = undefined;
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
      if (!isCurrent() || panel === undefined || panel.run !== undefined)
        return;
      reread(mode);
    });
    const runs = host.subscribe((states) => {
      if (!isCurrent() || panel === undefined) return;
      const run = panel.run;
      const next =
        run === undefined
          ? undefined
          : states.find((state) => state.id === run.manifest.id);
      if (run === undefined || next === undefined) {
        reread(mode);
        return;
      }
      panel = {
        ...panel,
        run: { ...run, state: next, agents: host.listAgents(next.agents) },
      };
      settle(mode);
      syncTranscript(mode);
      mode.requestRender();
    });
    unsubscribe = () => {
      objectives();
      runs();
    };
  };

  /** Reads everything; the store takes over once the panel is up. */
  const load = (mode: ModeContext): void => {
    request++;
    unsubscribe?.();
    unsubscribe = undefined;
    const { host, isCurrent } = guard();
    panel = undefined;
    transcript = undefined;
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
      transcript = undefined;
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

  /** The selected agent's transcript tail, following the cursor. */
  const transcriptScreen = (): Screen => ({
    onEnter(mode) {
      tailOpen = true;
      transcript = undefined;
      syncTranscript(mode);
    },
    onExit() {
      tailOpen = false;
      transcript = undefined;
      closeLive();
    },
    handleInput(data, mode) {
      if (isDown(data)) moveAgent(1, mode);
      else if (isUp(data)) moveAgent(-1, mode);
      else if (data === "r") load(mode);
    },
    render(width, height, theme) {
      tailLines = Math.max(1, Math.floor(height));
      const drawn = view();
      if (live !== undefined) {
        // Inside the section's borders and its one-column indent.
        drawn.live = {
          agent: live.agent,
          lines: live.view.render(
            Math.max(1, Math.floor(width) - 3),
            Math.max(1, Math.floor(height) - 2),
            theme,
          ),
        };
      }
      return renderTranscript(panel, drawn, width, height, theme);
    },
  });

  /** The run's recent transitions; no cursor, so only `r` does anything. */
  const eventsScreen = (): Screen => ({
    handleInput(data, mode) {
      if (data === "r") load(mode);
    },
    render(width, height, theme) {
      return renderEvents(panel, view(), width, height, theme);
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
      if (data === "e") {
        if (panel?.run !== undefined) {
          definition.screens.push(eventsScreen(), mode);
        }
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
        // The loaded objective, else the open legacy run: what /obj archive takes.
        if (panel !== undefined && !listing()) act("/obj archive");
        return;
      }
      if (data === "c") {
        act("/orca config");
        return;
      }
      if (!matchesKey(data, "enter") || panel === undefined) return;
      if (listing()) {
        // Loading an objective, or opening a legacy run read-only, is
        // `/obj open`'s, the key or id given.
        if (focus === "runs" && selectedRun !== undefined) {
          act(
            `/obj open ${selectedRun.startsWith(OBJECTIVE_ROW) ? selectedRun.slice(OBJECTIVE_ROW.length) : selectedRun}`,
          );
        }
        return;
      }
      if (focus === "items") {
        const item = items().find((entry) => entry.id === selectedItem);
        if (item !== undefined && item.worktree !== "") {
          act(`/worktree switch ${path.basename(item.worktree)}`);
        }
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
