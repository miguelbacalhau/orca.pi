import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import pickerDemoExtension from "../../../demo/picker-demo/index.ts";

describe("picker-demo extension entry", () => {
  it("registers exactly the picker-demo command with a handler", () => {
    const registered: Array<{ name: string; handler: unknown }> = [];
    const pi = {
      registerCommand: (name: string, options: { handler: unknown }) => {
        registered.push({ name, handler: options.handler });
      },
    } as unknown as ExtensionAPI;

    pickerDemoExtension(pi);

    expect(registered).toHaveLength(1);
    expect(registered[0].name).toBe("picker-demo");
    expect(typeof registered[0].handler).toBe("function");
  });
});
