import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import subagentsDemoExtension from "./index.ts";

// Registration only: the handler is never invoked here, because calling it
// would spawn a real `pi` child process during the test run.
describe("subagents-demo extension entry", () => {
  it("registers exactly the subagents-demo command with a handler", () => {
    const registered: Array<{ name: string; handler: unknown }> = [];
    const pi = {
      registerCommand: (name: string, options: { handler: unknown }) => {
        registered.push({ name, handler: options.handler });
      },
    } as unknown as ExtensionAPI;

    subagentsDemoExtension(pi);

    expect(registered).toHaveLength(1);
    expect(registered[0].name).toBe("subagents-demo");
    expect(typeof registered[0].handler).toBe("function");
  });
});
