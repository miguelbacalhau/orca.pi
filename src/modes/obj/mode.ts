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
import { hints } from "../../core/layout/api.ts";
import {
  createScreenMode,
  currentRoom,
  dispatch,
  leaveRoom,
  type ModeContext,
  type ModeDefinition,
  SCROLL_HINT,
  type Screen,
  type ScreenStack,
  type Scroll,
  scrollKey,
  scrollRows,
  scrollView,
  tell,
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
import { logRoot } from "../../session/agents/api.ts";
import {
  followObjectives,
  loadedObjective,
  NotBareLayout,
  type ObjectiveListing,
  type ObjectiveRow,
  type ObjectiveView,
  objectiveListing,
  objectiveView,
  phaseDetails,
  type Repository,
  recordedAgents,
  repository,
  type Shown,
} from "../../workflows/orca/api.ts";
import {
  ACCENT,
  type Focus,
  orderedAgents,
  type PanelView,
  renderOverview,
  renderTranscript,
  runningAgents,
  type SelectedStatus,
} from "./panel.ts";

export { elapsed } from "../../session/agents/api.ts";
export {
  type Focus,
  type Liveness,
  liveness,
  orderedAgents,
  type PanelView,
  renderOverview,
  renderTranscript,
  runningAgents,
  runTotal,
} from "./panel.ts";

/** One objective in detail: its view, its agents, and everything it spent. */
export interface ObjectivePanel {
  view: ObjectiveView;
  /** Those of its executor and of its discussion, newest first, by their recordings. */
  agents: RecordingSummary[];
  /** Every agent the objective ran, whichever stage or executor: its tokens. */
  spent: RecordingSummary[];
}

/** Everything the panel draws, read in one go when the mode opens or refreshes. */
export interface OrcaPanel {
  /** The objective shown in detail; it takes the screen when there is one. */
  objective?: ObjectivePanel;
  /** Every objective, drawn while none is shown in detail. */
  objectives?: ObjectiveListing;
  /**
   * The session is in a conventional checkout rather than the bare layout,
   * so there is nothing to draw and `/worktree init` could convert it.
   */
  convertible?: boolean;
}

/**
 * What the mode needs from the world: the reader, a recording's replay,
 * and the live agents registry for an agent still streaming. The registered mode
 * reads a live host from a `globalThis` anchor rather than closing over a
 * `pi` that a session replacement leaves stale; what the objectives' signal
 * lives in is recreated by every replacement too, so it is reached through the
 * host and followed per visit, never held across sessions.
 */
export interface ObjModeHost {
  readPhase?(ctx: ExtensionContext, key: string, id: string): Promise<string[]>;
  /**
   * What to show: objective `detail`, or for null all of them. Undefined is
   * the first look: the objective this Pi was started for, else all. `moved`
   * reads of the list only what changed.
   */
  readPanel(
    ctx: ExtensionContext,
    detail?: string | null,
    moved?: boolean,
  ): Promise<OrcaPanel>;
  /**
   * Reads the objective a cursor is on, for as long as one visit: the
   * repository is looked up once, and git asked again only once a ref moved.
   */
  statusReader(ctx: ExtensionContext): (key: string) => Promise<ObjectivePanel>;
  /** A recording replayed into a transcript; undefined when it cannot be read. */
  replay(file: string): Promise<ReplayedSession | undefined>;
  /**
   * Observes changes to what the objective surfaces read, and every look for
   * one; returns the unsubscribe.
   */
  subscribeObjectives(
    listener: () => void,
    shown: () => Shown,
    looked: () => void,
  ): () => void;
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
}

// The key keeps the value it had while the mode was named `orca`.
const HOST_KEY: unique symbol = Symbol.for("orca.pi/orca-host");

export function installObjModeHost(pi: ExtensionAPI): void {
  const holder = globalThis as Record<symbol, ObjModeHost | undefined>;
  holder[HOST_KEY] = {
    readPanel: (ctx, detail, moved) => readPanel(pi, ctx, detail, moved),
    statusReader: (ctx) => statusReader(pi, ctx),
    readPhase: async (ctx, key, id) =>
      phaseDetails(pi, await repositoryOf(pi, ctx, true), key, id),
    replay: replayRecording,
    subscribeObjectives: followObjectives,
    liveAgent,
    subscribeLive: subscribeLiveAgents,
    retainLive: retainLiveAgent,
    createTranscriptView,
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

/** The repository a visit is about, as its first read found it. */
let found: { cwd: string; repo: Promise<Repository> } | undefined;
/** That one again, or, unless `known`, as git says it is now. */
function repositoryOf(
  pi: ExtensionAPI,
  { cwd }: ExtensionContext,
  known: boolean,
): Promise<Repository> {
  if (!known || found?.cwd !== cwd) found = { cwd, repo: repository(pi, cwd) };
  return found.repo;
}

/** Reads what the mode shows through the workflow's api; see `ObjModeHost`. */
export async function readPanel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  detail?: string | null,
  moved = false,
): Promise<OrcaPanel> {
  let repo: Repository;
  try {
    repo = await repositoryOf(pi, ctx, moved);
  } catch (error) {
    if (error instanceof NotBareLayout) return { convertible: true };
    throw error;
  }
  // In a room the user is elsewhere than at the objective of this Pi.
  const key =
    detail === undefined && !currentRoom() ? loadedObjective(repo) : detail;
  if (key != null)
    return { objective: await readObjective(pi, repo, key, moved) };
  return { objectives: await objectiveListing(pi, repo, { moved }) };
}

/** See `ObjModeHost.statusReader`. */
export function statusReader(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): (key: string) => Promise<ObjectivePanel> {
  /** What was read: the first look of a visit takes no answer of an earlier one. */
  const seen = new Set<string>();
  return async (key) => {
    const repo = await repositoryOf(pi, ctx, true);
    const read = await readObjective(pi, repo, key, seen.has(key));
    seen.add(key);
    return read;
  };
}

/**
 * Objective `key`'s view, with its agents and every agent
 * its tokens count: the sessions its journals refer to, each resolved once
 * under the session's log root. A recording's first and last record are
 * read, and only when its size or mtime moved. `moved` is `objectiveView`'s.
 */
async function readObjective(
  pi: ExtensionAPI,
  repo: Repository,
  key: string,
  moved = false,
): Promise<ObjectivePanel> {
  const shown = await objectiveView(pi, repo, key, { moved });
  const logs = logRoot();
  return {
    view: shown,
    agents: recordedAgents(logs, [
      ...(shown.executor?.agents ?? []),
      ...shown.discussed,
    ]),
    spent: recordedAgents(logs, shown.sessions),
  };
}

/** How long the cursor rests on an objective before its status is read. */
const REST_MS = 120;

/**
 * The `obj` mode: entered with `o` from normal mode, in the hub or in an
 * objective, it fills the screen with every objective and the status of the
 * one under the cursor, and `d` with that one in detail; a Pi started in an
 * objective's worktree starts on its own.
 * `i` moves a cursor over the phases, j and k over the agents, and Enter opens
 * the one it is on. A live agent of this process streams its transcript with
 * pi's chat components as its child writes; any other is drawn the same way
 * from its recording. In a conventional checkout it sends `/worktree init` and
 * leaves, so the verb's confirm is the offer to convert.
 *
 * It decides nothing: a key that acts gives an `/obj …` line that names its
 * objective to the conversation the user is in, as `:obj …` does, and the
 * command refuses what may not be. Such a key acts on what was selected on
 * screen when it was pressed, never on what took its place. It never runs git,
 * reads a directory on a timer, or calls an executor.
 */
export function createObjMode(
  getHost: () => ObjModeHost = objModeHost,
): ModeDefinition & { screens: ScreenStack; reset(): void } {
  let panel: OrcaPanel | undefined;
  /** What `readPanel` is asked for. */
  let detail: string | null | undefined;
  /**
   * The objectives in the order they have for this visit, by key: whatever
   * changes, no row moves under the cursor. New ones come last.
   */
  let order: string[] = [];
  /** The objectives whose standing is on screen, by key, as drawn last. */
  let visible: string[] = [];
  /** What this visit was entered with, for what a frame begins. */
  let entered: ModeContext | undefined;
  /** The one whose status is on screen with the list, by key, as drawn last. */
  let watched: string | undefined;
  /**
   * What was last read of each objective the cursor was on in this visit, by
   * key, so that none is ever drawn as another's.
   */
  const statuses = new Map<
    string,
    { at: number; read?: ObjectivePanel; failed?: string }
  >();
  /** Reads a status, one at a time; `wanted` is that one more is to follow. */
  let statusOf: ReturnType<ObjModeHost["statusReader"]> | undefined;
  let reading = false;
  let wanted = false;
  /** Goes up when nobody waits any more for what is read. */
  let left = 0;
  let resting: ReturnType<typeof setTimeout> | undefined;
  /** Counts the reads as they begin, and which one the list is of. */
  let begun = 0;
  let listedAt = 0;
  /** Where the cursor was when a question of ours took the screen. */
  let kept:
    | { order: string[]; selected?: string; detail: typeof detail }
    | undefined;
  let focus: Focus | undefined;
  let selectedItem: string | undefined;
  let selectedAgent: string | undefined;
  let selectedObjective: string | undefined;
  /**
   * The selected agent's recording, replayed: its view, or none when the
   * recording could not be read. `stamp` is the listing it was read at, and
   * `behind` that it was to be read again while the user was scrolled up.
   */
  let replayed:
    | {
        agent: string;
        stamp: string;
        view: TranscriptView | undefined;
        behind?: boolean;
      }
    | undefined;
  /**
   * The last read of a recording. The next frame shows it: until then keys and
   * the wheel are for the view on screen, and may scroll that up.
   */
  let landed:
    | { agent: string; stamp: string; session: ReplayedSession | undefined }
    | undefined;
  let tailPending = false;
  /** Whether a publish-driven re-read of the panel is in flight. */
  let rereading = false;
  /** Whether something changed since that began: it is read once more then. */
  let again = false;
  /** Whether the list had its cursor put on a row, once a visit. */
  let pointed = false;
  /** Whether the transcript detail is up, which is what keeps the tail read. */
  let tailOpen = false;
  /** How transcripts are drawn, kept from one agent and read to the next. */
  let toolsExpanded = false;
  let hideThinking = true;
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
    landed = undefined;
  };

  const closeLive = (): void => {
    if (live === undefined) return;
    live.unsubscribe();
    live.view.dispose();
    live.release();
    live = undefined;
  };

  /** Reads no status any more: a read that is still out lands nowhere. */
  const leaveStatus = (): void => {
    left++;
    clearTimeout(resting);
    resting = undefined;
    watched = undefined;
    reading = false;
    wanted = false;
  };
  /** And forgets every one. */
  const closeStatus = (): void => {
    leaveStatus();
    statuses.clear();
    statusOf = undefined;
  };

  // Also called by session_start: the registry outlives the editor, host, and store.
  const reset = (): void => {
    request++;
    closeLive();
    unsubscribe?.();
    unsubscribe = undefined;
    entered = undefined;
    panel = undefined;
    detail = undefined;
    order = [];
    visible = [];
    focus = undefined;
    selectedItem = undefined;
    selectedAgent = undefined;
    selectedObjective = undefined;
    closeStatus();
    closeReplay();
    tailPending = false;
    rereading = false;
    again = false;
    pointed = false;
    toolsExpanded = false;
    hideThinking = true;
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

  /** The rows `i` focuses: the objective's phases. */
  const items = (): { id: string }[] => panel?.objective?.view.phases ?? [];
  const agents = () =>
    panel?.objective !== undefined ? orderedAgents(panel.objective) : [];
  /** The listed objectives, in the order of this visit. */
  const rows = (): ObjectiveRow[] => panel?.objectives?.objectives ?? [];
  const selected = () => rows().find(({ key }) => key === selectedObjective);
  /** Puts what the read that began as `number` gave on screen, the list in the order it has. */
  const take = (next: OrcaPanel, number: number): void => {
    panel = next;
    if (next.objectives) {
      listedAt = number;
      const { objectives } = next.objectives;
      const keys = objectives.map(({ key }) => key);
      order = [
        ...order.filter((key) => keys.includes(key)),
        ...keys.filter((key) => !order.includes(key)),
      ];
      const at = (row: ObjectiveRow) => order.indexOf(row.key);
      panel = {
        objectives: {
          ...next.objectives,
          objectives: [...objectives].sort((a, b) => at(a) - at(b)),
        },
      };
    }
    detail = next.objective?.view.key ?? null;
  };
  /**
   * The list has a cursor from the start, on the objective they are in, else
   * on its first row. Only the user moves it: when its row is gone, there is
   * none until they do.
   */
  const point = (): void => {
    if (!pointed)
      selectedObjective ??= (rows().find(({ current }) => current) ?? rows()[0])
        ?.key;
    pointed = true;
    focus = "objectives";
  };
  /** Whether the screen is the list rather than one objective. */
  const listing = () => panel !== undefined && panel.objective === undefined;
  /**
   * Whether something else than what is on screen was asked for and is still
   * read. What is on screen takes no key then, but Escape, which leaves.
   */
  const opening = () => detail !== (panel?.objective?.view.key ?? null);
  /** What a replay was read at: a recording that grew or ended is read again. */
  const stampOf = (agent: RecordingSummary): string =>
    `${agent.status}:${agent.endedAt ?? ""}`;
  /** What was read of the objective under the cursor of the list. */
  const selectedStatus = (): SelectedStatus | undefined => {
    const row = listing() ? selected() : undefined;
    const status = row && statuses.get(row.key);
    if (!row || !status) return undefined;
    const { at, read, failed } = status;
    if (!read) return { failed };
    const now = read.view.standing;
    return {
      read,
      running: runningAgents(read, getHost().liveAgent),
      // On every change both are read, and either may come first.
      behind:
        at < listedAt &&
        (now.word !== row.standing.word || now.detail !== row.standing.detail),
    };
  };
  /** The streaming usage of every running agent the registry still holds. */
  const liveUsage = (
    agents: readonly RecordingSummary[],
  ): Record<string, TokenUsage> => {
    const host = getHost();
    const usage: Record<string, TokenUsage> = {};
    for (const agent of agents) {
      if (agent.status !== "running") continue;
      const live = host.liveAgent(agent.id);
      // One that has reported nothing yet is unreported, not zero.
      if (live?.transcript.usageReported)
        usage[agent.id] = live.transcript.usage;
    }
    return usage;
  };
  const view = (): PanelView => {
    const status = selectedStatus();
    return {
      focus,
      selectedItem,
      selectedAgent,
      selectedObjective,
      now: Date.now(),
      liveUsage: liveUsage((panel?.objective ?? status?.read)?.spent ?? []),
      status,
    };
  };

  const drawing = (mode: ModeContext): TranscriptViewOptions => ({
    requestRender: () => mode.requestRender(),
    toolsExpanded,
    hideThinking,
  });
  /** The transcript on screen, live or replayed. */
  const transcript = () => live?.view ?? replayed?.view;
  /** Whether a new read of `agent` has to wait: the user is scrolled up in the last. */
  const heldBack = (agent: string): boolean => {
    if (replayed?.agent !== agent || replayed.view?.following !== false)
      return false;
    replayed.behind = true;
    return true;
  };

  /**
   * Replays the selected agent's recording while the transcript detail
   * shows it. One read at a time: a result for an agent the cursor has left
   * is dropped and the read is issued again for the one it is on. A replay
   * is kept until the listing says its recording ended or changed status;
   * one still running elsewhere is read again on every refresh, but not while
   * the user is scrolled up in it: that waits until they follow again.
   */
  const loadTail = (mode: ModeContext): void => {
    const agent = agents().find((entry) => entry.id === selectedAgent);
    if (agent === undefined || !tailOpen) return;
    // A live agent's transcript streams; its recording is not read.
    if (live?.agent === agent.id) return;
    const stamp = stampOf(agent);
    const last = landed ?? replayed;
    if (
      last?.agent === agent.id &&
      last.stamp === stamp &&
      agent.status !== "running"
    )
      return;
    if (heldBack(agent.id) || tailPending) return;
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
        // The user scrolled up while it was read.
        if (heldBack(agent.id)) return;
        landed = { agent: agent.id, stamp, session };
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

  /** Puts what was read on screen, unless the user has scrolled up since. */
  const showLanded = (mode: ModeContext): void => {
    if (landed === undefined) return;
    const { agent, stamp, session } = landed;
    landed = undefined;
    if (heldBack(agent)) return;
    closeReplay();
    replayed = {
      agent,
      stamp,
      view: session && getHost().createTranscriptView(session, drawing(mode)),
    };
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
      const view = host.createTranscriptView(agent, drawing(mode));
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
   * A selection whose row vanished is cleared, never moved to a neighbour, and
   * the focus stays: Enter was not meant for what it does without one. A
   * transcript whose agent vanished is popped, back to the overview.
   */
  const settle = (mode: ModeContext): void => {
    if (!items().some((item) => item.id === selectedItem)) {
      selectedItem = undefined;
    }
    if (!agents().some((agent) => agent.id === selectedAgent)) {
      selectedAgent = undefined;
      closeReplay();
      if (tailOpen) definition.screens.pop(mode);
    }
    if (listing() && !selected()) {
      selectedObjective = undefined;
    }
  };

  /**
   * Reads the panel again without blanking it, one read at a time: what is
   * shown changed, or something else is to be shown.
   */
  const reread = (mode: ModeContext): void => {
    if (rereading) {
      again = true;
      return;
    }
    const { host, isCurrent } = guard();
    const asked = detail;
    const at = ++begun;
    rereading = true;
    again = false;
    host
      .readPanel(mode.ctx, asked, true)
      .then((next) => {
        if (!isCurrent()) return;
        rereading = false;
        // The user went on meanwhile.
        if (asked !== detail) return reread(mode);
        if (next.convertible) return;
        const changed = next.objective?.view.key !== panel?.objective?.view.key;
        take(next, at);
        if (changed) {
          definition.screens.reset(mode);
          focus = undefined;
          selectedItem = undefined;
          selectedAgent = undefined;
          closeReplay();
        }
        settle(mode);
        if (listing()) point();
        else syncTranscript(mode);
        mode.requestRender();
        if (again) reread(mode);
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        rereading = false;
        // The next publish tries again; `r` reports a failure. What was asked
        // for and does not read leaves what is on screen.
        if (opening()) {
          detail = panel?.objective?.view.key ?? null;
          tell(mode.ctx, errorMessage(error), "error");
          // Whose status is followed again.
          mode.requestRender();
        }
        if (again) reread(mode);
      });
  };

  /** Shows objective `next`, or for null all of them. */
  const show = (next: string | null, mode: ModeContext): void => {
    detail = next;
    leaveStatus();
    reread(mode);
  };

  /**
   * Reads the status that is on screen. One read at a time: what changes, or
   * where the cursor goes, while one is out is read after it. A failure is
   * said in its place, and the next change tries again.
   */
  const readStatus = (mode: ModeContext): void => {
    const key = watched;
    if (key === undefined || !listing()) return;
    if (reading) {
      wanted = true;
      return;
    }
    const { host, isCurrent } = guard();
    const at = ++begun;
    const from = left;
    reading = true;
    wanted = false;
    const land = (came: { read: ObjectivePanel } | { failed: string }) => {
      if (!isCurrent() || from !== left) return;
      reading = false;
      statuses.set(key, { at, ...came });
      mode.requestRender();
      if (wanted && resting === undefined) readStatus(mode);
    };
    statusOf ??= host.statusReader(mode.ctx);
    statusOf(key).then(
      (read) => land({ read }),
      (error: unknown) => land({ failed: errorMessage(error) }),
    );
  };

  /**
   * Follows which status the last frame had: a new one is read once the cursor
   * rests on it, and at once where there was none.
   */
  const watch = (key: string | undefined): void => {
    const mode = entered;
    if (key === watched || !mode) return;
    const moved = watched !== undefined;
    watched = key;
    clearTimeout(resting);
    resting = undefined;
    if (key === undefined) return;
    if (!moved) {
      readStatus(mode);
      return;
    }
    resting = setTimeout(() => {
      resting = undefined;
      readStatus(mode);
    }, REST_MS);
    resting.unref?.();
  };

  /**
   * What the user has on screen. A phase and a transcript cover the standing
   * of their objective.
   */
  const shown = (): Shown => {
    const one = detail ?? watched;
    return {
      standing: definition.screens.depth > 1 ? [] : visible,
      ...(one === undefined ? {} : { detail: one }),
    };
  };

  /** Follows, for this visit, whether anything that is shown changed. */
  const observe = (mode: ModeContext): void => {
    unsubscribe?.();
    const { host, isCurrent } = guard();
    unsubscribe = host.subscribeObjectives(
      () => {
        if (!isCurrent() || panel === undefined) return;
        reread(mode);
        if (resting === undefined) readStatus(mode);
      },
      shown,
      // Its clocks go on while nothing changes.
      () => {
        if (isCurrent() && watched !== undefined) mode.requestRender();
      },
    );
  };

  /** Reads everything, and the list in its order anew. */
  const load = (mode: ModeContext): void => {
    entered = mode;
    request++;
    unsubscribe?.();
    unsubscribe = undefined;
    const { host, isCurrent } = guard();
    // Taken at the key: what comes of it goes where that was pressed.
    const { target } = mode;
    panel = undefined;
    order = kept?.order ?? [];
    kept = undefined;
    closeStatus();
    // Read again whatever it was read at, but on screen until that is there.
    landed = undefined;
    if (replayed) replayed.stamp = "";
    tailPending = false;
    rereading = false;
    again = false;
    const at = ++begun;
    mode.requestRender();
    host
      .readPanel(mode.ctx, detail)
      .then((next) => {
        if (!isCurrent()) return;
        if (next.convertible) {
          // The verb's own before/after confirm is the prompt: consent stays
          // in one place, and declining leaves the checkout untouched.
          mode.switchTo("normal");
          void target.deliver("/worktree init");
          return;
        }
        take(next, at);
        settle(mode);
        if (listing()) point();
        else loadTail(mode);
        observe(mode);
        mode.requestRender();
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        tell(mode.ctx, errorMessage(error), "error");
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
   * Moves the cursor in whichever list can take it: the objectives, the
   * phases while they have focus, otherwise the agents.
   */
  const move = (delta: 1 | -1, mode: ModeContext): void => {
    if (panel === undefined) return;
    if (listing()) {
      const next = step(
        rows().map(({ key }) => key),
        selectedObjective,
        delta,
      );
      if (next === undefined) return;
      focus = "objectives";
      selectedObjective = next;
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
    /** The rows the last frame gave them. */
    let room = 0;
    const scroll = (by: Scroll): void => {
      const rows = scrollRows(by, room - 2);
      if (rows === "start") offset = 0;
      else if (rows === "end") offset = Number.MAX_SAFE_INTEGER;
      else offset = Math.max(0, offset + rows);
    };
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
        const by = scrollKey(data);
        if (by) scroll(by);
        mode.requestRender();
      },
      scroll,
      render(width, height, theme) {
        const lines = details.flatMap((text) =>
          wrapTextWithAnsi(stripVTControlCharacters(text), Math.max(1, width)),
        );
        room = Math.max(0, height - 2);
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
          hints(`${SCROLL_HINT} · esc back`, width, theme),
        ].slice(0, height);
      },
    };
  }
  /** The selected agent's transcript, following the cursor. */
  const transcriptScreen = (): Screen => {
    let visit: ModeContext | undefined;
    /** The rows the last frame gave it. */
    let rows = 0;
    const scroll = (by: Scroll): void => {
      const view = transcript();
      if (view) scrollView(view, by, rows);
    };
    return {
      onEnter(mode) {
        visit = mode;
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
        const by = scrollKey(data);
        if (by) scroll(by);
        else if (matchesKey(data, "tab")) return moveAgent(1, mode);
        else if (matchesKey(data, "shift+tab")) return moveAgent(-1, mode);
        else if (data === "r") return load(mode);
        else if (matchesKey(data, "ctrl+o")) {
          toolsExpanded = !toolsExpanded;
          transcript()?.setToolsExpanded(toolsExpanded);
        } else if (data === "t") {
          hideThinking = !hideThinking;
          transcript()?.setHideThinking(hideThinking);
        } else return;
        mode.requestRender();
      },
      scroll,
      render(width, height, theme) {
        if (visit) showLanded(visit);
        const drawn = view();
        // Inside the section's borders and its one-column indent, over the hints.
        rows = Math.max(1, Math.floor(height) - 3);
        const inner = [Math.max(1, Math.floor(width) - 3), rows] as const;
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
          // Whatever made it follow again, a frame comes after it.
          if (replayed.behind && replayed.view?.following) {
            replayed.behind = false;
            if (visit) loadTail(visit);
          }
        }
        drawn.scrolled = transcript()?.following === false;
        return renderTranscript(panel, drawn, width, height, theme);
      },
    };
  };

  /**
   * Does what a key asks for by an `/obj` line, as `:obj` does where the user
   * is. The view closes, for what comes of it is said in the chat.
   */
  const act = (line: string, mode: ModeContext): void => {
    const { target } = mode;
    mode.switchTo("normal");
    dispatch("obj", line, target);
  };
  const goIn = (key: string, loaded: boolean, mode: ModeContext): void => {
    if (!loaded) {
      act(`/obj open ${key}`, mode);
      return;
    }
    // This Pi's own conversation is the objective's.
    mode.switchTo("normal");
    leaveRoom();
  };
  const stop = (key: string, hosted: boolean, mode: ModeContext): void => {
    const line = `/obj close ${key}`;
    if (!hosted) {
      act(line, mode);
      return;
    }
    // It may ask first, over this view, which is back once it is answered.
    kept = {
      order,
      detail,
      ...(selectedObjective === undefined
        ? {}
        : { selected: selectedObjective }),
    };
    dispatch("obj", line, mode.target);
  };

  const overview = (): Screen => ({
    onEscape(mode) {
      // From the list Escape leaves the mode.
      kept = undefined;
      if (panel === undefined || opening() || listing()) return false;
      if (focus === undefined) {
        selectedObjective ??= panel.objective?.view.key;
        show(null, mode);
        return true;
      }
      if (focus === "items") selectedItem = undefined;
      if (focus === "agents") selectedAgent = undefined;
      focus = undefined;
      mode.requestRender();
      return true;
    },
    handleInput(data, mode) {
      // No question came after all.
      kept = undefined;
      // A read that hangs can be begun anew; nothing else is there to act on.
      if (panel === undefined && data === "r") return load(mode);
      if (panel === undefined || opening()) return;
      if (isDown(data)) return move(1, mode);
      if (isUp(data)) return move(-1, mode);
      if (data === "r") return load(mode);
      if (data === "c") {
        const { target } = mode;
        mode.switchTo("normal");
        void target.deliver("/orca config");
        return;
      }
      const view = panel.objective?.view;
      const on = view ?? selected();
      if (on === undefined) return;
      if (data === "x") return stop(on.key, on.hosted, mode);
      if (data === "a") return act(`/obj archive ${on.key}`, mode);
      if (view === undefined) {
        if (matchesKey(data, "enter")) goIn(on.key, on.loaded, mode);
        else if (data === "d") show(on.key, mode);
        return;
      }
      if (data === "i") {
        const phases = items();
        if (phases.length === 0) return;
        focus = "items";
        if (!phases.some((item) => item.id === selectedItem))
          selectedItem = phases[0]?.id;
        mode.requestRender();
        return;
      }
      if (!matchesKey(data, "enter")) return;
      if (focus === undefined) goIn(on.key, on.loaded, mode);
      else if (focus === "items") {
        const phase = view.phases.find((p) => p.id === selectedItem);
        if (phase) definition.screens.push(phaseScreen(view.key, phase), mode);
      } else if (selectedAgent !== undefined)
        definition.screens.push(transcriptScreen(), mode);
    },
    render(width, height, theme) {
      const { lines, standing, status } = renderOverview(
        panel,
        view(),
        width,
        height,
        theme,
      );
      visible = standing;
      // Once another screen is asked for, no status is to come.
      watch(opening() ? undefined : status);
      return lines;
    },
  });

  const definition = createScreenMode({
    name: "obj",
    entryKey: "o",
    color: ACCENT,
    inRoom: true,
    root: overview,
    onEnter: (mode) => {
      reset();
      // Back from the question that stopping one asks: as it was left.
      detail = kept?.detail;
      selectedObjective = kept?.selected;
      pointed = kept !== undefined;
      load(mode);
    },
    onExit: reset,
  });
  return Object.assign(definition, { reset });
}
