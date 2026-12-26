import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  commandByName,
  findMode,
  modalRegistry,
  modeByEntryKey,
  modeByName,
  registerCommand,
  registerMode,
  unregisterMode,
} from "../../../src/core/modal/registry.ts";
import { openMode } from "../../../src/core/modal/room.ts";
import type {
  CommandDefinition,
  ModeDefinition,
} from "../../../src/core/modal/types.ts";

function mode(name: string, entryKey?: string): ModeDefinition {
  return { name, entryKey, handleInput: () => {} };
}

function command(name: string): CommandDefinition {
  return { name, execute: () => {} };
}

// The registry deliberately outlives module reloads, so it also leaks between
// tests in this file unless the anchor itself is cleared.
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/modal-registry")
  ];
});

describe("modalRegistry", () => {
  it("shares one store across two independent module evaluations", async () => {
    const first = await import("../../../src/core/modal/registry.ts");
    vi.resetModules();
    const second = await import("../../../src/core/modal/registry.ts");

    expect(second.modalRegistry).not.toBe(first.modalRegistry);
    expect(second.modalRegistry()).toBe(first.modalRegistry());

    const insert = mode("insert", "i");
    first.registerMode(insert);
    expect(second.modeByName("insert")).toBe(insert);
    expect(second.modeByEntryKey("i")).toBe(insert);
  });
});

describe("registerMode", () => {
  it("rejects a duplicate name and keeps the first definition", () => {
    const first = mode("cmd");
    registerMode(first);

    expect(() => registerMode(mode("cmd"))).toThrow(/already registered/);
    expect(modeByName("cmd")).toBe(first);
    expect(modalRegistry().modes.size).toBe(1);
  });

  it("rejects a duplicate entry key under a different name", () => {
    const first = mode("first", "x");
    registerMode(first);

    expect(() => registerMode(mode("second", "x"))).toThrow(
      /entry key "x" is already taken by mode "first"/,
    );
    expect(modeByName("second")).toBeUndefined();
    expect(modeByEntryKey("x")).toBe(first);

    // Modes without an entry key never collide on it.
    registerMode(mode("one"));
    expect(() => registerMode(mode("two"))).not.toThrow();
    expect(modalRegistry().modes.size).toBe(3);
  });

  it.each([
    ["an empty name", ""],
    ["an uppercase name", "Insert"],
    ["a name with a space", "sub agent"],
    ["a name with a control character", "sub\x1bagent"],
  ])("rejects %s without registering it", (_label, name) => {
    expect(() => registerMode(mode(name, "z"))).toThrow(/lowercase id/);
    expect(modeByName(name)).toBeUndefined();
    expect(modeByEntryKey("z")).toBeUndefined();
    expect(modalRegistry().modes.size).toBe(0);
  });

  it.each([
    ["a multi-character entry key", "gg"],
    ["an empty entry key", ""],
    ["a control-character entry key", "\x1b"],
    ["a DEL entry key", "\x7f"],
  ])("rejects %s without registering the mode", (_label, entryKey) => {
    expect(() => registerMode(mode("sub", entryKey))).toThrow(
      /single printable character/,
    );
    expect(modeByName("sub")).toBeUndefined();
    expect(modalRegistry().modes.size).toBe(0);
  });

  it('rejects the reserved name "normal" without registering it', () => {
    expect(() => registerMode(mode("normal", "n"))).toThrow(/reserved/);
    expect(modeByName("normal")).toBeUndefined();
    expect(modeByEntryKey("n")).toBeUndefined();
    expect(modalRegistry().modes.size).toBe(0);
  });
});

describe("unregisterMode", () => {
  it("removes a mode and frees its name and entry key", () => {
    registerMode(mode("old", "o"));

    expect(unregisterMode("old")).toBe(true);
    expect(modeByName("old")).toBeUndefined();
    expect(modeByEntryKey("o")).toBeUndefined();
    const next = mode("new", "o");
    expect(() => registerMode(next)).not.toThrow();
    expect(modeByEntryKey("o")).toBe(next);
  });

  it("reports an unknown name and leaves the registry untouched", () => {
    registerMode(mode("kept", "k"));

    expect(unregisterMode("missing")).toBe(false);
    expect(modalRegistry().modes.size).toBe(1);
  });
});

describe("findMode", () => {
  it("returns the first mode the predicate accepts, in registration order", () => {
    const marked = Symbol("marked");
    const first = { ...mode("first", "f"), [marked]: true };
    const second = { ...mode("second", "s"), [marked]: true };
    registerMode(mode("plain", "p"));
    registerMode(first);
    registerMode(second);

    expect(findMode((def) => marked in def)).toBe(first);
    expect(findMode((def) => def.name === "nope")).toBeUndefined();
  });
});

describe("registerCommand", () => {
  it("registers a command and rejects a duplicate name", () => {
    const first = command("quit");
    registerCommand(first);

    expect(() => registerCommand(command("quit"))).toThrow(
      /already registered/,
    );
    expect(commandByName("quit")).toBe(first);
    expect(commandByName("nope")).toBeUndefined();
    expect(modalRegistry().commands.size).toBe(1);
  });
});

describe("openMode", () => {
  it("opens nothing where no editor of ours is: there is no terminal to show a view", () => {
    registerMode({ name: "list", entryKey: "o", handleInput() {} });
    expect(openMode("list")).toBe(false);
  });
});
