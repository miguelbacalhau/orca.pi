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
  openMainRecording,
  type ReplayedSession,
} from "../../../src/core/subagents/api.ts";
import {
  createObjMode,
  type ObjModeHost,
  type OrcaPanel,
  readPanel,
} from "../../../src/modes/obj/mode.ts";
import { runTotal } from "../../../src/modes/obj/panel.ts";
import { refreshLogRoot } from "../../../src/session/agents/api.ts";
import { recordChild } from "../../core/subagents/fixtures/children.ts";
import {
  createBareRepo,
  createConventionalRepo,
  exec,
} from "../../core/worktree/fixture.ts";
import { transcriptOf } from "../../session/agents/fixture.ts";
import { loadedObjectiveBuilding } from "../../workflows/orca/objective-fixture.ts";
import {
  agent,
  NOW,
  OBJECTIVE_KEY,
  objectiveList,
  objectivePanel,
  panel,
} from "./fixture.ts";

const theme = {
  fg: (_: string, text: string) => text,
  bg: (_role: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
  style: (text: string) => text,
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
            content: [{ type: "text", text }],
            model: "faux/scripted",
          },
        },
      ],
      rev: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      usageReported: false,
      bytes: 0,
    },
  };
}

/** A settled recording as its replay hands it over: one reply per line. */
function replayed(file: string, lines: string[]): ReplayedSession {
  return {
    summary: agent({ file, status: "completed" }),
    cwd: "/r/w1",
    transcript: transcriptOf(lines),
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
  const replay = vi.fn(
    async (file: string): Promise<ReplayedSession | undefined> =>
      replayed(file, ["line one", "line two"]),
  );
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
  let host: ObjModeHost = {
    dispatch,
    readPanel,
    replay,
    ...liveHost,
  };
  const def = createObjMode(() => host);
  const notify = vi.fn();
  const mode: ModeContext = {
    ctx: { cwd: "/r", ui: { notify } } as unknown as ExtensionContext,
    switchTo: vi.fn(() => def.onExit?.(mode)),
    passthrough: vi.fn(),
    requestRender: vi.fn(),
    target: { deliver: vi.fn() },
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
  const signal = () => {
    for (const listener of objectiveListeners) listener();
  };
  return {
    def,
    mode,
    send,
    render,
    enter,
    signal,
    listeners: objectiveListeners,
    objectiveListeners,
    subscribeObjectives,
    dispatch,
    readPanel,
    replay,
    subscribe: subscribeObjectives,
    notify,
    live,
    replaceHost: () => {
      host = {
        dispatch,
        readPanel,
        replay,
        ...liveHost,
      };
    },
  };
}
const implementFile =
  "/r/.bare/orca/logs/20260901-100000-implement-abc123.jsonl";
const planFile = "/r/.bare/orca/logs/20260901-095000-plan-def456.jsonl";

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/orca-host")
  ];
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("obj mode cursor and screens", () => {
  it("opens on the run without a cursor, subscribed to the store", async () => {
    const t = setup();
    expect(t.def.entryKey).toBe("o");
    await t.enter();
    const drawn = t.render();
    expect(drawn).toContain("Two files");
    expect(drawn).toContain("Phases");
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
    expect(t.render()).toContain("› P1");
    expect(t.render()).not.toContain("› implement");
    t.send("j");
    expect(t.render()).toContain("› P2");
    t.send("k");
    expect(t.render()).toContain("› P1");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    // The agent selection was kept behind the items focus; i returns to W1.
    t.send("i");
    expect(t.render()).toContain("› P1");
  });

  it("opens the transcript on Enter and pops it on Escape", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("Transcript · implement");
    expect(t.render()).toContain("loading…");
    expect(t.render()).not.toContain("Phases");
    await flush();
    expect(t.render()).toContain("line one");
    // The recording is replayed, and drawn like a live one.
    expect(t.replay).toHaveBeenCalledExactlyOnceWith(implementFile);
    expect(t.render()).not.toContain("· live");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    expect(t.render()).toContain("› implement");
    // The next Escape clears the cursor on the overview, the one after leaves.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).not.toContain("›");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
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
    expect(t.replay).not.toHaveBeenCalled();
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
    expect(t.replay).toHaveBeenLastCalledWith(planFile);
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
    expect(t.replay).toHaveBeenCalledExactlyOnceWith(implementFile);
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
    const release: Array<(session: ReplayedSession) => void> = [];
    t.replay.mockImplementation(
      () =>
        new Promise((resolve) => {
          release.push(resolve);
        }),
    );
    t.send("j");
    t.send("\r");
    t.send("j");
    expect(t.replay).toHaveBeenCalledTimes(1);
    release[0]?.(replayed(implementFile, ["implement output"]));
    await flush();
    expect(t.render()).not.toContain("implement output");
    expect(t.replay).toHaveBeenCalledTimes(2);
    expect(t.replay).toHaveBeenLastCalledWith(planFile);
    release[1]?.(replayed(planFile, ["plan output"]));
    await flush();
    expect(t.render()).toContain("plan output");
  });
});

describe("actions", () => {
  it("never moves the session on Enter over an item", async () => {
    const t = setup();
    await t.enter();
    t.send("i");
    t.send("\r");
    t.send("j");
    t.send("\r");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });

  it("opens the objective picker with l and the config with c anywhere, and archives with a only on a run or objective", async () => {
    const t = setup();
    await t.enter();
    t.send("l");
    expect(t.dispatch).toHaveBeenLastCalledWith("/obj open");
    await t.enter();
    t.send("a");
    expect(t.dispatch).toHaveBeenLastCalledWith("/obj archive");
    await t.enter();
    t.send("c");
    expect(t.dispatch).toHaveBeenLastCalledWith("/orca config");
    expect(t.mode.switchTo).toHaveBeenCalledTimes(3);
    const list = setup(objectiveList());
    await list.enter();
    list.send("a");
    expect(list.dispatch).not.toHaveBeenCalled();
    list.send("l");
    expect(list.dispatch).toHaveBeenLastCalledWith("/obj open");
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
  it("totals each agent once: live while it runs, its recording once settled", async () => {
    const spent = (input: number) => ({
      input,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const running = agent();
    const settled = agent({
      id: "20260901-095000-plan-def456",
      name: "plan",
      status: "completed",
      endedAt: "2026-09-01T10:00:00.000Z",
      usage: spent(100),
    });
    const t = setup(panel({ agents: [running, settled] }));
    // Both are still in the live registry; only the running one streams.
    for (const [entry, usage] of [
      [running, spent(40)],
      [settled, spent(100)],
    ] as const) {
      const live = liveAgent(entry.id, "hi");
      t.live.agents.set(entry.id, {
        ...live,
        transcript: { ...live.transcript, usage, usageReported: true },
      });
    }
    await t.enter();
    const drawn = t.render();
    expect(drawn).toContain("tokens ↑140 ↓0");
    expect(drawn).not.toContain("unreported");
    expect(drawn).toContain("↑40 ↓0");
    expect(drawn).toContain("↑100 ↓0");
    expect(drawn).not.toContain("$");
  });

  it("counts a running agent that has reported nothing as unreported, and a reported zero as zero", async () => {
    const nothing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const running = agent();
    const draw = async (usageReported: boolean) => {
      const t = setup(panel({ agents: [running] }));
      const live = liveAgent(running.id, "hi");
      t.live.agents.set(running.id, {
        ...live,
        transcript: { ...live.transcript, usage: nothing, usageReported },
      });
      await t.enter();
      return t.render();
    };
    const unreported = await draw(false);
    // The total alone says zero; the agent's own row says nothing.
    expect(unreported).toContain("tokens ↑0 ↓0 · 1 unreported");
    expect(unreported.split("↑0 ↓0")).toHaveLength(2);
    const zero = await draw(true);
    expect(zero.split("↑0 ↓0")).toHaveLength(3);
    expect(zero).not.toContain("unreported");
  });
});

describe("live updates", () => {
  it("clears a vanished agent selection and pops its transcript", async () => {
    const t = setup();
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.render()).toContain("Transcript");
    t.readPanel.mockResolvedValue(panel({ agents: [] }));
    t.signal();
    await flush();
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
    expect(t.replay).toHaveBeenCalledTimes(1);
    t.signal();
    t.signal();
    await flush();
    expect(t.replay).toHaveBeenCalledTimes(2);
    await flush();
    t.def.onEscape?.(t.mode);
    t.signal();
    await flush();
    expect(t.replay).toHaveBeenCalledTimes(2);
  });

  it("reads a recording again when its session settled while the read was out", async () => {
    const t = setup();
    await t.enter();
    const release: Array<(session: ReplayedSession) => void> = [];
    t.replay.mockImplementation(
      () =>
        new Promise((resolve) => {
          release.push(resolve);
        }),
    );
    t.send("j");
    t.send("\r");
    expect(t.replay).toHaveBeenCalledTimes(1);
    // The child, run by another session, settles; the refresh that says so
    // is the last one there will be, and finds the read still out.
    t.readPanel.mockResolvedValue(
      panel({
        agents: [
          agent({ status: "completed", endedAt: "2026-09-01T10:05:00.000Z" }),
        ],
      }),
    );
    t.signal();
    await flush();
    expect(t.replay).toHaveBeenCalledTimes(1);
    release[0]?.(replayed(implementFile, ["half a reply"]));
    await flush();
    // What was read is of a session still running: read again, once.
    expect(t.replay).toHaveBeenCalledTimes(2);
    release[1]?.(replayed(implementFile, ["the whole reply"]));
    await flush();
    expect(t.render()).toContain("the whole reply");
    expect(t.render()).not.toContain("half a reply");
    expect(t.replay).toHaveBeenCalledTimes(2);
  });

  it("clears a vanished item selection without moving it", async () => {
    const t = setup();
    await t.enter();
    t.send("i");
    t.send("j");
    expect(t.render()).toContain("› P2");
    t.readPanel.mockResolvedValue(
      objectivePanel({
        phases: objectivePanel().objective?.view.phases.slice(0, 1),
      }),
    );
    t.signal();
    await flush();
    expect(t.render()).not.toContain("›");
    t.send("i");
    expect(t.render()).toContain("› P1");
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
  it("reports a current failure and leaves the mode", async () => {
    const t = setup();
    t.readPanel.mockRejectedValue(new Error("boom"));
    await t.enter();
    expect(t.notify).toHaveBeenCalledWith("boom", "error");
    expect(t.mode.switchTo).toHaveBeenCalledWith("normal");
    expect(t.dispatch).not.toHaveBeenCalled();
  });

  it("offers the conversion in a conventional checkout", async () => {
    const convertible = setup({ convertible: true });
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
    t.signal();
    expect(t.render()).toBe("loading…");
    expect(before).toContain("executor loop running");
  });
});

describe("objectives", () => {
  it("moves the phase cursor with i and never moves the session on Enter", async () => {
    const t = setup(objectivePanel());
    await t.enter();
    expect(t.render()).toContain("┌ Phases");
    t.send("i");
    t.send("j");
    expect(t.render()).toContain("› P2");
    t.send("\r");
    expect(t.render()).toContain("P2 · Create b");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("› P2");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });

  it("opens an executor agent's transcript from its own file, and archives the objective with a", async () => {
    const t = setup(objectivePanel());
    await t.enter();
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.replay).toHaveBeenCalledWith(implementFile);
    expect(t.render()).toContain("Transcript · implement");
    t.def.onEscape?.(t.mode);
    // The events belong to a legacy run only.
    t.send("e");
    expect(t.def.screens.depth).toBe(1);
    t.send("a");
    expect(t.dispatch).toHaveBeenLastCalledWith("/obj archive");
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

  it("lists the objectives and opens one with Enter", async () => {
    const t = setup(objectiveList());
    await t.enter();
    expect(t.render()).toContain("› Two files  feature/two-files");
    t.send("\r");
    expect(t.dispatch).toHaveBeenLastCalledWith(`/obj open ${OBJECTIVE_KEY}`);
    await t.enter();
    // Nothing to archive from the list.
    t.send("a");
    expect(t.dispatch).toHaveBeenCalledTimes(1);
    // The list follows the objectives signal too.
    t.readPanel.mockResolvedValue(objectivePanel());
    t.signal();
    await flush();
    expect(t.render()).toContain("┌ Phases");
  });
});

describe("readPanel outside the layout", () => {
  const pi = exec as unknown as ExtensionAPI;
  const ctxFor = (cwd: string) => ({ cwd }) as ExtensionContext;

  it("reads a conventional checkout as convertible", async () => {
    const repo = createConventionalRepo();
    try {
      expect(await readPanel(pi, ctxFor(repo.root))).toEqual({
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

describe("readPanel with a loaded objective", () => {
  const pi = exec as unknown as ExtensionAPI;
  const tokens = (input: number) => ({
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });

  let unload: () => void = () => {};
  afterEach(() => {
    unload();
  });

  it("resolves the journals' session references under the shared log root, counts each child once, and refreshes as one writes", async () => {
    const bare = createBareRepo();
    try {
      const ctx = { cwd: bare.main } as ExtensionContext;
      const objective = await loadedObjectiveBuilding(exec, bare.main);
      unload = objective.unload;

      // The session in the `main` worktree and one in `feature` share the logs.
      const logs = await refreshLogRoot(pi, bare.main);
      expect(logs).toBe(path.join(bare.commonDir, "orca", "logs"));
      expect(await refreshLogRoot(pi, bare.feature)).toBe(logs);
      const child = (name: string) =>
        recordChild(logs, { agent: name, cwd: bare.main });
      const main = openMainRecording(logs, {
        cwd: bare.main,
        session: { id: "pi-1", reason: "startup" },
      });
      const research = child("research");
      research.end({ status: "completed", exitCode: 0, tokens: tokens(7) });
      const implement = child("implement");
      const review = child("review");
      review.end({ status: "failed", exitCode: 1, tokens: tokens(30) });
      const earlier = child("implement");
      earlier.end({ status: "completed", exitCode: 0, tokens: tokens(100) });

      objective.discussed(research.id, "research");
      const journalOf = objective.attemptJournal;
      journalOf("1", "20261106-120000-loop-aaaaaa", [earlier.id]);
      journalOf("2", "20261106-120100-loop-bbbbbb", [implement.id, review.id]);
      // The run was resumed: its second journal names the implementer again.
      journalOf("2", "20261106-120200-loop-cccccc", [implement.id, main.id]);

      const read = await readPanel(pi, ctx);
      // The executor's agents are the latest attempt's, each once; the
      // session's own recording is nobody's agent.
      expect(read.objective?.agents.map((a) => a.id).sort()).toEqual(
        [implement.id, review.id].sort(),
      );
      expect(read.objective?.spent.map((a) => a.id).sort()).toEqual(
        [research.id, implement.id, review.id, earlier.id].sort(),
      );
      const total = (shown: OrcaPanel) =>
        runTotal(shown.objective?.spent ?? [], { now: NOW });
      // The implementer is still running: unreported, not zero.
      expect(total(read)).toEqual({ total: tokens(137), unreported: 1 });

      // The running child writes and ends: the surfaces' signature moves
      // each time, and the next read counts it, still once.
      const before = objective.signature();
      implement.write({ type: "notice", level: "stderr", lines: ["busy"] });
      const grown = objective.signature();
      expect(grown).not.toBe(before);
      implement.end({ status: "completed", exitCode: 0, tokens: tokens(50) });
      expect(objective.signature()).not.toBe(grown);
      const settled = await readPanel(pi, ctx);
      expect(total(settled)).toEqual({ total: tokens(187), unreported: 0 });
      expect(
        settled.objective?.agents.find((a) => a.id === implement.id)?.status,
      ).toBe("completed");
      main.close();
      expect(total(await readPanel(pi, ctx)).total).toEqual(tokens(187));
    } finally {
      bare.cleanup();
    }
  });
});
