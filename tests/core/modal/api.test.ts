import { beforeEach, describe, expect, it } from "vitest";
import * as api from "../../../src/core/modal/api.ts";
import * as registry from "../../../src/core/modal/registry.ts";
import * as screen from "../../../src/core/modal/screen.ts";

// The registry is anchored on globalThis, so it outlives module reloads and
// leaks between tests unless the anchor itself is cleared.
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/modal-registry")
  ];
});

describe("the sibling-facing API", () => {
  it("re-exports the registry's own functions, not wrappers", () => {
    expect(api.registerMode).toBe(registry.registerMode);
    expect(api.registerCommand).toBe(registry.registerCommand);
  });

  it("re-exports the screen-mode builder itself", () => {
    expect(api.createScreenMode).toBe(screen.createScreenMode);
  });

  it("registers a mode into the store the editor reads", () => {
    api.registerMode({ name: "sub", entryKey: "s", handleInput: () => {} });

    expect(registry.modeByName("sub")?.entryKey).toBe("s");
    expect(registry.modeByEntryKey("s")?.name).toBe("sub");
  });

  it("registers a command into the store cmd mode dispatches through", () => {
    api.registerCommand({ name: "sub", execute: () => {} });

    expect(registry.commandByName("sub")?.name).toBe("sub");
  });

  it("propagates the registry's duplicate-name rejection", () => {
    api.registerMode({ name: "sub", handleInput: () => {} });

    expect(() =>
      api.registerMode({ name: "sub", handleInput: () => {} }),
    ).toThrow(/already registered/);
    expect(() =>
      api.registerCommand({ name: "twice", execute: () => {} }),
    ).not.toThrow();
    expect(() =>
      api.registerCommand({ name: "twice", execute: () => {} }),
    ).toThrow(/already registered/);
  });

  it("propagates the reserved-name rejection", () => {
    expect(() =>
      api.registerMode({ name: "normal", handleInput: () => {} }),
    ).toThrow(/reserved/);
    expect(registry.modalRegistry().modes.size).toBe(0);
  });
});
