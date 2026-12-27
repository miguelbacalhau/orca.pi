import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enterRoom,
  leaveRoom,
  type ModeContext,
  type Room,
} from "../../../src/core/modal/api.ts";
import { takeSelection } from "../../../src/core/notifications/api.ts";
import {
  elapsed,
  failures,
  watchFailures,
} from "../../../src/session/agents/notice.ts";
import { FakeSource, liveAgent } from "./fixture.ts";

function watched(...seed: ReturnType<typeof liveAgent>[]) {
  const source = new FakeSource();
  source.agents.push(...seed);
  return { source, failed: failures("s1", source) };
}
const mode = () =>
  ({ switchTo: vi.fn() }) as unknown as ModeContext & {
    switchTo: ReturnType<typeof vi.fn>;
  };

afterEach(() => leaveRoom());

describe("failures", () => {
  it("has a notification for an agent of the session that failed, for as long as nobody took note of it", () => {
    const { source, failed } = watched();
    const heard = vi.fn();
    const stop = failed.follow(heard);
    const drafter = liveAgent("commit-drafter", { startedAt: 1000 });
    source.agents.push(drafter);
    // What a running agent streams is no change of what failed: nobody is
    // told, however often the registry says that something moved.
    for (let token = 0; token < 30; token++) source.emit();
    expect(heard).not.toHaveBeenCalled();
    expect(failed.list()).toEqual([]);
    Object.assign(drafter, { status: "failed", endedAt: 15_000 });
    source.emit();
    source.emit();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(failed.list()).toEqual([
      expect.objectContaining({
        id: "commit-drafter",
        title: "commit-drafter",
        reason: "failed after 14s",
        urgency: "failed",
        since: 15_000,
      }),
    ]);
    expect(failed.name).toBe("agent");
    // It is what the registry says: asked again, it is there again.
    expect(failed.list()).toHaveLength(1);
    stop();
    expect(source.listeners.size).toBe(0);
  });

  it("leaves a workflow's agents, self-reporting spawns, other outcomes, and other sessions alone", () => {
    const { failed } = watched(
      liveAgent("stage", {
        status: "failed",
        workflow: { runId: "r1", phase: "implement" },
      }),
      liveAgent("drafter", { status: "failed", reportsFailure: true }),
      liveAgent("done", { status: "completed" }),
      liveAgent("stopped", { status: "aborted" }),
      liveAgent("elsewhere", { status: "failed", sessionId: "s2" }),
    );
    expect(failed.list()).toEqual([]);
  });

  it("opens one in the agents mode with that agent selected, which resolves nothing by itself", () => {
    const { failed } = watched(liveAgent("research", { status: "failed" }));
    const [one] = failed.list();
    const hub = mode();
    expect(one?.open(hub)).toBeUndefined();
    expect(hub.switchTo).toHaveBeenCalledExactlyOnceWith("agents");
    expect(takeSelection("agents")).toBe("research");
    // Its transcript was not drawn yet: it is still there.
    expect(failed.list()).toHaveLength(1);
    // From a room too: the mode shows the hub's agents for the one asked for.
    enterRoom({ id: "room" } as unknown as Room);
    const inside = mode();
    expect(one?.open(inside)).toBeUndefined();
    expect(inside.switchTo).toHaveBeenCalledExactlyOnceWith("agents");
    expect(takeSelection("agents")).toBe("research");
  });

  it("is resolved by a dismissal alone: with its transcript before the user it is seen, and stays", () => {
    const { source, failed } = watched(
      liveAgent("one", { status: "failed" }),
      liveAgent("two", { status: "failed" }),
    );
    const heard = vi.fn();
    failed.follow(heard);
    failed.list()[0]?.dismiss?.(mode());
    expect(heard).toHaveBeenCalledTimes(1);
    expect(failed.list().map(({ id }) => id)).toEqual(["two"]);
    // The agent itself stays where it was.
    expect(source.liveAgents("s1")).toHaveLength(2);
    expect(failed.list()[0]?.seen).toBeUndefined();
    source.see("two");
    // Seen is another list, said once, and as often as it is asked.
    expect(heard).toHaveBeenCalledTimes(2);
    source.emit();
    expect(heard).toHaveBeenCalledTimes(2);
    expect(failed.list()).toMatchObject([
      { id: "two", seen: true, urgency: "failed" },
    ]);
    // What was seen is dismissed like any other.
    failed.list()[0]?.dismiss?.(mode());
    expect(failed.list()).toEqual([]);
    expect(source.liveAgents("s1")).toHaveLength(2);
  });

  it("leaves out one that a registry from before an update marked as taken note of when it was seen", () => {
    // Such a registry outlives a reload, and knew one mark for both.
    const { failed } = watched(
      liveAgent("old", { status: "failed", acknowledged: true }),
    );
    expect(failed.list()).toEqual([]);
  });

  it("tells that one was taken note of, although the list was read before the registry told of its failure", () => {
    const { source, failed } = watched();
    const heard = vi.fn();
    failed.follow(heard);
    const research = liveAgent("research");
    source.agents.push(research);
    // It fails, and something else has the list read before the registry
    // says so: that read has the failure.
    Object.assign(research, { status: "failed", endedAt: 2000 });
    expect(failed.list()).toHaveLength(1);
    // It is dismissed by then: the registry tells of both at once.
    research.acknowledged = true;
    source.emit();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(failed.list()).toEqual([]);
  });
});

function told(...seed: ReturnType<typeof liveAgent>[]) {
  const source = new FakeSource();
  source.agents.push(...seed);
  const appendEntry = vi.fn();
  const pi = { appendEntry } as unknown as ExtensionAPI;
  const unwatch = watchFailures(pi, "s1", source);
  return { source, appendEntry, unwatch };
}

describe("watchFailures", () => {
  it("says once when an agent of the session fails, pointing at the mode", () => {
    const { source, appendEntry } = told();
    const drafter = liveAgent("commit-drafter", { startedAt: 0 });
    source.agents.push(drafter);
    source.emit();
    expect(appendEntry).not.toHaveBeenCalled();
    Object.assign(drafter, { status: "failed", endedAt: 14_000 });
    source.emit();
    source.emit();
    expect(appendEntry).toHaveBeenCalledExactlyOnceWith("agents:notice", {
      level: "error",
      text: "commit-drafter failed after 14s\nIts transcript is in the agents mode: press a in normal mode",
    });
  });

  it("leaves a workflow's agents, self-reporting spawns, other outcomes, and other sessions alone", () => {
    const { source, appendEntry } = told();
    source.agents.push(
      liveAgent("stage", {
        status: "failed",
        workflow: { runId: "r1", phase: "implement" },
      }),
      liveAgent("drafter", { status: "failed", reportsFailure: true }),
      liveAgent("done", { status: "completed" }),
      liveAgent("stopped", { status: "aborted" }),
      liveAgent("elsewhere", { status: "failed", sessionId: "s2" }),
    );
    source.emit();
    expect(appendEntry).not.toHaveBeenCalled();
  });

  it("does not repeat a failure that settled before the watch began", () => {
    const { source, appendEntry } = told(
      liveAgent("earlier", { status: "failed" }),
    );
    source.emit();
    expect(appendEntry).not.toHaveBeenCalled();
  });

  it("stops saying anything once unsubscribed", () => {
    const { source, appendEntry, unwatch } = told();
    unwatch();
    source.agents.push(liveAgent("late", { status: "failed" }));
    source.emit();
    expect(appendEntry).not.toHaveBeenCalled();
    expect(source.listeners.size).toBe(0);
  });
});

describe("elapsed", () => {
  it("formats seconds, minutes, and hours", () => {
    expect(elapsed(42_000)).toBe("42s");
    expect(elapsed(192_000)).toBe("3m12s");
    expect(elapsed(3_900_000)).toBe("1h05m");
    expect(elapsed(-5)).toBe("0s");
  });
});
