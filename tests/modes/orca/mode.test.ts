import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  initTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ModeContext } from "../../../src/core/modal/api.ts";
import {
  createTranscriptView,
  type LiveAgent,
  type LiveListener,
} from "../../../src/core/subagents/api.ts";
import {
  createOrcaMode,
  type OrcaModeHost,
  type OrcaPanel,
  type RunState,
  readPanel,
  readTail,
} from "../../../src/modes/orca/mode.ts";
import { refreshWorktrees } from "../../../src/session/worktrees/api.ts";
import type { Manifest } from "../../../src/workflows/orca/api.ts";
import { createConventionalRepo, exec } from "../../core/worktree/fixture.ts";
import { fixture, retainBaseWorktree } from "../../workflows/orca/fixture.ts";
import {
  agent,
  agents,
  NOW,
  OBJECTIVE_KEY,
  objectiveList,
  objectivePanel,
  panel,
  RUN_ID,
  runList,
  state,
} from "./fixture.ts";

/** The run this session has selected, when a test picks one. */
const selected = vi.hoisted(() => ({
  manifest: undefined as Manifest | undefined,
}));

vi.mock("../../../src/workflows/orca/api.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../src/workflows/orca/api.ts")>();
  return {
    ...original,
    activeRun: (repo: Parameters<typeof original.activeRun>[0]) =>
      selected.manifest ?? original.activeRun(repo),
  };
});

const theme = {
  fg: (_: string, text: string) => text,
  bg: (_role: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
  colors: {},
} as unknown as Theme;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A stand-in for the live registry: agents by id, leases counted, and an
 * eviction that, like the real one, waits for every lease to be released.
 */
class FakeLive {
  agents = new Map<string, LiveAgent>();
  leases = new Map<string, number>();
  gone = new Set<string>();
  listeners = new Set<{ sessionId: string; listener: LiveListener }>();
  /** Evictions asked for while leased, applied on the last release. */
  pending = new Set<string>();

  liveAgent = (id: string): LiveAgent | undefined =>
    this.gone.has(id) ? undefined : this.agents.get(id);

  subscribeLive = (sessionId: string, listener: LiveListener) => {
    const subscription = { sessionId, listener };
    this.listeners.add(subscription);
    return () => {
      this.listeners.delete(subscription);
    };
  };

  retainLive = (id: string) => {
    this.leases.set(id, (this.leases.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.leases.get(id) ?? 1) - 1;
      this.leases.set(id, left);
      if (left === 0 && this.pending.delete(id)) this.drop(id);
    };
  };

  /** Hidden at once, as a dismissal is. */
  dismiss(id: string): void {
    this.gone.add(id);
    this.notify(id);
  }

  /** Evicted now, or once the last lease goes. */
  evict(id: string): void {
    if ((this.leases.get(id) ?? 0) > 0) this.pending.add(id);
    else this.drop(id);
  }

  private drop(id: string): void {
    this.agents.delete(id);
    this.notify(id);
  }

  notify(id: string): void {
    for (const { listener } of [...this.listeners]) listener(new Set([id]));
  }
}

/** A live agent with one settled reply saying `text`. */
function liveAgent(id: string, text: string): LiveAgent {
  return {
    id,
    name: "implement",
    description: "",
    sessionId: "s1",
    model: null,
    cwd: "/r/orca-two-files-W1",
    status: "running",
    startedAt: 0,
    transcript: {
      entries: [
        {
          id: 1,
          rev: 1,
          kind: "assistant",
          streaming: true,
          message: {
            role: "assistant",
            content: [{ type: "text", text }],
            api: "faux",
            provider: "faux",
            model: "scripted",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            stopReason: "pending",
            timestamp: 0,
          },
        },
      ],
      rev: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      bytes: 0,
    },
  };
}

beforeAll(() => {
  initTheme("dark");
});
function deferred() {
  let resolve!: (panel: OrcaPanel) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<OrcaPanel>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function setup(initial: OrcaPanel = panel()) {
  const dispatch = vi.fn();
  const readPanel = vi.fn(async (_ctx: ExtensionContext) => initial);
  const listAgents = vi.fn((_dir: string) => agents());
  const readTail = vi.fn(async (_file: string, _lines: number) => [
    "line one",
    "line two",
  ]);
  const listeners = new Set<(states: RunState[]) => void>();
  const subscribe = vi.fn((listener: (states: RunState[]) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  const objectiveListeners = new Set<() => void>();
  const subscribeObjectives = vi.fn((listener: () => void) => {
    objectiveListeners.add(listener);
    return () => {
      objectiveListeners.delete(listener);
    };
  });
  const live = new FakeLive();
  const liveHost = {
    subscribeObjectives,
    liveAgent: live.liveAgent,
    subscribeLive: live.subscribeLive,
    retainLive: live.retainLive,
    createTranscriptView,
  };
  let host: OrcaModeHost = {
    dispatch,
    readPanel,
    listAgents,
    readTail,
    subscribe,
    ...liveHost,
  };
  const def = createOrcaMode(() => host);
  const notify = vi.fn();
  const mode: ModeContext = {
    ctx: { cwd: "/r", ui: { notify } } as unknown as ExtensionContext,
    switchTo: vi.fn(() => def.onExit?.(mode)),
    passthrough: vi.fn(),
    requestRender: vi.fn(),
    submit: vi.fn(),
    autocomplete: undefined,
  };
  const send = (key: string) => def.handleInput(key, mode);
  /** The screen at 100×40, its blank fill rows trimmed away. */
  const render = () =>
    def.renderScreen?.(100, 40, theme).join("\n").trimEnd() ?? "";
  const enter = async () => {
    def.onEnter?.(mode);
    await flush();
  };
  const publish = (states: RunState[]) => {
    for (const listener of listeners) listener(states);
  };
  const signal = () => {
    for (const listener of objectiveListeners) listener();
  };
  return {
    def,
    mode,
    send,
    render,
    enter,
    publish,
    signal,
    listeners,
    objectiveListeners,
    subscribeObjectives,
    dispatch,
    readPanel,
    listAgents,
    readTail,
    subscribe,
    notify,
    live,
    replaceHost: () => {
      host = {
        dispatch,
        readPanel,
        listAgents,
        readTail,
        subscribe,
        ...liveHost,
      };
    },
  };
}
const implementFile = `/r/.orca/pi/runs/${RUN_ID}/agents/20260901-100000-implement-abc123.txt`;
const planFile = `/r/.orca/pi/runs/${RUN_ID}/agents/20260901-095000-plan-def456.txt`;

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/orca-host")
  ];
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("orca cursor and screens", () => {
  it("opens on the run without a cursor, subscribed to the store", async () => {
    const t = setup();
    expect(t.def.entryKey).toBe("o");
    await t.enter();
    const drawn = t.render();
    expect(drawn).toContain("Two files");
    expect(drawn).toContain("Work items");
    expect(drawn).toContain("Agents");
    expect(drawn).toContain("running    3m12s");
    expect(drawn).not.toContain("›");
    expect(t.readPanel).toHaveBeenCalledExactlyOnceWith(t.mode.ctx);
    expect(t.subscribe).toHaveBeenCalledOnce();
    for (const key of ["\r", "x", "q", "z", "d"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });

  it("moves the agent cursor with j/k and arrows, i focuses items, Escape clears then leaves", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    expect(t.render()).toContain("› implement");
    t.send("j");
    expect(t.render()).toContain("› plan");
    t.send("j");
    expect(t.render()).toContain("› implement");
    t.send("\x1b[A");
    expect(t.render()).toContain("› plan");
    t.send("\x1b[B");
    expect(t.render()).toContain("› implement");
    t.send("i");
    expect(t.render()).toContain("› W1");
    expect(t.render()).not.toContain("› implement");
    t.send("j");
    expect(t.render()).toContain("› W2");
    t.send("k");
    expect(t.render()).toContain("› W1");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    // The agent selection was kept behind the items focus; i returns to W1.
    t.send("i");
    expect(t.render()).toContain("› W1");
  });

  it("opens the transcript on Enter and pops it on Escape", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("Transcript · implement");
    expect(t.render()).toContain("loading…");
    expect(t.render()).not.toContain("Work items");
    await flush();
    expect(t.render()).toContain("line one");
    // The tail is read as tall as the last frame, 40 rows here.
    expect(t.readTail).toHaveBeenCalledExactlyOnceWith(implementFile, 40);
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    expect(t.render()).toContain("› implement");
    // The next Escape clears the cursor on the overview, the one after leaves.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it("reads the tail as tall as the last transcript frame", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    t.def.renderScreen?.(100, 12, theme);
    await flush();
    t.send("j");
    await flush();
    expect(t.readTail).toHaveBeenLastCalledWith(planFile, 12);
  });

  it("streams a live agent's transcript on its own events, with no publish", async () => {
    const t = setup();
    const agent = liveAgent("20260901-100000-implement-abc123", "Reading");
    t.live.agents.set(agent.id, agent);
    await t.enter();
    t.send("j");
    t.send("\r");
    expect(t.render()).toContain("Transcript · implement · live");
    expect(t.render()).toContain("Reading");
    expect(t.readTail).not.toHaveBeenCalled();
    expect(t.live.leases.get(agent.id)).toBe(1);

    const entry = agent.transcript.entries[0];
    if (entry?.kind !== "assistant") throw new Error("no reply");
    const block = entry.message.content[0];
    if (block?.type === "text") block.text = "Reading the spec closely";
    entry.rev = 2;
    t.mode.requestRender = vi.fn();
    t.live.notify(agent.id);
    expect(t.mode.requestRender).toHaveBeenCalled();
    expect(t.render()).toContain("Reading the spec closely");

    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.live.leases.get(agent.id)).toBe(0);
    expect(t.live.listeners.size).toBe(0);
  });

  it("moves between a live agent and one only on disk", async () => {
    const t = setup();
    const agent = liveAgent("20260901-100000-implement-abc123", "Reading");
    t.live.agents.set(agent.id, agent);
    await t.enter();
    t.send("j");
    t.send("\r");
    expect(t.render()).toContain("· live");
    t.send("j");
    await flush();
    expect(t.render()).toContain("Transcript · plan");
    expect(t.render()).not.toContain("· live");
    expect(t.render()).toContain("line one");
    expect(t.readTail).toHaveBeenLastCalledWith(planFile, 40);
    expect(t.live.leases.get(agent.id)).toBe(0);
    t.send("k");
    expect(t.render()).toContain("Transcript · implement · live");
    expect(t.live.leases.get(agent.id)).toBe(1);
  });

  it("falls back to the tail when the live agent is dismissed mid-view", async () => {
    const t = setup();
    const agent = liveAgent("20260901-100000-implement-abc123", "Reading");
    t.live.agents.set(agent.id, agent);
    await t.enter();
    t.send("j");
    t.send("\r");
    expect(t.render()).toContain("· live");
    t.live.dismiss(agent.id);
    await flush();
    expect(t.render()).not.toContain("· live");
    expect(t.render()).toContain("line one");
    expect(t.readTail).toHaveBeenCalledExactlyOnceWith(implementFile, 40);
    expect(t.live.leases.get(agent.id)).toBe(0);
  });

  it("keeps an agent both views lease until both release it", async () => {
    const t = setup();
    const agent = liveAgent("20260901-100000-implement-abc123", "Reading");
    t.live.agents.set(agent.id, agent);
    // The agents mode's pane holds its own lease on the same agent.
    const releaseAgentsMode = t.live.retainLive(agent.id);
    await t.enter();
    t.send("j");
    t.send("\r");
    t.live.evict(agent.id);
    expect(t.render()).toContain("· live");
    // The o view lets go; the a pane still holds it.
    t.def.onEscape?.(t.mode);
    expect(t.live.liveAgent(agent.id)).toBe(agent);
    t.send("\r");
    expect(t.render()).toContain("· live");
    t.def.onEscape?.(t.mode);
    releaseAgentsMode();
    expect(t.live.liveAgent(agent.id)).toBeUndefined();
    t.send("\r");
    await flush();
    expect(t.render()).not.toContain("· live");
    expect(t.render()).toContain("line one");
  });

  it("opens the events on e and pops them on Escape", async () => {
    const t = setup();
    await t.enter();
    t.send("e");
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("Events");
    expect(t.render()).toContain("W1/implement in w1");
    expect(t.render()).not.toContain("Agents");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("Agents");
    expect(t.render()).not.toContain("Events");
    // Without a run there are no events to open.
    const list = setup(runList());
    await list.enter();
    list.send("e");
    expect(list.def.screens.depth).toBe(1);
  });

  it("starts every visit on the overview, whatever was open", async () => {
    const t = setup();
    await t.enter();
    t.send("e");
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    t.send("j");
    t.send("\r");
    expect(t.render()).toContain("Transcript");
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(t.render()).toContain("Agents");
    expect(t.render()).not.toContain("›");
  });

  it("drops a tail that lands for an agent the cursor has left and reads the new one", async () => {
    const t = setup();
    await t.enter();
    const release: Array<(lines: string[]) => void> = [];
    t.readTail.mockImplementation(
      () =>
        new Promise((resolve) => {
          release.push(resolve);
        }),
    );
    t.send("j");
    t.send("\r");
    t.send("j");
    expect(t.readTail).toHaveBeenCalledTimes(1);
    release[0]?.(["implement output"]);
    await flush();
    expect(t.render()).not.toContain("implement output");
    expect(t.readTail).toHaveBeenCalledTimes(2);
    expect(t.readTail).toHaveBeenLastCalledWith(planFile, 40);
    release[1]?.(["plan output"]);
    await flush();
    expect(t.render()).toContain("plan output");
  });
});

describe("actions", () => {
  it("switches to the selected item's worktree on Enter, when it has one", async () => {
    const t = setup();
    await t.enter();
    t.send("i");
    t.send("\r");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/worktree switch orca-two-files-W1",
    );
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    await t.enter();
    t.send("i");
    t.send("j");
    t.send("\r");
    expect(t.dispatch).toHaveBeenCalledTimes(1);
    expect(t.mode.switchTo).toHaveBeenCalledTimes(1);
  });

  it("selects the highlighted run on Enter in the empty state", async () => {
    const t = setup(runList());
    await t.enter();
    t.send("j");
    t.send("\r");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/orca list other-run-0000000000ab",
    );
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    const empty = setup({ runs: [] });
    await empty.enter();
    expect(empty.render()).toContain("(no objectives · ");
    empty.send("j");
    empty.send("\r");
    expect(empty.render()).not.toContain("›");
    expect(empty.dispatch).not.toHaveBeenCalled();
  });

  it("opens the objective picker with l and the config with c anywhere, and archives with a only on a run or objective", async () => {
    const t = setup();
    await t.enter();
    t.send("l");
    expect(t.dispatch).toHaveBeenLastCalledWith("/orca open");
    await t.enter();
    t.send("a");
    expect(t.dispatch).toHaveBeenLastCalledWith("/orca archive");
    await t.enter();
    t.send("c");
    expect(t.dispatch).toHaveBeenLastCalledWith("/orca config");
    expect(t.mode.switchTo).toHaveBeenCalledTimes(3);
    const list = setup(runList());
    await list.enter();
    list.send("a");
    expect(list.dispatch).not.toHaveBeenCalled();
    list.send("l");
    expect(list.dispatch).toHaveBeenLastCalledWith("/orca open");
    await list.enter();
    list.send("c");
    expect(list.dispatch).toHaveBeenLastCalledWith("/orca config");
    expect(list.dispatch).toHaveBeenCalledTimes(2);
  });

  it("ignores Enter while loading", async () => {
    const t = setup();
    const pending = deferred();
    t.readPanel.mockReturnValueOnce(pending.promise);
    t.def.onEnter?.(t.mode);
    t.send("\r");
    t.send("i");
    t.send("\r");
    expect(t.dispatch).not.toHaveBeenCalled();
    pending.resolve(panel());
    await flush();
    expect(t.render()).toContain("Two files");
  });
});

describe("usage", () => {
  it("totals each agent once: live while it runs, its sidecar once settled", async () => {
    const spent = (input: number, cost: number) => ({
      input,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost,
    });
    const running = agent();
    const settled = agent({
      id: "20260901-095000-plan-def456",
      name: "plan",
      status: "completed",
      endedAt: "2026-09-01T10:00:00.000Z",
      usage: spent(100, 0.5),
    });
    const t = setup(panel({ agents: [running, settled] }));
    t.listAgents.mockReturnValue([running, settled]);
    // Both are still in the live registry; only the running one streams.
    for (const [entry, usage] of [
      [running, spent(40, 0.25)],
      [settled, spent(100, 0.5)],
    ] as const) {
      const live = liveAgent(entry.id, "hi");
      t.live.agents.set(entry.id, {
        ...live,
        transcript: { ...live.transcript, usage },
      });
    }
    await t.enter();
    const drawn = t.render();
    expect(drawn).toContain("usage ↑140 ↓0 $0.75");
    expect(drawn).not.toContain("unreported");
    expect(drawn).toContain("↑40 ↓0 $0.25");
    expect(drawn).toContain("↑100 ↓0 $0.50");
  });
});

describe("live updates", () => {
  it("follows the run's publishes and reads again when one omits it", async () => {
    const t = setup();
    await t.enter();
    t.listAgents.mockClear();
    t.publish([state({ phase: "Verification" })]);
    expect(t.render()).toContain("running  ·  verify");
    expect(t.listAgents).toHaveBeenCalledExactlyOnceWith(
      `/r/.orca/pi/runs/${RUN_ID}/agents`,
    );
    t.publish([state({ id: "other-run-0000000000ab", phase: "Setup" })]);
    // One read at a time, however many publishes omit the run.
    t.publish([]);
    expect(t.readPanel).toHaveBeenCalledTimes(2);
    await flush();
    expect(t.render()).toContain("running  ·  implement");
    expect(t.render()).not.toContain("·  setup");
    t.publish([state({ status: "owned-or-uncertain" })]);
    expect(t.render()).toContain("stale      3m12s");
    expect(t.render()).toContain("unobserved");
  });

  it("clears a vanished agent selection and pops its transcript", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.render()).toContain("Transcript");
    t.listAgents.mockReturnValue([]);
    t.publish([state()]);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    expect(t.render()).toContain("(no agents yet)");
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it("re-reads the tail on a publish while the transcript is up, one read at a time", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.readTail).toHaveBeenCalledTimes(1);
    t.publish([state()]);
    t.publish([state()]);
    expect(t.readTail).toHaveBeenCalledTimes(2);
    await flush();
    t.def.onEscape?.(t.mode);
    t.publish([state()]);
    expect(t.readTail).toHaveBeenCalledTimes(2);
  });

  it("clears a vanished item selection without moving it", async () => {
    const t = setup();
    await t.enter();
    t.send("i");
    t.send("j");
    expect(t.render()).toContain("› W2");
    t.publish([state({ items: [state().items[0] as RunState["items"][0]] })]);
    expect(t.render()).not.toContain("›");
    t.send("i");
    expect(t.render()).toContain("› W1");
  });

  it("r reads again and replaces the subscription", async () => {
    const t = setup();
    await t.enter();
    t.send("r");
    expect(t.render()).toBe("loading…");
    await flush();
    expect(t.readPanel).toHaveBeenCalledTimes(2);
    expect(t.subscribe).toHaveBeenCalledTimes(2);
    expect(t.listeners.size).toBe(1);
    t.def.onExit?.(t.mode);
    expect(t.listeners.size).toBe(0);
  });
});

describe("empty state and lifecycle", () => {
  it("lists the runs with the cursor on the first, wrapping with j/k", async () => {
    const t = setup(runList());
    await t.enter();
    expect(t.render()).toContain("Orca objectives");
    expect(t.render()).toContain("Legacy runs");
    expect(t.render()).toContain("› Two files");
    t.send("j");
    expect(t.render()).toContain("› Other run");
    t.send("j");
    expect(t.render()).toContain("› Two files");
    t.send("k");
    expect(t.render()).toContain("› Other run");
    expect(t.subscribe).toHaveBeenCalledOnce();
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    // Neither items nor events exist without a run: the keys do nothing.
    t.send("i");
    t.send("e");
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("› Other run");
  });

  it("refreshes the list on a publish while no run is selected, and routes a broken row", async () => {
    const t = setup(runList());
    await t.enter();
    t.send("j");
    const broken = {
      value: "broken:bad-run-0000000000ab",
      label: "✕ Bad run",
      description: "Corrupt or unreadable artifact · owned; not dismissable",
    };
    t.readPanel.mockResolvedValue({ runs: [...runList().runs, broken] });
    t.publish([]);
    await flush();
    expect(t.render()).toContain("✕ Bad run");
    expect(t.render()).toContain("owned; not dismissable");
    // The cursor stays on its row.
    expect(t.render()).toContain("› Other run");
    t.send("j");
    t.send("\r");
    expect(t.dispatch).toHaveBeenCalledWith(
      "/orca list broken:bad-run-0000000000ab",
    );
  });

  it("drops back to the list when the selected run leaves a publish", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.render()).toContain("Transcript");
    t.readPanel.mockResolvedValue(runList());
    t.publish([state({ id: "other-run-0000000000ab" })]);
    await flush();
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Orca objectives");
    expect(t.render()).toContain("› Two files");
  });

  it("reports a current failure and leaves the mode", async () => {
    const t = setup();
    t.readPanel.mockRejectedValue(new Error("boom"));
    await t.enter();
    expect(t.notify).toHaveBeenCalledWith("boom", "error");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    expect(t.dispatch).not.toHaveBeenCalled();
  });

  it("offers the conversion in a conventional checkout", async () => {
    const convertible = setup({ runs: [], convertible: true });
    await convertible.enter();
    expect(convertible.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/worktree init",
    );
    expect(convertible.mode.switchTo).toHaveBeenCalledExactlyOnceWith("normal");
    expect(convertible.notify).not.toHaveBeenCalled();
    expect(convertible.subscribe).not.toHaveBeenCalled();
    expect(convertible.render()).toBe("loading…");
  });

  for (const event of ["refresh", "exit", "reentry", "session"] as const) {
    it.each(["success", "failure"])(
      `ignores stale %s after ${event}`,
      async (outcome) => {
        const t = setup();
        const old = deferred();
        t.readPanel.mockReturnValueOnce(old.promise);
        t.def.onEnter?.(t.mode);
        if (event === "refresh") {
          t.send("r");
          await flush();
        }
        if (event === "exit" || event === "reentry") t.def.onExit?.(t.mode);
        if (event === "session") {
          t.def.reset();
          t.replaceHost();
        }
        if (event === "reentry" || event === "session") await t.enter();
        const before = t.render();
        const subscriptions = t.subscribe.mock.calls.length;
        if (outcome === "success") old.resolve(panel({ worktree: "/stale" }));
        else old.reject(new Error("stale failure"));
        await flush();
        expect(t.render()).toBe(before);
        expect(t.subscribe).toHaveBeenCalledTimes(subscriptions);
        expect(t.notify).not.toHaveBeenCalled();
        expect(t.mode.switchTo).not.toHaveBeenCalled();
      },
    );
  }

  it("ignores a publish from a subscription the session replaced", async () => {
    const t = setup();
    await t.enter();
    const before = t.render();
    t.def.reset();
    t.replaceHost();
    t.publish([state({ phase: "Verification" })]);
    expect(t.render()).toBe("loading…");
    expect(before).toContain("running  ·  implement");
  });
});

describe("objectives", () => {
  it("switches to a phase's worktree on Enter: a run phase's own, else the objective's", async () => {
    const t = setup(objectivePanel());
    await t.enter();
    expect(t.render()).toContain("┌ Phases");
    t.send("i");
    t.send("j");
    expect(t.render()).toContain("› P2");
    t.send("\r");
    expect(t.dispatch).toHaveBeenLastCalledWith(
      "/worktree switch orca-two-files-P2",
    );
    await t.enter();
    t.send("i");
    t.send("\r");
    expect(t.dispatch).toHaveBeenLastCalledWith(
      "/worktree switch orca-two-files",
    );
    expect(t.mode.switchTo).toHaveBeenCalledTimes(2);
  });

  it("opens an executor agent's transcript from its own file, and archives the objective with a", async () => {
    const t = setup(objectivePanel());
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.readTail).toHaveBeenCalledWith(
      `/r/.orca/pi/objectives/${OBJECTIVE_KEY}/loop/P2/1/agents/20260901-100000-implement-abc123.txt`,
      40,
    );
    expect(t.render()).toContain("Transcript · implement");
    t.def.onEscape?.(t.mode);
    // The events belong to a run of the run flow only.
    t.send("e");
    expect(t.def.screens.depth).toBe(1);
    t.send("a");
    expect(t.dispatch).toHaveBeenLastCalledWith("/orca archive");
  });

  it("reads the objective again on the objectives signal, keeping the cursor", async () => {
    const t = setup(objectivePanel());
    await t.enter();
    t.send("i");
    t.readPanel.mockResolvedValue(
      objectivePanel({ state: "blocked", executor: undefined }),
    );
    t.signal();
    t.signal();
    expect(t.readPanel).toHaveBeenCalledTimes(2);
    await flush();
    expect(t.render()).toContain("Two files  ·  blocked");
    expect(t.render()).toContain("┌ Agents ──");
    expect(t.render()).toContain("› P1");
    t.def.onExit?.(t.mode);
    expect(t.objectiveListeners.size).toBe(0);
  });

  it("lists the objectives and legacy runs: Enter opens an objective or selects a run", async () => {
    const t = setup(objectiveList());
    await t.enter();
    expect(t.render()).toContain("› Two files  feature/two-files");
    t.send("\r");
    expect(t.dispatch).toHaveBeenLastCalledWith(`/orca open ${OBJECTIVE_KEY}`);
    await t.enter();
    t.send("j");
    t.send("j");
    expect(t.render()).toContain("› Two files run");
    t.send("\r");
    expect(t.dispatch).toHaveBeenLastCalledWith(`/orca list ${RUN_ID}`);
    await t.enter();
    // Nothing to archive from the list.
    t.send("a");
    expect(t.dispatch).toHaveBeenCalledTimes(2);
    // The list follows the objectives signal too.
    t.readPanel.mockResolvedValue(objectivePanel());
    t.signal();
    await flush();
    expect(t.render()).toContain("┌ Phases");
  });
});

describe("readTail", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-tail-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns the last lines of a file, an empty tail for a missing one", async () => {
    const file = path.join(dir, "agent.txt");
    fs.writeFileSync(file, "one\ntwo\nthree\nfour\n");
    expect(await readTail(file, 3)).toEqual(["two", "three", "four"]);
    expect(await readTail(file, 10)).toEqual(["one", "two", "three", "four"]);
    expect(await readTail(path.join(dir, "missing.txt"), 3)).toEqual([]);
  });

  it("reads only the end of a large transcript and drops its partial first line", async () => {
    const file = path.join(dir, "large.txt");
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    expect(await readTail(file, 2)).toEqual(["line 4998", "line 4999"]);
    const tail = await readTail(file, 5000);
    expect(tail.length).toBeLessThan(5000);
    expect(tail[0]).toMatch(/^line \d+$/);
  });
});

describe("readPanel with a selected run", () => {
  it("resolves a run worktree created since the session last read the layout", async () => {
    const f = await fixture();
    try {
      // The session filled its read model before the run created anything.
      await refreshWorktrees(f.pi, f.bare.main);
      const cwd = retainBaseWorktree(f);
      selected.manifest = f.manifest;
      const panel = await readPanel(f.pi, f.ctx);
      expect(panel.run?.worktreeProblem).toBeUndefined();
      expect(panel.run?.worktree).toBe(cwd);
    } finally {
      selected.manifest = undefined;
      f.bare.cleanup();
    }
  }, 30000);
});

describe("readPanel outside the layout", () => {
  const pi = exec as unknown as ExtensionAPI;
  const ctxFor = (cwd: string) => ({ cwd }) as ExtensionContext;

  it("reads a conventional checkout as convertible", async () => {
    const repo = createConventionalRepo();
    try {
      expect(await readPanel(pi, ctxFor(repo.root))).toEqual({
        runs: [],
        convertible: true,
      });
    } finally {
      repo.cleanup();
    }
  });

  it("throws the reason outside a repository", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-nogit-"));
    try {
      await expect(readPanel(pi, ctxFor(dir))).rejects.toThrow(
        "not inside a git repository",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
