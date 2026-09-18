import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type { ModeContext, ModeDefinition } from "../../core/modal/api.ts";
import type { PickItem } from "../../core/picker/api.ts";
import { type AgentMetadata, listAgents } from "../../core/subagents/api.ts";
import { locateRepo, worktrees } from "../../core/worktree/api.ts";
import {
  activeRun,
  type Manifest,
  progress,
  repository,
  runChoices,
  runWorktree,
  view,
} from "../../workflows/orca/api.ts";
import {
  type Band,
  type Focus,
  orderedAgents,
  type PanelView,
  renderPanel,
  TAIL_LINES,
} from "./panel.ts";

export {
  type Band,
  elapsed,
  eventDetail,
  type Focus,
  type Liveness,
  liveness,
  orderedAgents,
  type PanelView,
  renderPanel,
  statusWord,
  TAIL_LINES,
} from "./panel.ts";

/** One run's projection, as `view()` builds it and the `progress` store carries it. */
export type RunState = ReturnType<typeof view>;

/** How much of a transcript's end is read for its tail. */
const TAIL_BYTES = 32 * 1024;

/** The selected run: its frozen manifest, its live projection, and its agents. */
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

/** Everything the panel draws, read in one go when the mode opens or refreshes. */
export interface OrcaPanel {
  run?: RunPanel;
  /** The selectable runs, drawn instead of a run while none is selected. */
  runs: PickItem[];
  /**
   * The session is in a conventional checkout rather than the bare layout,
   * so there is nothing to draw and `/worktree init` could convert it.
   */
  convertible?: boolean;
}

/**
 * What the mode needs from the world: the reader, the agents listing, a
 * transcript tail reader, the live run states, and a way to send an
 * `/orca …` or `/worktree …` line into the session. The registered mode
 * reads a live host from a `globalThis` anchor rather than closing over a
 * `pi` that a session replacement leaves stale; the `progress` store is
 * recreated by every replacement too, so it is reached through the host and
 * subscribed to per visit, never held across sessions.
 */
export interface OrcaModeHost {
  readPanel(ctx: ExtensionContext): Promise<OrcaPanel>;
  listAgents(dir: string): AgentMetadata[];
  readTail(file: string, lines: number): Promise<string[]>;
  /** Observes the run states the workflow publishes; returns the unsubscribe. */
  subscribe(listener: (states: RunState[]) => void): () => void;
  dispatch(line: string): void;
}

const HOST_KEY: unique symbol = Symbol.for("orca.pi/orca-host");

export function installOrcaModeHost(pi: ExtensionAPI): void {
  const holder = globalThis as Record<symbol, OrcaModeHost | undefined>;
  holder[HOST_KEY] = {
    readPanel: (ctx) => readPanel(pi, ctx),
    listAgents,
    readTail,
    subscribe: (listener) => progress.subscribe(listener),
    dispatch: (line) => {
      pi.sendUserMessage(line, { expandPromptTemplates: true });
    },
  };
}

export function orcaModeHost(): OrcaModeHost {
  const host = (globalThis as Record<symbol, OrcaModeHost | undefined>)[
    HOST_KEY
  ];
  if (host === undefined) {
    throw new Error("orca mode host is not installed");
  }
  return host;
}

/**
 * Reads the selected run through the workflow's api: the manifest the
 * session branch names, its projection, its base worktree resolved against
 * the `worktrees` store, and its agent sidecars. Without a selected run it
 * reads the same attention-first list the picker offers. A conventional
 * checkout reads as convertible instead of failing, so the mode can offer
 * the conversion; anywhere else outside the layout throws the reason.
 * Everything here already exists on disk or in a store; nothing is written.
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
  const manifest = activeRun(ctx, repo);
  if (manifest === undefined) return { runs: runChoices(repo) };
  const state = view(manifest);
  const run: RunPanel = { manifest, state, agents: listAgents(state.agents) };
  const snapshot = worktrees.get();
  if (snapshot !== undefined) {
    try {
      run.worktree = runWorktree(manifest, snapshot)?.path;
    } catch (error) {
      run.worktreeProblem =
        error instanceof Error ? error.message : String(error);
    }
  }
  return { run, runs: [] };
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
 * The `orca` mode: entered with `o` from normal mode, it shows the selected
 * run above the input: identity and worktree, one row per work item, and
 * one band cycled with Tab between the agents, the Orca events, and an
 * agent's transcript tail. The panel is read when the mode opens and on
 * `r`; between reads it follows the `progress` store the workflow publishes
 * at one hertz or better, keeping the last entry it saw when a publish
 * omits the run. Without a selected run it lists the runs instead; in a
 * conventional checkout it sends `/worktree init` and leaves, so the verb's
 * confirm is the offer to convert. Keys
 * that act turn into `/orca …` and `/worktree …` lines sent through the
 * host, and the mode pops back to normal so the command's own dialogs and
 * notifications are visible. It never runs git, reads a directory on a
 * timer, or calls the controller; cancellation stays with the `orca_run`
 * tool in the conversation.
 */
export function createOrcaMode(
  getHost: () => OrcaModeHost = orcaModeHost,
): ModeDefinition & { reset(): void } {
  let panel: OrcaPanel | undefined;
  let focus: Focus | undefined;
  let selectedItem: string | undefined;
  let selectedAgent: string | undefined;
  let selectedRun: string | undefined;
  let transcript: PanelView["transcript"];
  let tailPending = false;
  let request = 0;
  let unsubscribe: (() => void) | undefined;
  // The band is a preference: it survives a visit.
  let band: Band = "agents";

  // Also called by session_start: the registry outlives the editor, host, and store.
  const reset = (): void => {
    request++;
    unsubscribe?.();
    unsubscribe = undefined;
    panel = undefined;
    focus = undefined;
    selectedItem = undefined;
    selectedAgent = undefined;
    selectedRun = undefined;
    transcript = undefined;
    tailPending = false;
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

  const items = () => panel?.run?.state.items ?? [];
  const agents = () =>
    panel?.run === undefined
      ? []
      : orderedAgents(panel.run.agents, panel.run.state);
  const runs = () => panel?.runs ?? [];
  const agentFile = (run: RunPanel, agent: AgentMetadata): string =>
    agent.outputFile ?? path.join(run.state.agents, `${agent.id}.txt`);

  /** A selection whose row vanished is cleared, never moved to a neighbour. */
  const settle = (): void => {
    if (!items().some((item) => item.id === selectedItem)) {
      selectedItem = undefined;
      if (focus === "items") focus = undefined;
    }
    if (!agents().some((agent) => agent.id === selectedAgent)) {
      selectedAgent = undefined;
      transcript = undefined;
      if (focus === "agents") focus = undefined;
      if (band === "transcript") band = "agents";
    }
    if (!runs().some((run) => run.value === selectedRun)) {
      selectedRun = undefined;
      if (focus === "runs") focus = undefined;
    }
  };

  /**
   * Reads the selected agent's tail when the transcript band shows it. One
   * read at a time: a result for an agent the cursor has left is dropped
   * and the read is issued again for the one it is on.
   */
  const loadTail = (mode: ModeContext): void => {
    const run = panel?.run;
    const agent = agents().find((entry) => entry.id === selectedAgent);
    if (run === undefined || agent === undefined || band !== "transcript") {
      return;
    }
    if (tailPending) return;
    const { host, isCurrent } = guard();
    tailPending = true;
    host
      .readTail(agentFile(run, agent), TAIL_LINES)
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
        // An unreadable transcript is a blank band, never a toast.
        if (isCurrent()) tailPending = false;
      });
  };

  /** Follows the workflow's publishes for the selected run, for this visit. */
  const observe = (mode: ModeContext): void => {
    unsubscribe?.();
    const { host, isCurrent } = guard();
    unsubscribe = host.subscribe((states) => {
      if (!isCurrent()) return;
      const run = panel?.run;
      if (run === undefined || panel === undefined) return;
      const next = states.find((state) => state.id === run.manifest.id);
      // The controller's owned-only publish omits runs owned elsewhere;
      // the workflow timer's next tick carries them again.
      if (next === undefined) return;
      panel = {
        ...panel,
        run: { ...run, state: next, agents: host.listAgents(next.agents) },
      };
      settle();
      loadTail(mode);
      mode.requestRender();
    });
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
        settle();
        if (next.run === undefined) {
          // The run list is all there is: the cursor starts on its first row.
          if (selectedRun === undefined) selectedRun = next.runs[0]?.value;
          focus = selectedRun === undefined ? undefined : "runs";
        } else {
          observe(mode);
          loadTail(mode);
        }
        mode.requestRender();
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        mode.ctx.ui.notify(String(error), "error");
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

  /**
   * Moves the cursor in whichever list can take it: the run list while no
   * run is selected, the items table while it has focus, otherwise the
   * agents (also from the transcript band, which then follows the cursor).
   * The events band has no cursor.
   */
  const move = (delta: 1 | -1, mode: ModeContext): void => {
    if (panel === undefined) return;
    if (panel.run === undefined) {
      const next = step(
        runs().map((run) => run.value),
        selectedRun,
        delta,
      );
      if (next === undefined) return;
      focus = "runs";
      selectedRun = next;
    } else if (focus === "items") {
      selectedItem = step(
        items().map((item) => item.id),
        selectedItem,
        delta,
      );
    } else {
      if (band === "events") return;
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
        loadTail(mode);
      }
    }
    mode.requestRender();
  };

  /** Agents → events → transcript (once an agent is selected) → agents. */
  const cycle = (mode: ModeContext): void => {
    if (panel?.run === undefined) return;
    const order: Band[] =
      selectedAgent === undefined
        ? ["agents", "events"]
        : ["agents", "events", "transcript"];
    band = order[(order.indexOf(band) + 1) % order.length] ?? "agents";
    if (band === "transcript") {
      transcript = undefined;
      loadTail(mode);
    }
    mode.requestRender();
  };

  return {
    name: "orca",
    entryKey: "o",
    color: "accent",
    reset,
    onEnter: (mode) => {
      reset();
      // The selection is gone with the visit, so a transcript cannot be up.
      if (band === "transcript") band = "agents";
      load(mode);
    },
    onExit: reset,
    onEscape: (mode) => {
      // The run list is the whole empty state: Escape leaves the mode.
      if (focus === undefined || focus === "runs") return false;
      if (focus === "items") selectedItem = undefined;
      if (focus === "agents") {
        selectedAgent = undefined;
        transcript = undefined;
        if (band === "transcript") band = "agents";
      }
      focus = undefined;
      mode.requestRender();
      return true;
    },
    handleInput(data, mode) {
      if (data === "j" || matchesKey(data, "down")) {
        move(1, mode);
        return;
      }
      if (data === "k" || matchesKey(data, "up")) {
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
      if (matchesKey(data, "tab")) {
        cycle(mode);
        return;
      }
      const act = (line: string): void => {
        getHost().dispatch(line);
        mode.switchTo("normal");
      };
      if (data === "l") {
        act("/orca list");
        return;
      }
      if (data === "a") {
        if (panel?.run !== undefined) act("/orca archive");
        return;
      }
      if (data === "c") {
        act("/orca config");
        return;
      }
      if (!matchesKey(data, "enter") || panel === undefined) return;
      if (panel.run === undefined) {
        // Selecting a run is the same selection `/orca list` makes, id given.
        if (focus === "runs" && selectedRun !== undefined) {
          act(`/orca list ${selectedRun}`);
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
        band = "transcript";
        transcript = undefined;
        loadTail(mode);
        mode.requestRender();
      }
      // Anything else is swallowed; Escape uses the separate modal hook.
    },
    renderAbove(width, theme) {
      return renderPanel(
        panel,
        {
          focus,
          selectedItem,
          selectedAgent,
          selectedRun,
          band,
          transcript,
          now: Date.now(),
        },
        width,
        theme,
      );
    },
  };
}
