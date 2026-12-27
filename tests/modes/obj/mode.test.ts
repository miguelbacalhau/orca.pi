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
import {
  type ModeContext,
  registerSlashAlias,
} from "../../../src/core/modal/api.ts";
import {
  inRoom,
  keyPressed,
  targetOf,
  typedSince,
  whenGiven,
} from "../../../src/core/modal/room.ts";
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
  statusReader,
} from "../../../src/modes/obj/mode.ts";
import { runTotal } from "../../../src/modes/obj/panel.ts";
import { refreshLogRoot } from "../../../src/session/agents/api.ts";
import {
  type ObjectiveRow,
  type ObjectiveView,
  type Shown,
  standingOf,
} from "../../../src/workflows/orca/api.ts";
import { recordChild } from "../../core/subagents/fixtures/children.ts";
import {
  createBareRepo,
  createConventionalRepo,
  exec,
} from "../../core/worktree/fixture.ts";
import { logRootOf } from "../../log-root.ts";
import { transcriptOf } from "../../session/agents/fixture.ts";
import { loadedObjectiveBuilding } from "../../workflows/orca/objective-fixture.ts";
import {
  agent,
  NOW,
  OBJECTIVE_KEY,
  objectiveList,
  objectivePanel,
  objectiveStatus,
  panel,
  RETRY_KEY,
  row,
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
  registerSlashAlias({} as ExtensionAPI, { name: "obj", description: "" });
});
function deferred<T = OrcaPanel>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
/** What is read of objective `key`: its branch and its decision say whose it is. */
const statusOf = (key: string, over: Partial<ObjectiveView> = {}) =>
  objectiveStatus({
    ...{ key, branch: `feature/${key}` },
    standing:
      rowsOf(objectiveList()).find((row) => row.key === key)?.standing ??
      row().standing,
    ...over,
  });
function setup(initial: OrcaPanel = panel()) {
  const dispatch = vi.fn(async (_line: string) => true);
  const readPanel = vi.fn(
    async (_ctx: ExtensionContext, _detail?: string | null, _moved?: boolean) =>
      initial,
  );
  const replay = vi.fn(
    async (file: string): Promise<ReplayedSession | undefined> =>
      replayed(file, ["line one", "line two"]),
  );
  const objectiveListeners = new Set<() => void>();
  let shown: (() => Shown) | undefined;
  let looked: (() => void) | undefined;
  const subscribeObjectives = vi.fn(
    (listener: () => void, now: () => Shown, look: () => void) => {
      shown = now;
      looked = look;
      objectiveListeners.add(listener);
      return () => {
        objectiveListeners.delete(listener);
      };
    },
  );
  const live = new FakeLive();
  /** Reads the status of the objective under the cursor. */
  const status = vi.fn(async (key: string) => statusOf(key));
  const statusReader = vi.fn((_ctx: ExtensionContext) => status);
  const liveHost = {
    statusReader,
    subscribeObjectives,
    liveAgent: live.liveAgent,
    subscribeLive: live.subscribeLive,
    retainLive: live.retainLive,
    createTranscriptView,
  };
  let host: ObjModeHost = {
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
    target: { deliver: (line) => dispatch(line) },
    autocomplete: undefined,
  };
  /** A key that comes before the frame its predecessor asked for. */
  const fast = (key: string) => def.handleInput(key, mode);
  /** The screen at 100×40, its blank fill rows trimmed away. */
  const render = () =>
    def.renderScreen?.(100, 40, theme).join("\n").trimEnd() ?? "";
  /** A key of somebody who saw the screen: a frame is drawn before it. */
  const send = (key: string) => {
    render();
    fast(key);
  };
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
    fast,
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
    status,
    statusReader,
    look: () => looked?.(),
    shown: () => shown?.(),
    replaceHost: (over: Partial<ObjModeHost> = {}) => {
      host = {
        readPanel,
        replay,
        ...liveHost,
        ...over,
      };
    },
  };
}
const rowsOf = ({ objectives }: OrcaPanel) =>
  objectives?.objectives as [ObjectiveRow, ObjectiveRow, ObjectiveRow];
/** The first words of the list's rows, with the cursor. */
const titles = (screen: string) =>
  (screen.split("└")[0] ?? "")
    .split("\n")
    .filter((line) => / {2}[!●·] /.test(line) && line.startsWith("│"))
    .map((line) => /^│ (. (?:Two files|\S+))/.exec(line)?.[1]);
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
  it("opens on the objective of this Pi with the cursor on the phase that is built, following it", async () => {
    const t = setup();
    expect([t.def.entryKey, t.def.inRoom]).toEqual(["o", true]);
    await t.enter();
    const drawn = t.render();
    expect(drawn).toContain("┌ Two files · phases · 1 of 4 done ─");
    expect(drawn).toContain("┌ Agents · 1 running ─");
    expect(drawn).toContain("● running    3m12s");
    // The keys work in the phases, and the agents keep their place.
    expect(drawn).toMatch(/│ › P2 {2}Create b/);
    expect(drawn).toMatch(/│ › implement/);
    expect(drawn.match(/›/g)).toHaveLength(2);
    expect(t.readPanel).toHaveBeenCalledExactlyOnceWith(t.mode.ctx, undefined);
    expect(t.subscribe).toHaveBeenCalledOnce();
    // Retired keys and ones that never were do nothing.
    for (const key of ["q", "z", "d", "l", "o", "a", "g", "x", "w"])
      t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
  });

  it("moves the cursor of the list the keys work in, which stops at its ends, and tab goes to the other", async () => {
    const t = setup();
    await t.enter();
    const at = () => [...t.render().matchAll(/│ › (\S+)/g)].map((m) => m[1]);
    expect(at()).toEqual(["P2", "implement"]);
    t.send("j");
    expect(at()).toEqual(["P3", "implement"]);
    t.send("G");
    t.send("j");
    t.send("\x1b[B");
    expect(at()).toEqual(["P4", "implement"]);
    t.send("\x1b[H");
    t.send("k");
    t.send("\x1b[A");
    expect(at()).toEqual(["P1", "implement"]);
    // A page is the rows the box has.
    t.def.scroller?.()?.({ pages: 1 });
    expect(at()).toEqual(["P4", "implement"]);
    t.send("\x15");
    expect(at()).toEqual(["P2", "implement"]);
    t.send("G");
    t.send("\t");
    expect(t.render().split("\n").at(-1)).toContain(
      "enter open the transcript · tab phases",
    );
    t.send("j");
    expect(at()).toEqual(["P4", "plan"]);
    t.send("j");
    expect(at()).toEqual(["P4", "plan"]);
    t.send("\x1b[Z");
    t.send("k");
    expect(at()).toEqual(["P3", "plan"]);
    // The wheel moves the list under the pointer, whichever has the keys.
    const wheel = t.def.scroller?.();
    wheel?.({ rows: -1 }, { x: 5, y: 8 });
    expect(at()).toEqual(["P3", "implement"]);
    wheel?.({ rows: -1 }, { x: 5, y: 2 });
    expect(at()).toEqual(["P2", "implement"]);
    // Pi's own keys, which come without a place, the one that has them.
    wheel?.({ rows: 1 });
    expect(at()).toEqual(["P3", "implement"]);
    // Escape is one step back, and clears nothing on the way: there is no list here to go to.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    await flush();
  });

  it("opens the transcript on Enter and pops it on Escape", async () => {
    const t = setup();
    await t.enter();
    t.send("\t");
    t.send("\r");
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("Transcript · implement");
    expect(t.render()).toContain("Reading its recording…");
    expect(t.render()).not.toContain("Phases");
    await flush();
    expect(t.render()).toContain("line one");
    // The recording is replayed, and drawn like a live one.
    expect(t.replay).toHaveBeenCalledExactlyOnceWith(implementFile);
    expect(t.render()).not.toContain("· live");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("┌ Agents");
    expect(t.render()).toContain("› implement");
    expect(t.render().split("\n").at(-1)).toContain(
      "enter open the transcript · tab phases",
    );
  });

  it("streams a live agent's transcript on its own events, with no publish", async () => {
    const t = setup();
    const agent = liveAgent("20260901-100000-implement-abc123", "Reading");
    t.live.agents.set(agent.id, agent);
    await t.enter();
    t.send("\t");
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
    t.send("\t");
    t.send("\r");
    expect(t.render()).toContain("· live");
    t.send("\t");
    await flush();
    expect(t.render()).toContain("Transcript · plan");
    expect(t.render()).not.toContain("· live");
    expect(t.render()).toContain("line one");
    expect(t.replay).toHaveBeenLastCalledWith(planFile);
    expect(t.live.leases.get(agent.id)).toBe(0);
    t.send("\x1b[Z");
    expect(t.render()).toContain("Transcript · implement · live");
    expect(t.live.leases.get(agent.id)).toBe(1);
  });

  it("falls back to the tail when the live agent is dismissed mid-view", async () => {
    const t = setup();
    const agent = liveAgent("20260901-100000-implement-abc123", "Reading");
    t.live.agents.set(agent.id, agent);
    await t.enter();
    t.send("\t");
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
    t.send("\t");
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

  const long = (word: string, count = 60) =>
    Array.from({ length: count }, (_, i) => `${word} ${i}.`);

  it("scrolls a live transcript and a replayed one with the same keys and the wheel", async () => {
    const t = setup();
    const live = {
      ...liveAgent("20260901-100000-implement-abc123", ""),
      transcript: transcriptOf(long("live")),
    };
    t.live.agents.set(live.id, live);
    t.replay.mockImplementation(async (file) => replayed(file, long("old")));
    await t.enter();
    t.send("\t");
    t.send("\r");
    for (const [title, word] of [
      ["Transcript · implement · live", "live"],
      ["Transcript · plan", "old"],
    ]) {
      expect(t.render()).toContain(`${title} ─`);
      expect(t.render()).toContain(`${word} 59.`);
      t.send("k");
      t.send("\x1b[A");
      expect(t.render()).toContain(`${title} · scrolled ─`);
      expect(t.render()).not.toContain(`${word} 59.`);
      t.send("j");
      t.send("j");
      expect(t.render()).toContain(`${title} ─`);
      t.send("\x1b[H");
      expect(t.render()).toContain(`${word} 0.`);
      t.def.scroller?.()?.({ rows: 4 }, { x: 0, y: 0 });
      expect(t.render()).not.toContain(`${word} 0.`);
      t.def.scroller?.()?.({ pages: -1 });
      expect(t.render()).toContain(`${word} 0.`);
      t.send("\x04");
      expect(t.render()).not.toContain(`${word} 0.`);
      t.send("G");
      expect(t.render()).toContain(`${word} 59.`);
      t.send("\t");
      await flush();
    }
  });

  it("scrolls no transcript that tab went to since the last frame", async () => {
    const t = setup();
    for (const [id, word] of [
      ["20260901-100000-implement-abc123", "one"],
      ["20260901-095000-plan-def456", "two"],
    ] as const)
      t.live.agents.set(id, {
        ...liveAgent(id, ""),
        transcript: transcriptOf(long(word)),
      });
    await t.enter();
    t.send("\t");
    t.send("\r");
    expect(t.render()).toContain("one 59.");
    // The frame shows the first: tab and the keys after it come before another.
    t.fast("\t");
    t.fast("\x1b[H");
    t.fast("\x1b[5~");
    t.def.scroller?.()?.({ rows: -4 });
    expect(t.render()).toContain("two 59.");
    expect(t.render()).not.toContain("scrolled");
    t.fast("\x1b[H");
    expect(t.render()).toContain("two 0.");
  });

  it("keeps the place of a scrolled transcript that is read again, and catches up once it follows", async () => {
    const t = setup();
    t.replay.mockImplementation(async (file) => replayed(file, long("old")));
    await t.enter();
    t.send("\t");
    t.send("\r");
    await flush();
    t.render();
    t.send("\x1b[H");
    const top = t.render();
    expect(top).toContain("old 0.");
    t.replay.mockImplementation(async (file) => replayed(file, long("new")));
    t.signal();
    await flush();
    expect(t.render()).toBe(top);
    // Asked for by hand it stays too.
    t.send("r");
    await flush();
    expect(t.render()).toBe(top);
    expect(t.replay).toHaveBeenCalledTimes(1);
    t.send("G");
    t.render();
    await flush();
    expect(t.replay).toHaveBeenCalledTimes(2);
    expect(t.render()).toContain("new 59.");
    // Drawn again and again, it is not read again for that.
    t.render();
    await flush();
    expect(t.replay).toHaveBeenCalledTimes(2);
  });

  it("drops a read that lands once the user has scrolled up", async () => {
    const t = setup();
    t.replay.mockImplementation(async (file) => replayed(file, long("old")));
    await t.enter();
    t.send("\t");
    t.send("\r");
    await flush();
    t.render();
    let land: ((session: ReplayedSession) => void) | undefined;
    t.replay.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          land = resolve;
        }),
    );
    t.signal();
    await flush();
    t.send("\x1b[H");
    land?.(replayed(implementFile, long("late")));
    await flush();
    expect(t.render()).toContain("old 0.");
    t.replay.mockImplementation(async (file) => replayed(file, long("new")));
    t.send("G");
    t.render();
    await flush();
    expect(t.render()).toContain("new 59.");
    expect(t.replay).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a refresh", "k"],
    ["a refresh", "\x15"],
    ["a refresh", "the wheel"],
    ["r", "k"],
    ["r", "PageUp"],
  ])(
    "after %s loses no %j that comes between the read and the frame that would show it",
    async (cause, key) => {
      const t = setup();
      t.replay.mockImplementation(async (file) => replayed(file, long("old")));
      await t.enter();
      t.send("\t");
      t.send("\r");
      await flush();
      expect(t.render()).toContain("old 59.");
      t.replay.mockImplementation(async (file) => replayed(file, long("new")));
      if (cause === "r") t.send("r");
      else t.signal();
      await flush();
      expect(t.replay).toHaveBeenCalledTimes(2);
      if (key === "the wheel")
        t.def.scroller?.()?.({ rows: -3 }, { x: 0, y: 0 });
      else if (key === "PageUp") t.def.scroller?.()?.({ pages: -1 });
      else t.fast(key);
      expect(t.render()).toContain("· scrolled");
      expect(t.render()).toContain("old ");
      expect(t.render()).not.toContain("new ");
      t.send("G");
      t.render();
      await flush();
      expect(t.render()).toContain("new 59.");
      expect(t.replay).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps thinking and expansion over a read and from agent to agent", async () => {
    const t = setup();
    const made = vi.fn(createTranscriptView);
    t.replaceHost({
      createTranscriptView: made as typeof createTranscriptView,
    });
    await t.enter();
    t.send("\t");
    t.send("\r");
    await flush();
    const drawn = () => {
      const { toolsExpanded, hideThinking } = made.mock.lastCall?.[1] ?? {};
      return [toolsExpanded, hideThinking];
    };
    t.render();
    expect(drawn()).toEqual([false, true]);
    t.send("t");
    t.send("\x0f");
    t.signal();
    await flush();
    t.render();
    expect(made).toHaveBeenCalledTimes(2);
    expect(drawn()).toEqual([true, false]);
    t.send("\t");
    await flush();
    t.render();
    expect(made).toHaveBeenCalledTimes(3);
    expect(drawn()).toEqual([true, false]);
  });

  it("opens the phase under the cursor in a box that scrolls by lines, pages and the wheel, and reads it again on r", async () => {
    const t = setup(objectivePanel());
    const readPhase = vi.fn(async () => long("detail", 100));
    t.replaceHost({ readPhase });
    await t.enter();
    t.send("\r");
    expect(readPhase).toHaveBeenCalledExactlyOnceWith(
      t.mode.ctx,
      OBJECTIVE_KEY,
      "P2",
    );
    expect(t.render()).toContain("Reading the phase…");
    await flush();
    const lines = () => t.render().split("\n");
    expect(lines()[0]).toMatch(
      /^┌ P2 · Create b · ● implement · code-review round 2 · loop ─+┐$/,
    );
    expect(lines().at(-1)).toMatch(/^ +\? keys · esc back$/);
    expect(lines().at(-2)).toMatch(/ 63 more below ─┘$/);
    expect(t.render()).toContain("detail 0.");
    t.send("j");
    expect(t.render()).not.toContain("detail 0.");
    t.def.scroller?.()?.({ rows: -3 }, { x: 0, y: 0 });
    expect(t.render()).toContain("detail 0.");
    t.def.scroller?.()?.({ pages: 1 });
    expect(t.render()).toContain("detail 37.");
    expect(t.render()).not.toContain("detail 36.");
    t.send("G");
    expect(t.render()).toContain("detail 99.");
    expect(lines().at(-2)).toMatch(/^└─+┘$/);
    t.send("\x1b[H");
    expect(t.render()).toContain("detail 0.");
    // No key of the objective acts from here.
    for (const key of ["A", "X", "i", "\r"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    // Read again, its title is what the phase does by now, and an older read never lands over a newer.
    const slow = deferred<string[]>();
    const fast = deferred<string[]>();
    readPhase
      .mockReturnValueOnce(slow.promise)
      .mockReturnValueOnce(fast.promise);
    t.send("r");
    t.send("r");
    expect(readPhase).toHaveBeenCalledTimes(3);
    const done = objectivePanel();
    const phase = done.objective?.view.phases[1];
    if (phase) Object.assign(phase, { state: "done", mark: "✓ done ccccccc" });
    t.readPanel.mockResolvedValue(done);
    t.signal();
    fast.resolve(["the newer one"]);
    await flush();
    slow.resolve(["the older one"]);
    await flush();
    readPhase.mockResolvedValueOnce(["as it stands now"]);
    expect(t.render()).toContain("│ the newer one");
    expect(t.render()).not.toContain("the older one");
    expect(t.render().split("\n")[0]).toMatch(
      /^┌ P2 · Create b · ✓ done ccccccc ─/,
    );
    // The title and what is under it are of one moment: it stands otherwise, so it is read again, once.
    await flush();
    expect(readPhase).toHaveBeenCalledTimes(4);
    expect(t.render()).toContain("│ as it stands now");
    expect(t.render()).not.toContain("the newer one");
    expect(readPhase).toHaveBeenCalledTimes(4);
    // A phase that was rewritten under its id and mark is read again too.
    const rewritten = objectivePanel();
    const again = rewritten.objective?.view.phases[1];
    if (again)
      Object.assign(again, {
        state: "done",
        mark: "✓ done ccccccc",
        title: "Create b otherwise",
      });
    t.readPanel.mockResolvedValue(rewritten);
    t.signal();
    await flush();
    readPhase.mockResolvedValueOnce(["its new goal"]);
    expect(t.render().split("\n")[0]).toContain("Create b otherwise");
    await flush();
    expect(t.render()).toContain("│ its new goal");
    expect(readPhase).toHaveBeenCalledTimes(5);
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toMatch(/│ › P2/);
  });

  it("starts every visit on the overview, whatever was open", async () => {
    const t = setup();
    await t.enter();
    t.send("\r");
    expect(t.def.screens.depth).toBe(2);
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    t.send("\t");
    t.send("\r");
    expect(t.render()).toContain("Transcript");
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(t.render()).toContain("Agents");
    // And with the cursors where a visit begins.
    expect(t.render()).toMatch(/│ › P2/);
    expect(t.render().split("\n").at(-1)).toContain("enter open the phase");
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
    t.send("\t");
    t.send("\r");
    t.send("\t");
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
    t.send("\r");
    t.def.onEscape?.(t.mode);
    t.send("\t");
    t.send("\r");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });

  it("sends each action with the key of its objective to where the user is, and leaves for its answer", async () => {
    const t = setup(objectiveList());
    for (const [key, line] of [
      ["\r", `/obj open ${RETRY_KEY}`],
      ["A", `/obj archive ${RETRY_KEY}`],
      ["c", "/orca config"],
    ] as const) {
      await t.enter();
      t.send(key);
      expect(t.dispatch).toHaveBeenLastCalledWith(line);
      expect(t.mode.switchTo).toHaveBeenLastCalledWith("normal");
    }
    expect(t.dispatch).toHaveBeenCalledTimes(3);
    const detail = setup(objectivePanel({ loaded: false }));
    await detail.enter();
    detail.send("A");
    expect(detail.dispatch).toHaveBeenLastCalledWith(
      `/obj archive ${OBJECTIVE_KEY}`,
    );
    await detail.enter();
    detail.send("c");
    expect(detail.dispatch).toHaveBeenLastCalledWith("/orca config");
    await detail.enter();
    detail.send("i");
    expect(detail.dispatch).toHaveBeenLastCalledWith(
      `/obj open ${OBJECTIVE_KEY}`,
    );
    // This Pi's own is no session to go into: the view just closes.
    const own = setup(objectivePanel());
    await own.enter();
    own.send("i");
    expect(own.dispatch).not.toHaveBeenCalled();
    expect(own.mode.switchTo).toHaveBeenLastCalledWith("normal");
  });

  it("closes a session with X, only one that runs here, and leaves the view for what the command says", async () => {
    const t = setup(objectiveList());
    await t.enter();
    const hint = () => t.render().split("\n").at(-1) ?? "";
    // The one that does not run has no session to close: the key is not offered, and does nothing.
    t.send("G");
    expect(titles(t.render())[2]).toBe("› Idle");
    expect(hint()).toMatch(
      /^ enter go in · v details · A archive · c config +\? keys · esc close$/,
    );
    t.send("X");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("k");
    expect(hint()).toContain("v details · X close session · A archive");
    // A small x only ever takes a row off a list, and here there is none to take.
    t.send("x");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("X");
    expect(t.dispatch).toHaveBeenLastCalledWith(`/obj close ${OBJECTIVE_KEY}`);
    // It asks nothing: what it did, or why not, is said in the chat.
    expect(t.mode.switchTo).toHaveBeenLastCalledWith("normal");
    // A new visit starts anew, at the top.
    t.def.onExit?.(t.mode);
    await t.enter();
    expect(titles(t.render())).toEqual(["› Retry", "  Two files", "  Idle"]);
  });

  it("calls the command in the hub with the key that asked for it, not through Pi", async () => {
    const t = setup(objectiveList());
    const ran: unknown[] = [];
    registerSlashAlias({} as ExtensionAPI, {
      name: "obj",
      description: "",
      run: (args) => ran.push([args, typedSince(whenGiven())]),
    });
    try {
      Object.assign(t.mode, {
        target: targetOf(undefined, () => ran.push("Pi's queue")),
      });
      for (const key of ["\r", "A", "X"]) {
        await t.enter();
        inRoom(() => {
          t.send(key);
        });
        // A command that looks later sees that one more key came.
        inRoom(() => {
          keyPressed();
        });
      }
      expect(ran).toEqual([
        [`open ${RETRY_KEY}`, false],
        [`archive ${RETRY_KEY}`, false],
        [`close ${RETRY_KEY}`, false],
      ]);
    } finally {
      registerSlashAlias({} as ExtensionAPI, { name: "obj", description: "" });
    }
  });

  it("acts on nothing once the selected objective is gone, until the cursor moves", async () => {
    const t = setup(objectiveList());
    await t.enter();
    t.send("j");
    const [first, , third] = rowsOf(objectiveList());
    t.readPanel.mockResolvedValue(objectiveList([first, third]));
    t.signal();
    await flush();
    expect(titles(t.render())).toEqual(["  Retry", "  Idle"]);
    const reads = t.readPanel.mock.calls.length;
    for (const key of ["X", "A", "\r", "v"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.readPanel).toHaveBeenCalledTimes(reads);
    expect(t.render().split("\n").at(-1)).toMatch(/^ c config +\? keys/);
    // Nor does reading the list anew choose one.
    t.send("r");
    await flush();
    expect(titles(t.render())).toEqual(["  Retry", "  Idle"]);
    t.send("j");
    t.send("X");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      `/obj close ${RETRY_KEY}`,
    );
  });

  it("acts on no objective the cursor moved to since the last frame", async () => {
    for (const key of ["X", "A", "\r", "v"]) {
      const t = setup(objectiveList());
      await t.enter();
      expect(titles(t.render())[0]).toBe("› Retry");
      const reads = t.readPanel.mock.calls.length;
      // Both come before another frame: the second is for a row nobody saw selected.
      t.fast("j");
      t.fast(key);
      expect(t.dispatch).not.toHaveBeenCalled();
      expect(t.readPanel).toHaveBeenCalledTimes(reads);
      expect(titles(t.render())[1]).toBe("› Two files");
      if (key === "v") continue;
      t.fast(key);
      expect(t.dispatch.mock.calls[0]?.[0]).toContain(OBJECTIVE_KEY);
    }
  });

  it("opens no phase or agent the cursor moved to since the last frame, and acts on nothing before the first", async () => {
    const two = panel();
    if (two.objective) two.objective.view.loaded = false;
    const t = setup(two);
    await t.enter();
    for (const key of ["X", "A", "i", "\r", "\t"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    t.render();
    t.fast("j");
    t.fast("\r");
    expect(t.def.screens.depth).toBe(1);
    // Nor an agent, right after the keys went to their list.
    t.send("\t");
    t.render();
    t.fast("j");
    t.fast("\r");
    expect(t.def.screens.depth).toBe(1);
    t.send("\r");
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("Transcript · plan");
  });

  it("does not go into the objective by an Enter meant for an agent that is gone", async () => {
    const t = setup(objectivePanel({ loaded: false }));
    await t.enter();
    t.send("\t");
    const gone = objectivePanel({ loaded: false });
    if (gone.objective) gone.objective.agents = [];
    t.readPanel.mockResolvedValue(gone);
    t.signal();
    await flush();
    // The keys stay with the agents, of which there is none: it opens no phase either.
    expect(t.render()).toContain("No agents yet.");
    expect(t.render().split("\n").at(-1)).toMatch(/^ tab phases · i go in/);
    t.send("\r");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    t.send("i");
    expect(t.dispatch).toHaveBeenCalledWith(`/obj open ${OBJECTIVE_KEY}`);
  });

  it("drops what is typed while another screen is opened, but for the key that closes the view", async () => {
    const t = setup(objectiveList());
    const opened = deferred();
    await t.enter();
    t.readPanel.mockReturnValueOnce(opened.promise);
    t.send("v");
    for (const key of ["j", "\r", "X", "A", "c", "r"]) t.send(key);
    expect(titles(t.render())[0]).toBe("› Retry");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    opened.resolve(objectivePanel({ key: RETRY_KEY, title: "Retry" }));
    await flush();
    expect(t.render()).toContain("┌ Retry · phases");
    // On the way back too.
    const back = deferred();
    t.readPanel.mockReturnValueOnce(back.promise);
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    for (const key of ["X", "\r", "i", "A"]) t.send(key);
    back.resolve(objectiveList());
    await flush();
    expect(titles(t.render())[0]).toBe("› Retry");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });

  it("acts on nothing where the screen has room for the borders alone", async () => {
    for (const over of [objectiveList(), panel()]) {
      const t = setup(over);
      await t.enter();
      const draw = (height: number) =>
        t.def.renderScreen?.(80, height, theme) ?? [];
      // Three rows are a box of two borders and the hint row.
      expect(draw(3).join("\n")).not.toContain("›");
      for (const key of ["\r", "X", "A", "i", "v", "\t"]) t.fast(key);
      expect(t.dispatch).not.toHaveBeenCalled();
      expect(t.def.screens.depth).toBe(1);
      expect(t.readPanel).toHaveBeenCalledTimes(1);
      // With one row more the row is there, and its keys with it.
      expect(draw(4).join("\n")).toContain("›");
      t.fast("A");
      expect(t.dispatch).toHaveBeenCalledOnce();
    }
  });

  it("shows the keys on ?, from which no key acts, nor the first one after it before a frame", async () => {
    const t = setup(objectiveList());
    await t.enter();
    t.send("?");
    expect(t.def.screens.depth).toBe(2);
    const keys = t.render();
    expect(keys).toContain("┌ Objectives · keys");
    for (const says of [
      "go into its conversation",
      "its details",
      "close its session",
      "archive it",
      "the settings",
    ])
      expect(keys).toContain(says);
    for (const key of ["A", "X", "\r", "v"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    // The list is not on screen again yet: the key is for nothing the user sees.
    t.fast("A");
    expect(t.dispatch).not.toHaveBeenCalled();
    t.send("A");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      `/obj archive ${RETRY_KEY}`,
    );
  });

  it("acts on nothing by a key that comes right after a phase or a transcript, before the details are drawn again", async () => {
    const t = setup(objectivePanel({ loaded: false }));
    await t.enter();
    for (const into of ["\r", "\t"]) {
      t.send(into);
      if (into === "\t") t.send("\r");
      expect(t.def.screens.depth).toBe(2);
      t.render();
      expect(t.def.onEscape?.(t.mode)).toBe(true);
      for (const key of ["A", "X", "i", "\r"]) t.fast(key);
      expect(t.dispatch).not.toHaveBeenCalled();
      expect(t.def.screens.depth).toBe(1);
    }
    t.send("A");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
      `/obj archive ${OBJECTIVE_KEY}`,
    );
  });

  it("keeps the keys up when the agent of the transcript under them is gone, and says so there", async () => {
    const t = setup();
    await t.enter();
    t.send("\t");
    t.send("\r");
    await flush();
    t.send("?");
    expect(t.def.screens.depth).toBe(3);
    t.readPanel.mockResolvedValue(panel({ agents: [] }));
    t.signal();
    await flush();
    expect(t.def.screens.depth).toBe(3);
    expect(t.render()).toContain("┌ Objectives · keys");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("┌ Transcript ─");
    expect(t.render()).toContain("│ This agent is no longer listed.");
    // The next read finds it on top, and takes it away.
    t.signal();
    await flush();
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("No agents yet.");
  });

  it("says that a recording could not be read, not that the agent said nothing", async () => {
    const t = setup();
    t.replay.mockResolvedValue(undefined as never);
    await t.enter();
    t.send("\t");
    t.send("j");
    t.send("\r");
    await flush();
    expect(t.render()).toContain("┌ Transcript · plan");
    expect(t.render()).toContain("│ Its recording could not be read.");
    expect(t.render()).not.toContain("said nothing");
  });

  it("offers tab only to a list that has rows, and the key goes nowhere else", async () => {
    const lone = panel({ agents: [] });
    const t = setup(lone);
    await t.enter();
    const hint = () => t.render().split("\n").at(-1) ?? "";
    expect(hint()).toMatch(/^ enter open the phase · i go in/);
    expect(hint()).not.toContain("tab");
    t.send("\t");
    t.send("\r");
    expect(t.render()).toContain("┌ P2 · Create b");
  });

  it("ignores Enter while loading", async () => {
    const t = setup();
    const pending = deferred();
    t.readPanel.mockReturnValueOnce(pending.promise);
    t.def.onEnter?.(t.mode);
    t.send("\r");
    t.send("i");
    t.send("v");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.render()).toContain("Reading the objectives…");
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
    expect(unreported).toContain("tokens ↑0 ↓0 · 1 agent has not said");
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
    t.send("\t");
    t.send("\r");
    await flush();
    expect(t.render()).toContain("Transcript");
    t.readPanel.mockResolvedValue(panel({ agents: [] }));
    t.signal();
    await flush();
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("Agents");
    expect(t.render()).toContain("No agents yet.");
    expect(t.render()).not.toMatch(/│ › (?!P2)/);
  });

  it("re-reads the tail on a publish while the transcript is up, one read at a time", async () => {
    const t = setup();
    await t.enter();
    t.send("\t");
    t.send("\r");
    await flush();
    expect(t.replay).toHaveBeenCalledTimes(1);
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
    t.send("\t");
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
    expect(t.render()).toContain("› P2");
    t.readPanel.mockResolvedValue(
      objectivePanel({
        phases: objectivePanel().objective?.view.phases.slice(0, 1),
      }),
    );
    t.signal();
    await flush();
    // No row has the cursor, and so no key opens one.
    expect(t.render()).not.toMatch(/│ › P/);
    expect(t.render().split("\n").at(-1)).not.toContain("enter");
    t.send("\r");
    expect(t.def.screens.depth).toBe(1);
    t.send("j");
    expect(t.render()).toContain("› P1");
  });

  it("goes on with the agents' clocks in the details too", async () => {
    const t = setup();
    await t.enter();
    expect(t.render()).toContain("● running    3m12s");
    vi.mocked(t.mode.requestRender).mockClear();
    t.look();
    expect(t.mode.requestRender).toHaveBeenCalledOnce();
  });

  it("r reads again and replaces the subscription", async () => {
    const t = setup();
    await t.enter();
    t.send("r");
    expect(t.render()).toContain("│ Reading the objectives…");
    await flush();
    expect(t.readPanel).toHaveBeenCalledTimes(2);
    expect(t.subscribe).toHaveBeenCalledTimes(2);
    expect(t.listeners.size).toBe(1);
    t.def.onExit?.(t.mode);
    expect(t.listeners.size).toBe(0);
  });
});

describe("empty state and lifecycle", () => {
  it("says in its box that the objectives could not be read, stays, and reads again on r", async () => {
    const t = setup();
    t.readPanel.mockRejectedValueOnce(new Error("boom\nat x"));
    await t.enter();
    expect(t.notify).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
    const drawn = t.render().split("\n");
    expect(drawn[0]).toMatch(/^┌ Objectives ─+┐$/);
    expect(drawn[1]).toMatch(
      /^│ The objectives could not be read: boom at x +│$/,
    );
    expect(t.render()).toContain("│ r reads them again");
    expect(drawn.at(-1)).toMatch(/^ +\? keys · esc close$/);
    // No other key does anything there.
    for (const key of ["\r", "A", "X", "v", "c", "j"]) t.send(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.readPanel).toHaveBeenCalledTimes(1);
    t.send("r");
    expect(t.render()).toContain("│ Reading the objectives…");
    await flush();
    expect(t.render()).toContain("┌ Two files · phases");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
  });

  it("offers the conversion in a conventional checkout", async () => {
    const convertible = setup({ convertible: true });
    await convertible.enter();
    expect(convertible.dispatch).toHaveBeenCalledExactlyOnceWith(
      "/git worktree init",
    );
    expect(convertible.mode.switchTo).toHaveBeenCalledExactlyOnceWith("normal");
    expect(convertible.notify).not.toHaveBeenCalled();
    expect(convertible.subscribe).not.toHaveBeenCalled();
    expect(convertible.render()).toContain("│ Reading the objectives…");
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
    expect(t.render()).toContain("│ Reading the objectives…");
    expect(before).toContain("│ build running");
  });
});

describe("objectives", () => {
  it("opens the phase the cursor is on with Enter, and never moves the session by it", async () => {
    const t = setup(objectivePanel());
    await t.enter();
    expect(t.render()).toContain("┌ Two files · phases · 1 of 4 done");
    t.send("j");
    expect(t.render()).toContain("› P3");
    t.send("\r");
    expect(t.render()).toContain("┌ P3 · Create c · ◌ pending");
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    expect(t.render()).toContain("› P3");
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
  });

  it("opens an executor agent's transcript from its own file", async () => {
    const t = setup(objectivePanel());
    await t.enter();
    t.send("\t");
    t.send("\r");
    await flush();
    expect(t.replay).toHaveBeenCalledWith(implementFile);
    expect(t.render()).toContain("Transcript · implement");
    t.def.onEscape?.(t.mode);
  });

  it("reads the objective again on the objectives signal, keeping the cursor", async () => {
    const t = setup(objectivePanel());
    await t.enter();
    t.send("k");
    expect(t.render()).toContain("│ build running");
    t.readPanel.mockResolvedValue(
      objectivePanel({ state: "blocked", executor: undefined }),
    );
    t.signal();
    expect(t.readPanel).toHaveBeenCalledTimes(2);
    await flush();
    expect(t.render()).not.toContain("│ build ");
    expect(t.render()).toContain("┌ Agents · 1 running ──");
    expect(t.render()).toContain("› P1");
    t.def.onExit?.(t.mode);
    expect(t.objectiveListeners.size).toBe(0);
  });

  it("reads once more when something changed while it read", async () => {
    const t = setup(objectiveList());
    await t.enter();
    const [first, second, third] = rowsOf(objectiveList());
    const old = deferred();
    t.readPanel.mockReturnValueOnce(old.promise);
    t.signal();
    t.readPanel.mockResolvedValue(
      objectiveList([first, second, { ...third, title: "Asks" }]),
    );
    t.signal();
    t.signal();
    expect(t.readPanel).toHaveBeenCalledTimes(2);
    old.resolve(objectiveList());
    await flush();
    expect(titles(t.render())[2]).toBe("  Asks");
    expect(t.readPanel).toHaveBeenCalledTimes(3);
  });

  it("follows what changed without moving a row, new ones last", async () => {
    const t = setup(objectiveList());
    await t.enter();
    t.send("j");
    const [first, second, third] = rowsOf(objectiveList());
    const added = row({ key: "new", title: "New" });
    t.readPanel.mockResolvedValue(
      objectiveList([added, { ...third }, { ...first }, { ...second }]),
    );
    t.signal();
    await flush();
    expect(t.readPanel).toHaveBeenLastCalledWith(t.mode.ctx, null, true);
    expect(titles(t.render())).toEqual([
      "  Retry",
      "› Two files",
      "  Idle",
      "  New",
    ]);
    // Asked to, it sorts again, the cursor still on the same one.
    t.send("r");
    await flush();
    expect(titles(t.render())).toEqual([
      "  New",
      "  Idle",
      "  Retry",
      "› Two files",
    ]);
  });

  it("shows one in detail with v, and is back at the list with one Escape, telling what is on screen", async () => {
    const t = setup(objectiveList());
    t.readPanel.mockImplementation(async (_ctx, detail) =>
      detail ? panel() : objectiveList(),
    );
    await t.enter();
    t.render();
    expect(t.shown()).toEqual({ detail: RETRY_KEY });
    t.send("j");
    // The retired key does nothing.
    t.send("d");
    await flush();
    expect(t.readPanel).toHaveBeenCalledTimes(1);
    t.send("v");
    await flush();
    expect(t.readPanel).toHaveBeenLastCalledWith(
      t.mode.ctx,
      OBJECTIVE_KEY,
      true,
    );
    expect(t.render()).toContain("┌ Two files · phases");
    expect(t.render()).toMatch(/│ › P2/);
    expect(t.render().split("\n").at(-1)).toMatch(/esc back$/);
    expect(t.shown()).toEqual({ detail: OBJECTIVE_KEY });
    // Under a phase and a transcript it is still the one in detail.
    for (const key of ["j", "\t"]) {
      t.send(key);
      t.send("\r");
      t.render();
      expect(t.def.screens.depth).toBe(2);
      expect(t.shown()).toEqual({ detail: OBJECTIVE_KEY });
      expect(t.def.onEscape?.(t.mode)).toBe(true);
      expect(t.def.screens.depth).toBe(1);
    }
    // One step, with the keys in the agents and a cursor on each list.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    await flush();
    expect(titles(t.render())[1]).toBe("› Two files");
    expect(t.render().split("\n").at(-1)).toMatch(/esc close$/);
    expect(t.def.onEscape?.(t.mode)).toBe(false);
    // Another one's details begin as theirs do, not where these were left.
    t.send("v");
    await flush();
    expect(t.render()).toMatch(/│ › P2/);
    expect(t.render().split("\n").at(-1)).toContain("enter open the phase");
  });

  it("stays at the list when one does not read, and says why on the last row of its box until the next key", async () => {
    const t = setup(objectiveList());
    t.readPanel.mockImplementation(async (_ctx, detail) => {
      if (detail) throw new Error("Corrupt\nplan");
      return objectiveList();
    });
    await t.enter();
    t.send("v");
    // While it is read no key acts, and so none is offered.
    expect(t.render().split("\n").at(-1)).toMatch(/^ +\? keys · esc close$/);
    await flush();
    expect(t.notify).not.toHaveBeenCalled();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
    const rows = t.render().split("\n");
    expect(rows[0]).toContain("┌ Objectives");
    const end = rows.findIndex((row) => row.startsWith("└"));
    expect(rows.slice(end - 2, end).join("\n")).toMatch(
      /│ Its details could not be read: Corrupt plan +│\n│ 2 archived/,
    );
    expect(rows.at(-1)).toContain("enter go in · v details");
    t.send("j");
    expect(t.render()).not.toContain("could not be read");
    expect(titles(t.render())[1]).toBe("› Two files");
  });

  it("keeps the keys screen that was opened while the details were read, and takes the answer away with the wheel too", async () => {
    const t = setup(objectiveList());
    const slow = deferred();
    t.readPanel.mockImplementation(async (_ctx, detail) =>
      detail ? slow.promise : objectiveList(),
    );
    await t.enter();
    t.send("v");
    t.send("?");
    expect(t.render()).toContain("┌ Objectives · keys");
    slow.resolve(objectivePanel());
    await flush();
    // Still there: closing it is the user's, and then the details are under it.
    expect(t.def.screens.depth).toBe(2);
    expect(t.render()).toContain("┌ Objectives · keys");
    // No key acts on the details before they are drawn.
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    for (const key of ["A", "X", "\r"]) t.fast(key);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.def.screens.depth).toBe(1);
    expect(t.render()).toContain("┌ Two files · phases");

    // What was said of one row goes when the wheel moves the cursor.
    const failing = setup(objectiveList());
    failing.readPanel.mockImplementation(async (_ctx, detail) => {
      if (detail) throw new Error("Corrupt plan");
      return objectiveList();
    });
    await failing.enter();
    failing.send("v");
    await flush();
    expect(failing.render()).toContain("Its details could not be read");
    failing.def.scroller?.()?.({ rows: 1 });
    expect(failing.render()).not.toContain("could not be read");
  });

  it("is one step from the list when the objective that was open does not read any more", async () => {
    const t = setup(objectiveList());
    t.readPanel.mockImplementation(async (_ctx, detail) =>
      detail ? objectivePanel() : objectiveList(),
    );
    await t.enter();
    t.send("j");
    t.send("v");
    await flush();
    expect(t.render()).toContain("┌ Two files · phases");
    t.readPanel.mockImplementation(async (_ctx, detail) => {
      if (detail) throw new Error("Corrupt plan");
      return objectiveList();
    });
    t.send("r");
    await flush();
    expect(t.render()).toContain(
      "│ The objective could not be read: Corrupt plan",
    );
    expect(t.render()).toContain(
      "│ r reads it again · esc is back at the list",
    );
    expect(t.render().split("\n").at(-1)).toMatch(/^ +\? keys · esc back$/);
    // r asks for that objective again; esc is the list, with the cursor on it.
    t.send("r");
    await flush();
    expect(t.readPanel).toHaveBeenLastCalledWith(
      expect.anything(),
      OBJECTIVE_KEY,
    );
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    await flush();
    expect(t.mode.switchTo).not.toHaveBeenCalled();
    expect(t.render()).toContain("┌ Objectives · 3");
    expect(titles(t.render())[1]).toBe("› Two files");
    expect(t.def.onEscape?.(t.mode)).toBe(false);
  });

  it("says in the details why esc could not go back to the list, and in a transcript that the objective did not read", async () => {
    const t = setup();
    await t.enter();
    expect(t.render()).toContain("┌ Two files · phases");
    t.readPanel.mockRejectedValueOnce(new Error("boom"));
    expect(t.def.onEscape?.(t.mode)).toBe(true);
    await flush();
    // The details stay, with the answer on the last row of the box the keys are in.
    const rows = t.render().split("\n");
    expect(rows[0]).toContain("┌ Two files · phases");
    const end = rows.findIndex((row) => row.startsWith("└"));
    expect(rows[end - 1]).toMatch(/^│ Its details could not be read: boom +│/);
    t.send("j");
    expect(t.render()).not.toContain("could not be read");
    // A transcript whose objective is read again, and does not read.
    t.send("\t");
    t.send("\r");
    await flush();
    expect(t.render()).toContain("┌ Transcript");
    t.readPanel.mockRejectedValueOnce(new Error("gone\nfor now"));
    t.send("r");
    await flush();
    expect(t.render()).toContain(
      "│ The objective could not be read: gone for now",
    );
    expect(t.render()).toContain("│ r reads it again");
    expect(t.render()).not.toContain("Reading the objective");
    // No scroll key moves the transcript that is not on screen.
    for (const key of ["\x1b[H", "k", "\x1b[5~"]) t.send(key);
    t.send("r");
    await flush();
    expect(t.render()).not.toContain("could not be read");
    expect(t.render()).toContain("┌ Transcript");
    expect(t.render()).not.toContain("scrolled");
  });
});

describe("the status of the objective under the cursor", () => {
  const IDLE_KEY = "20261106-140000-idle";
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  /** The list, entered and drawn, with what was read of its first row. */
  async function opened(list = objectiveList()) {
    const t = setup(list);
    const enter = async () => {
      t.def.onEnter?.(t.mode);
      await wait();
      t.render();
      await wait();
    };
    /** Presses `key` and draws the frame that comes of it. */
    const press = (key: string) => {
      t.send(key);
      return t.render();
    };
    await enter();
    const asked = () => t.status.mock.calls.map(([key]) => key);
    return { ...t, enter, press, asked };
  }

  it("starts on the objective they are in, and else on the first", async () => {
    const first = await opened();
    expect(first.render()).toContain("› Retry");
    expect(first.asked()).toEqual([RETRY_KEY]);
    expect(first.render()).toContain(`feature/${RETRY_KEY}`);
    const [one, two, three] = rowsOf(objectiveList());
    const t = await opened(
      objectiveList([one, two, { ...three, current: true }]),
    );
    expect(t.render()).toContain("› ◆ Idle");
    expect(t.asked()).toEqual([IDLE_KEY]);
    expect(t.shown()?.detail).toBe(IDLE_KEY);
  });

  it("reads only where the cursor rests, by one reader a visit", async () => {
    const t = await opened();
    t.press("j");
    expect(t.render()).toContain("│ Reading…");
    await wait(100);
    // Nor does a change hurry it.
    t.signal();
    t.press("j");
    await wait(100);
    expect(t.asked()).toEqual([RETRY_KEY]);
    await wait(50);
    expect(t.asked()).toEqual([RETRY_KEY, IDLE_KEY]);
    expect(t.render()).toContain(`feature/${IDLE_KEY}`);
    // What was read stays for the visit, and is read again.
    expect(t.press("k")).toContain("│ Reading…");
    expect(t.press("k")).toContain(`feature/${RETRY_KEY}`);
    await wait(150);
    expect(t.asked()).toEqual([RETRY_KEY, IDLE_KEY, RETRY_KEY]);
    expect(t.statusReader).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never draws what was read of one as another's, however late it comes", async () => {
    const t = await opened();
    const slow = deferred<ReturnType<typeof statusOf>>();
    t.status.mockReturnValueOnce(slow.promise);
    t.press("j");
    await wait(150);
    // On to the next, back over the first, while that is still out.
    t.press("j");
    await wait(150);
    expect(t.asked()).toEqual([RETRY_KEY, OBJECTIVE_KEY]);
    expect(t.render()).not.toContain("branch ");
    slow.resolve(statusOf(OBJECTIVE_KEY));
    await wait();
    expect(t.asked()).toEqual([RETRY_KEY, OBJECTIVE_KEY, IDLE_KEY]);
    expect(t.render()).toContain(`feature/${IDLE_KEY}`);
    expect(t.render()).not.toContain(`feature/${OBJECTIVE_KEY}`);
    expect(t.press("k")).toContain(`feature/${OBJECTIVE_KEY}`);
  });

  it("drops a read that ends after the visit, or after all is read anew", async () => {
    const t = await opened();
    for (const over of ["r", "a new visit"]) {
      const slow = deferred<ReturnType<typeof statusOf>>();
      t.status.mockReturnValueOnce(slow.promise);
      t.signal();
      await wait();
      if (over === "r") {
        t.send("r");
        await wait();
        t.render();
        await wait();
      } else {
        t.def.onExit?.(t.mode);
        await t.enter();
      }
      slow.resolve(statusOf(RETRY_KEY, { branch: "feature/late" }));
      await wait();
      expect(t.render()).toContain(`feature/${RETRY_KEY}`);
      expect(t.render()).not.toContain("feature/late");
    }
    t.press("j");
    t.def.onExit?.(t.mode);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("follows what changes, and goes by its row where that was read later", async () => {
    const t = await opened();
    const [first, second, third] = rowsOf(objectiveList());
    const standing = standingOf({ planning: true });
    t.status.mockResolvedValue(
      statusOf(RETRY_KEY, { standing, says: "of the planning" }),
    );
    t.signal();
    t.signal();
    await wait();
    expect(t.asked()).toHaveLength(3);
    // The list was read before that says so.
    expect(t.render()).toContain("│ ● planning");
    expect(t.render()).toContain("of the planning");
    const slow = deferred<ReturnType<typeof statusOf>>();
    t.status.mockReturnValueOnce(slow.promise);
    t.readPanel.mockResolvedValue(
      objectiveList([{ ...first, standing: standingOf({}) }, second, third]),
    );
    t.signal();
    await wait();
    expect(t.render()).toContain("│ · not running");
    expect(t.render()).not.toContain("planning");
    expect(t.render()).toContain(`feature/${RETRY_KEY}`);
  });

  it("goes when the row it is of vanishes, and comes with the next one", async () => {
    const t = await opened();
    const [, second, third] = rowsOf(objectiveList());
    t.readPanel.mockResolvedValue(objectiveList([second, third]));
    t.signal();
    await wait();
    expect(t.render()).toContain("┌ Nothing is selected ─");
    expect(t.render()).not.toContain(RETRY_KEY);
    expect(t.shown()).toEqual({});
    const reads = t.asked().length;
    t.signal();
    await wait(200);
    expect(t.asked()).toHaveLength(reads);
    t.press("j");
    await wait();
    expect(t.render()).toContain(`feature/${OBJECTIVE_KEY}`);
  });

  it("says that one does not read, leaves the list at work, and tries again", async () => {
    const t = await opened();
    t.status.mockRejectedValueOnce(new Error("Corrupt plan"));
    t.press("j");
    await wait(150);
    expect(t.render()).toContain("Corrupt plan");
    expect(t.notify).not.toHaveBeenCalled();
    expect(titles(t.render())[1]).toBe("› Two files");
    t.signal();
    await wait();
    expect(t.render()).not.toContain("Corrupt plan");
    expect(t.render()).toContain(`feature/${OBJECTIVE_KEY}`);
  });

  it("holds back no key while it is read", async () => {
    for (const [key, line] of [
      ["\r", `/obj open ${OBJECTIVE_KEY}`],
      ["X", `/obj close ${OBJECTIVE_KEY}`],
      ["A", `/obj archive ${OBJECTIVE_KEY}`],
    ] as const) {
      const t = await opened();
      t.status.mockReturnValue(new Promise(() => {}));
      t.press("j");
      await wait(150);
      t.send(key);
      expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(line);
    }
    const t = await opened();
    t.status.mockReturnValue(new Promise(() => {}));
    t.press("j");
    t.readPanel.mockResolvedValue(objectivePanel());
    t.press("v");
    expect(t.shown()?.detail).toBe(OBJECTIVE_KEY);
    await wait(200);
    expect(t.render()).toContain("· phases · ");
    // Its place is taken: only the details are read now.
    const reads = t.asked().length;
    t.signal();
    await wait();
    expect(t.asked()).toHaveLength(reads);
    // And back at the list it is there again.
    t.readPanel.mockResolvedValue(objectiveList());
    t.status.mockImplementation(async (key) => statusOf(key));
    t.def.onEscape?.(t.mode);
    await wait();
    expect(t.render()).toContain("› Two files");
    expect(t.shown()?.detail).toBe(OBJECTIVE_KEY);
  });

  it("gives up a read that is out when the details open, and starts anew after them", async () => {
    const t = await opened();
    const slow = deferred<ReturnType<typeof statusOf>>();
    t.status.mockReturnValueOnce(slow.promise);
    t.press("j");
    await wait(150);
    expect(t.asked()).toEqual([RETRY_KEY, OBJECTIVE_KEY]);
    t.readPanel.mockResolvedValue(objectivePanel());
    t.press("v");
    await wait();
    expect(t.render()).toContain("· phases · ");
    // Nothing was begun for the list that was still there.
    expect(t.asked()).toHaveLength(2);
    t.readPanel.mockResolvedValue(objectiveList());
    t.def.onEscape?.(t.mode);
    await wait();
    t.render();
    t.press("j");
    await wait(150);
    expect(t.asked()).toEqual([
      ...[RETRY_KEY, OBJECTIVE_KEY],
      ...[OBJECTIVE_KEY, IDLE_KEY],
    ]);
    expect(t.render()).toContain(`feature/${IDLE_KEY}`);
    slow.resolve(statusOf(OBJECTIVE_KEY, { branch: "feature/late" }));
    await wait();
    expect(t.press("k")).not.toContain("feature/late");
  });

  it("is followed again when the details do not read", async () => {
    const t = await opened();
    t.readPanel.mockRejectedValueOnce(new Error("Corrupt plan"));
    t.press("v");
    vi.mocked(t.mode.requestRender).mockClear();
    await wait();
    expect(t.mode.requestRender).toHaveBeenCalled();
    t.render();
    await wait();
    expect(t.asked()).toEqual([RETRY_KEY, RETRY_KEY]);
    expect(t.shown()?.detail).toBe(RETRY_KEY);
  });

  it("goes on with its clock at every look, and reads nothing for it", async () => {
    const t = await opened();
    const build = { phase: "P2", total: 4, stage: "implement" };
    t.status.mockImplementation(async (key) =>
      statusOf(key, {
        work: { build, since: "2026-09-01T10:01:00.000Z" },
      }),
    );
    t.press("j");
    await wait(150);
    expect(t.render()).toContain("● building P2 of 4 implement  ·  2m12s");
    const reads = [t.asked().length, t.readPanel.mock.calls.length];
    vi.mocked(t.mode.requestRender).mockClear();
    vi.mocked(Date.now).mockReturnValue(NOW + 1000);
    t.look();
    expect(t.mode.requestRender).toHaveBeenCalledOnce();
    expect(t.render()).toContain("● building P2 of 4 implement  ·  2m13s");
    expect([t.asked().length, t.readPanel.mock.calls.length]).toEqual(reads);
  });

  it("reads nothing where a short screen has the list alone, until there is room", async () => {
    const t = setup(objectiveList());
    t.def.onEnter?.(t.mode);
    await wait();
    const short = () => t.def.renderScreen?.(100, 10, theme).join("\n");
    expect(short()).toContain("› Retry");
    await wait(200);
    expect(t.statusReader).not.toHaveBeenCalled();
    expect(t.shown()).toEqual({});
    vi.mocked(t.mode.requestRender).mockClear();
    t.look();
    expect(t.mode.requestRender).not.toHaveBeenCalled();
    t.render();
    await wait();
    expect(t.status).toHaveBeenCalledExactlyOnceWith(RETRY_KEY);
    short();
    expect(t.shown()?.detail).toBeUndefined();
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
      expect(logs).toBe(logRootOf(bare.commonDir));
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
      // The latest attempt's and the discussion's, each once; the
      // session's own recording is nobody's agent.
      expect(read.objective?.agents.map((a) => a.id).sort()).toEqual(
        [research.id, implement.id, review.id].sort(),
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

  it("looks the repository up once a visit, and asks git nothing over a recording that grows", async () => {
    const bare = createBareRepo();
    try {
      const ctx = { cwd: bare.main } as ExtensionContext;
      const objective = await loadedObjectiveBuilding(exec, bare.main);
      unload = objective.unload;
      const child = recordChild(await refreshLogRoot(pi, bare.main), {
        agent: "implement",
        cwd: bare.main,
      });
      objective.attemptJournal("1", "20261106-120000-loop-aaaaaa", [child.id]);
      const asked: string[] = [];
      const counting = {
        exec: (...args: Parameters<typeof exec.exec>) => {
          asked.push(args[1].join(" "));
          return exec.exec(...args);
        },
      } as unknown as ExtensionAPI;
      const read = statusReader(counting, ctx);
      expect((await read(objective.key)).agents).toHaveLength(1);
      expect(asked.some((args) => args.includes("rev-list"))).toBe(true);
      asked.length = 0;
      child.write({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
      } as never);
      expect((await read(objective.key)).agents).toMatchObject([
        { activity: { text: "replied" } },
      ]);
      expect(asked).toEqual([]);
      // Nor does the list, which the mode reads again on the same change.
      const t = setup();
      t.replaceHost({
        readPanel: (_ctx, detail, moved) =>
          readPanel(counting, ctx, detail, moved),
        statusReader: () => read,
      });
      await t.enter();
      await vi.waitFor(() => expect(t.render()).toContain("· phases"));
      const drawn = vi.mocked(t.mode.requestRender);
      drawn.mockClear();
      asked.length = 0;
      t.signal();
      await vi.waitFor(() => expect(drawn).toHaveBeenCalled());
      expect(asked).toEqual([]);
      t.def.onEscape?.(t.mode);
      await vi.waitFor(() => {
        expect(t.render()).toContain("┌ Objectives");
        expect(t.render()).toContain("branch ");
      });
      drawn.mockClear();
      asked.length = 0;
      child.write({ type: "notice", level: "stderr", lines: ["busy"] });
      t.signal();
      // The list and the status, each once it is read.
      await vi.waitFor(() => expect(drawn).toHaveBeenCalledTimes(2));
      expect(asked).toEqual([]);
      child.end({ status: "completed", exitCode: 0 });
    } finally {
      bare.cleanup();
    }
  });
});
