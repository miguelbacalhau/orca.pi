import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { beginQuit, quitOver } from "../../../src/core/execution/api.ts";
import type {
  SubagentHandle,
  SubagentResult,
} from "../../../src/core/subagents/api.ts";
import {
  agentCalls,
  endCallsWithSession,
} from "../../../src/session/agents/call.ts";

/** An agent that runs until it is killed. */
function agent() {
  const settled = Promise.withResolvers<SubagentResult>();
  const kill = vi.fn(() =>
    settled.resolve({ status: "aborted", output: "", exitCode: null }),
  );
  const handle: SubagentHandle = {
    id: "a1",
    sessionFile: "/logs/a1.jsonl",
    wait: () => settled.promise,
    kill,
  };
  return { handle, kill };
}

const hears = { sessionId: "pi-1", follow: () => () => {}, tell: () => {} };
const start = {
  signal: undefined,
  timeLimitMs: 60_000,
  ended: (late: boolean) => (late ? "late" : "cancelled"),
};

/** A `pi` that keeps its handlers, to fire a session's events. */
function wired(calls: ReturnType<typeof agentCalls>) {
  const handlers = new Map<string, (event: { reason: string }) => unknown>();
  endCallsWithSession(
    {
      on: (name: string, handler: never) => handlers.set(name, handler),
    } as unknown as ExtensionAPI,
    calls,
  );
  return (name: string, reason = "reload") => handlers.get(name)?.({ reason });
}

describe("the calls of a tool that waits for an agent", () => {
  it("launch nothing for a call that ended while it was set up", async () => {
    const calls = agentCalls();
    const call = calls.begin(start);
    const lookup = Promise.withResolvers<string>();
    const setup = call.during(() => lookup.promise);
    await calls.stop();
    await expect(setup).rejects.toThrow("cancelled");
    const launch = vi.fn(() => agent().handle);
    await expect(call.run(launch, hears)).rejects.toThrow("cancelled");
    expect(launch).not.toHaveBeenCalled();
    // Nor does setup begin anew.
    const again = vi.fn(async () => "x");
    await expect(call.during(again)).rejects.toThrow("cancelled");
    expect(again).not.toHaveBeenCalled();
    call.close();
  });

  it("end what runs as a quit begins, before the session's end is heard of, and listen no longer once it ended", async () => {
    const calls = agentCalls();
    const fire = wired(calls);
    fire("session_start");
    const one = agent();
    const call = calls.begin(start);
    const result = call.run(() => one.handle, hears);
    beginQuit();
    expect(one.kill).toHaveBeenCalledTimes(1);
    await expect(result).rejects.toThrow("cancelled");
    call.close();
    // The end waits until every agent is gone, and takes the listener away:
    // a quit that begins in a later session of the process stops nothing here.
    await fire("session_shutdown", "quit");
    quitOver();
    const stop = vi.spyOn(calls, "stop");
    beginQuit();
    expect(stop).not.toHaveBeenCalled();
    // While a session that goes on is still heard.
    quitOver();
    fire("session_start");
    beginQuit();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("wait at the session's end until the agents are gone, and begin again with the next session", async () => {
    const calls = agentCalls();
    const fire = wired(calls);
    fire("session_start");
    const settled = Promise.withResolvers<SubagentResult>();
    const kill = vi.fn();
    const call = calls.begin(start);
    const result = call.run(
      () => ({
        id: "a1",
        sessionFile: "/logs/a1.jsonl",
        wait: () => settled.promise,
        kill,
      }),
      hears,
    );
    result.catch(() => {});
    let ended = false;
    const end = Promise.resolve(fire("session_shutdown")).then(() => {
      ended = true;
    });
    // Past every reaction that is due: the end still waits for the agent.
    await new Promise((resolve) => setImmediate(resolve));
    expect(kill).toHaveBeenCalledTimes(1);
    expect(ended).toBe(false);
    settled.resolve({ status: "aborted", output: "", exitCode: null });
    await end;
    expect(ended).toBe(true);
    await expect(result).rejects.toThrow("cancelled");
    call.close();

    const late = calls.begin(start);
    await expect(late.during(async () => "x")).rejects.toThrow("cancelled");
    late.close();
    fire("session_start");
    const next = calls.begin(start);
    await expect(next.during(async () => "x")).resolves.toBe("x");
    next.close();
  });
});
