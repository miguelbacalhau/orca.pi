import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { store } from "../../../src/session/agents/logs.ts";
import {
  sessionIdOf,
  spawnOptions,
} from "../../../src/session/agents/spawn.ts";

afterEach(() => {
  store.set(undefined);
});

describe("spawnOptions", () => {
  it("reads the parent's cwd, model, thinking level, and session id off the context, with the session's log root and recording", () => {
    store.set({ root: "/r/.bare/orca/logs", recording: "main-1" });
    const ctx = {
      cwd: "/r/main",
      model: { provider: "anthropic", id: "claude" },
      thinkingLevel: "high",
      sessionManager: { getSessionId: () => "session-1" },
    } as unknown as ExtensionContext;
    expect(spawnOptions(ctx)).toEqual({
      cwd: "/r/main",
      model: "anthropic/claude",
      thinking: "high",
      sessionId: "session-1",
      logRoot: "/r/.bare/orca/logs",
      recording: "main-1",
    });
  });

  it("leaves out what the context does not have", () => {
    store.set({ root: "/r/.bare/orca/logs" });
    const ctx = {
      cwd: "/r/main",
      sessionManager: {
        getSessionId: () => {
          throw new Error("no session");
        },
      },
    } as unknown as ExtensionContext;
    expect(spawnOptions(ctx)).toEqual({
      cwd: "/r/main",
      model: undefined,
      thinking: undefined,
      sessionId: undefined,
      logRoot: "/r/.bare/orca/logs",
    });
    expect(sessionIdOf({ cwd: "/" } as ExtensionContext)).toBeUndefined();
  });

  it("refuses to spawn before the log root is resolved, rather than record somewhere else", () => {
    expect(() => spawnOptions({ cwd: "/r/main" } as ExtensionContext)).toThrow(
      /log root is not resolved yet/,
    );
  });
});
