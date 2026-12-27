import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as LiveModule from "../../../src/core/subagents/live.ts";
import { createTranscript } from "../../../src/core/subagents/transcript.ts";

const ANCHOR = Symbol.for("orca.pi/live-agents/2");
/** Where the build before recordings anchored its registry, of shape 1. */
const OLD_ANCHOR = Symbol.for("orca.pi/live-agents");

/** A fresh evaluation of live.ts, as a second jiti load graph would make. */
async function evaluate(): Promise<typeof LiveModule> {
  vi.resetModules();
  return import("../../../src/core/subagents/live.ts");
}

function agent(
  id: string,
  overrides: Partial<LiveModule.LiveAgent> = {},
): LiveModule.LiveAgent {
  return {
    id,
    name: "worker",
    description: "does work",
    sessionId: "s1",
    model: null,
    cwd: "/work",
    status: "running",
    startedAt: 0,
    transcript: createTranscript({ id }).transcript,
    ...overrides,
  };
}

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[ANCHOR];
  delete (globalThis as Record<symbol, unknown>)[OLD_ANCHOR];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("live registry anchor", () => {
  it("shares one registry across independent evaluations", async () => {
    const runner = await evaluate();
    const view = await evaluate();
    expect(runner).not.toBe(view);

    const seen: string[][] = [];
    view.subscribeLiveAgents("s1", (ids) => seen.push([...ids]));

    runner.addLiveAgent(agent("a"));
    vi.advanceTimersByTime(runner.NOTIFY_INTERVAL_MS);
    runner.touchLiveAgent("a");
    vi.advanceTimersByTime(runner.NOTIFY_INTERVAL_MS);
    runner.settleLiveAgent("a", "completed");
    vi.advanceTimersByTime(runner.NOTIFY_INTERVAL_MS);

    expect(seen).toEqual([["a"], ["a"], ["a"]]);
    expect(view.liveAgent("a")?.status).toBe("completed");
    expect(view.liveAgents("s1").map((a) => a.id)).toEqual(["a"]);
  });

  it("replaces an anchor of a different shape", async () => {
    (globalThis as Record<symbol, unknown>)[ANCHOR] = {
      shape: 1,
      agents: new Map([["old", {}]]),
    };
    const live = await evaluate();
    live.addLiveAgent(agent("a"));
    expect(live.liveAgents("s1")).toHaveLength(1);
    expect(
      ((globalThis as Record<symbol, unknown>)[ANCHOR] as { shape: number })
        .shape,
    ).toBe(2);
  });

  it("shares nothing with the generation before it, whose code still runs after a reload", async () => {
    const holder = globalThis as Record<symbol, unknown>;
    /**
     * The old build's `registry()`, as a child it spawned or its pending
     * notification timer still calls it: anything that is not its own shape
     * under its own symbol is replaced.
     */
    const oldRegistry = () => {
      const existing = holder[OLD_ANCHOR] as
        | { shape?: number; agents: Map<string, unknown> }
        | undefined;
      if (existing?.shape === 1) return existing;
      const fresh = { shape: 1, agents: new Map<string, unknown>() };
      holder[OLD_ANCHOR] = fresh;
      return fresh;
    };
    oldRegistry().agents.set("survivor", {});

    const live = await evaluate();
    const seen: string[][] = [];
    live.subscribeLiveAgents("s1", (ids) => seen.push([...ids]));
    live.addLiveAgent(agent("a"));
    // The survivor's stream, and its settlement, between this build's calls.
    oldRegistry().agents.set("late", {});
    live.touchLiveAgent("a");
    oldRegistry().agents.delete("survivor");
    live.addLiveAgent(agent("b"));
    vi.advanceTimersByTime(live.NOTIFY_INTERVAL_MS);

    expect(live.liveAgents("s1").map((a) => a.id)).toEqual(["a", "b"]);
    expect(seen).toEqual([["a", "b"]]);
    expect([...oldRegistry().agents.keys()]).toEqual(["late"]);
    expect((holder[ANCHOR] as { shape: number }).shape).toBe(2);
    expect((holder[OLD_ANCHOR] as { shape: number }).shape).toBe(1);
  });
});

describe("live registry notifications", () => {
  it("coalesces changes into one notification per interval", async () => {
    const live = await evaluate();
    const seen: string[][] = [];
    live.subscribeLiveAgents("s1", (ids) => seen.push([...ids].sort()));

    live.addLiveAgent(agent("a"));
    live.addLiveAgent(agent("b"));
    for (let i = 0; i < 50; i++) live.touchLiveAgent("a");
    expect(seen).toEqual([]);

    vi.advanceTimersByTime(live.NOTIFY_INTERVAL_MS);
    expect(seen).toEqual([["a", "b"]]);
    vi.advanceTimersByTime(live.NOTIFY_INTERVAL_MS * 3);
    expect(seen).toHaveLength(1);
  });

  it("tells each listener only about its own session", async () => {
    const live = await evaluate();
    const one: string[][] = [];
    const two: string[][] = [];
    live.subscribeLiveAgents("s1", (ids) => one.push([...ids]));
    const stop = live.subscribeLiveAgents("s2", (ids) => two.push([...ids]));

    live.addLiveAgent(agent("a"));
    live.addLiveAgent(agent("b", { sessionId: "s2" }));
    vi.advanceTimersByTime(live.NOTIFY_INTERVAL_MS);
    expect(one).toEqual([["a"]]);
    expect(two).toEqual([["b"]]);
    expect(live.liveAgents("s2").map((a) => a.id)).toEqual(["b"]);

    stop();
    live.touchLiveAgent("b");
    vi.advanceTimersByTime(live.NOTIFY_INTERVAL_MS);
    expect(two).toHaveLength(1);
  });

  it("keeps notifying the others when a listener throws", async () => {
    const live = await evaluate();
    const seen: string[] = [];
    live.subscribeLiveAgents("s1", () => {
      throw new Error("broken view");
    });
    live.subscribeLiveAgents("s1", (ids) => seen.push(...ids));
    live.addLiveAgent(agent("a"));
    vi.advanceTimersByTime(live.NOTIFY_INTERVAL_MS);
    expect(seen).toEqual(["a"]);
  });
});

describe("live registry retention", () => {
  it("evicts the oldest settled completions and cancellations past the cap", async () => {
    const live = await evaluate();
    const count = live.SETTLED_KEPT + 3;
    for (let i = 0; i < count; i++) {
      live.addLiveAgent(agent(`a${i}`));
      live.settleLiveAgent(
        `a${i}`,
        i % 2 === 0 ? "completed" : "aborted",
        i % 2 === 0 ? undefined : "owner",
      );
    }
    const ids = live.liveAgents("s1").map((a) => a.id);
    expect(ids).toHaveLength(live.SETTLED_KEPT);
    expect(ids[0]).toBe("a3");
  });

  it("never evicts or dismisses a running agent, nor evicts an undismissed failure", async () => {
    const live = await evaluate();
    live.addLiveAgent(agent("running"));
    live.addLiveAgent(agent("failed"));
    live.settleLiveAgent("failed", "failed");
    for (let i = 0; i < live.SETTLED_KEPT + 5; i++) {
      live.addLiveAgent(agent(`c${i}`));
      live.settleLiveAgent(`c${i}`, "completed");
    }
    expect(live.liveAgent("running")?.status).toBe("running");
    expect(live.liveAgent("failed")?.status).toBe("failed");

    live.dismissLiveAgent("failed");
    expect(live.liveAgent("failed")).toBeUndefined();
    // A running agent refuses to be dismissed.
    live.dismissLiveAgent("running");
    expect(live.liveAgent("running")?.status).toBe("running");
  });

  it("notes that a settled agent's transcript was before the user, once, which hides it from nobody", async () => {
    const live = await evaluate();
    live.addLiveAgent(agent("failed"));
    live.addLiveAgent(agent("running"));
    live.seeLiveAgent("running");
    live.seeLiveAgent("nobody");
    live.settleLiveAgent("failed", "failed");
    await vi.advanceTimersByTimeAsync(live.NOTIFY_INTERVAL_MS);
    const told: string[][] = [];
    live.subscribeLiveAgents("s1", (ids) => told.push([...ids]));
    live.seeLiveAgent("failed");
    live.seeLiveAgent("failed");
    await vi.advanceTimersByTimeAsync(live.NOTIFY_INTERVAL_MS);
    expect(told).toEqual([["failed"]]);
    // Seen is not taken note of, and a reload reads the same.
    const reloaded = await evaluate();
    expect(
      reloaded
        .liveAgents("s1")
        .map(({ id, seen, acknowledged }) => [id, seen, acknowledged]),
    ).toEqual([
      ["failed", true, undefined],
      ["running", undefined, undefined],
    ]);
  });

  it("notes that a settled agent's end was taken note of, once, for whoever loads the code next too", async () => {
    const live = await evaluate();
    live.addLiveAgent(agent("failed"));
    live.addLiveAgent(agent("running"));
    live.acknowledgeLiveAgent("running");
    live.acknowledgeLiveAgent("nobody");
    live.settleLiveAgent("failed", "failed");
    await vi.advanceTimersByTimeAsync(live.NOTIFY_INTERVAL_MS);
    const seen: string[][] = [];
    live.subscribeLiveAgents("s1", (ids) => seen.push([...ids]));
    live.acknowledgeLiveAgent("failed");
    live.acknowledgeLiveAgent("failed");
    await vi.advanceTimersByTimeAsync(live.NOTIFY_INTERVAL_MS);
    expect(seen).toEqual([["failed"]]);
    // It stays listed, and a reload reads the same.
    const reloaded = await evaluate();
    expect(
      reloaded
        .liveAgents("s1")
        .map(({ id, acknowledged }) => [id, acknowledged]),
    ).toEqual([
      ["failed", true],
      ["running", undefined],
    ]);
  });

  it("keeps a leased agent until its last lease is released", async () => {
    const live = await evaluate();
    live.addLiveAgent(agent("held"));
    const releaseA = live.retainLiveAgent("held");
    const releaseO = live.retainLiveAgent("held");
    live.settleLiveAgent("held", "completed");
    for (let i = 0; i < live.SETTLED_KEPT + 2; i++) {
      live.addLiveAgent(agent(`c${i}`));
      live.settleLiveAgent(`c${i}`, "completed");
    }
    expect(live.liveAgent("held")).toBeDefined();
    releaseA();
    releaseA();
    expect(live.liveAgent("held")).toBeDefined();
    releaseO();
    expect(live.liveAgent("held")).toBeUndefined();
  });

  it("hides a dismissed leased agent at once and frees it on release", async () => {
    const live = await evaluate();
    live.addLiveAgent(agent("x"));
    live.settleLiveAgent("x", "failed");
    const release = live.retainLiveAgent("x");
    live.dismissLiveAgent("x");
    expect(live.liveAgents("s1")).toEqual([]);
    expect(live.liveAgent("x")).toBeUndefined();
    // A hidden entry still signals changes while leased. A freed one cannot.
    const changed = vi.fn();
    const flush = () => vi.advanceTimersByTime(live.NOTIFY_INTERVAL_MS);
    flush();
    live.subscribeLiveAgents("s1", changed);
    live.touchLiveAgent("x");
    flush();
    expect(changed).toHaveBeenCalledOnce();
    release();
    flush();
    changed.mockClear();
    live.touchLiveAgent("x");
    flush();
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("live registry across a session change", () => {
  it("drops the old session's settled agents and, later, its stragglers, but keeps them on a reload", async () => {
    const live = await evaluate();
    live.addLiveAgent(agent("kept"));
    live.settleLiveAgent("kept", "completed");
    live.pruneLiveAgents("s1");
    expect(live.liveAgents("s1").map((a) => a.id)).toEqual(["kept"]);

    live.addLiveAgent(agent("done"));
    live.settleLiveAgent("done", "completed");
    live.addLiveAgent(agent("failed"));
    live.settleLiveAgent("failed", "failed");
    live.addLiveAgent(agent("straggler"));
    const held = live.retainLiveAgent("done");

    live.pruneLiveAgents("s2");
    expect(live.liveAgent("failed")).toBeUndefined();
    // Leased and running entries stay, but the new session never lists them.
    expect(live.liveAgent("done")).toBeDefined();
    expect(live.liveAgent("straggler")?.status).toBe("running");
    expect(live.liveAgents("s2")).toEqual([]);

    // The old session's runner settles after the switch.
    live.settleLiveAgent("straggler", "aborted", "owner");
    expect(live.liveAgent("straggler")).toBeUndefined();
    held();
    expect(live.liveAgent("done")).toBeUndefined();

    live.addLiveAgent(agent("new", { sessionId: "s2" }));
    live.settleLiveAgent("new", "completed");
    expect(live.liveAgents("s2").map((a) => a.id)).toEqual(["new"]);
  });
});
