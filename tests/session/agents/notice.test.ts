import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { elapsed, watchFailures } from "../../../src/session/agents/notice.ts";
import { FakeSource, liveAgent } from "../../modes/agents/fixture.ts";

function watched(...seed: ReturnType<typeof liveAgent>[]) {
  const source = new FakeSource();
  source.agents.push(...seed);
  const appendEntry = vi.fn();
  const pi = { appendEntry } as unknown as ExtensionAPI;
  const unwatch = watchFailures(pi, "s1", source);
  return { source, appendEntry, unwatch };
}

describe("watchFailures", () => {
  it("says once when an agent of the session fails, pointing at the mode", () => {
    const { source, appendEntry } = watched();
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
    const { source, appendEntry } = watched();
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
    const { source, appendEntry } = watched(
      liveAgent("earlier", { status: "failed" }),
    );
    source.emit();
    expect(appendEntry).not.toHaveBeenCalled();
  });

  it("stops saying anything once unsubscribed", () => {
    const { source, appendEntry, unwatch } = watched();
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
