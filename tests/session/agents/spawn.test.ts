import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  sessionIdOf,
  spawnOptions,
} from "../../../src/session/agents/spawn.ts";

describe("spawnOptions", () => {
  it("reads the parent's cwd, model, thinking level, and session id off the context", () => {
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
    });
  });

  it("leaves out what the context does not have", () => {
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
    });
    expect(sessionIdOf({ cwd: "/" } as ExtensionContext)).toBeUndefined();
  });
});
