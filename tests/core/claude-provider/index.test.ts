import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import wireClaudeProvider from "../../../src/core/claude-provider/index.ts";

function wire() {
  const providers: Array<[string, ProviderConfig]> = [];
  const events: string[] = [];
  wireClaudeProvider({
    registerProvider: (name: string, config: ProviderConfig) =>
      providers.push([name, config]),
    on: (event: string) => events.push(event),
  } as unknown as ExtensionAPI);
  return { providers, events };
}

describe("the Claude Code provider's wiring", () => {
  it("offers the harness's models", () => {
    const { providers, events } = wire();
    expect(providers).toHaveLength(1);
    const [name, config] = providers[0] ?? [];
    expect(name).toBe("claude-code");
    expect(config?.models).toContainEqual(
      expect.objectContaining({ id: "claude-opus-5-6", name: "Opus 5.6" }),
    );
    expect(events).toEqual(["session_start", "session_shutdown"]);
  });
});
