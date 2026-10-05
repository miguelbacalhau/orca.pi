import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import agentsExtension from "../../../src/session/agents/index.ts";

vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pruneLiveAgents: vi.fn(),
}));

const { pruneLiveAgents } = await import("../../../src/core/subagents/api.ts");

/** A recording `pi` whose handlers can be fired by event name. */
function fakePi() {
  const calls: Array<[string, string]> = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const pi = {
    registerEntryRenderer: (type: string) => {
      calls.push(["registerEntryRenderer", type]);
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
      calls.push(["on", event]);
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  agentsExtension(pi);
  return { calls, handlers };
}

const ctx = (mode: string, id: string) =>
  ({
    mode,
    sessionManager: { getSessionId: () => id },
  }) as unknown as ExtensionContext;

describe("agents session wiring", () => {
  it("registers the agents notices and its session hooks", () => {
    expect(fakePi().calls).toEqual([
      ["registerEntryRenderer", "agents:notice"],
      ["on", "session_start"],
      ["on", "session_shutdown"],
    ]);
  });

  it("makes every new session the live registry's current one, TUI or not", () => {
    const { handlers } = fakePi();
    const start = handlers.get("session_start");
    start?.({ type: "session_start", reason: "startup" }, ctx("print", "s1"));
    start?.({ type: "session_start", reason: "new" }, ctx("tui", "s2"));
    handlers.get("session_shutdown")?.({}, ctx("tui", "s2"));
    expect(vi.mocked(pruneLiveAgents).mock.calls).toEqual([["s1"], ["s2"]]);
  });
});
