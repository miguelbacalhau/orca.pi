import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import subagentsDemoExtension from "../../../demo/subagents-demo/index.ts";

// Registration only: the handler is never invoked here, because calling it
// would spawn a real `pi` child process during the test run.
describe("subagents-demo extension entry", () => {
  it("registers exactly the two demo commands, each with a handler", () => {
    const registered: Array<{ name: string; handler: unknown }> = [];
    const pi = {
      registerCommand: (name: string, options: { handler: unknown }) => {
        registered.push({ name, handler: options.handler });
      },
    } as unknown as ExtensionAPI;

    subagentsDemoExtension(pi);

    expect(registered.map((command) => command.name)).toEqual([
      "subagents-demo",
      "subagents-demo-structured",
    ]);
    for (const command of registered) {
      expect(typeof command.handler).toBe("function");
    }
  });
});
