import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  commandByName,
  modalRegistry,
  modeByEntryKey,
  modeByName,
  registerCommand,
  registerMode,
} from "../../../src/core/modal/registry.ts";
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
  it("creates one empty registry lazily and returns it thereafter", () => {
    const first = modalRegistry();

    expect(first.modes.size).toBe(0);
    expect(first.commands.size).toBe(0);
    expect(modalRegistry()).toBe(first);
  });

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
  });

  it("lets modes without an entry key coexist", () => {
    registerMode(mode("one"));

    expect(() => registerMode(mode("two"))).not.toThrow();
    expect(modalRegistry().modes.size).toBe(2);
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

  it("rejects a name differing from a registered one only by case", () => {
    registerMode(mode("insert", "i"));

    expect(() => registerMode(mode("INSERT", "j"))).toThrow(/lowercase id/);
    expect(modalRegistry().modes.size).toBe(1);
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

describe("registerCommand", () => {
  it("registers a command and rejects a duplicate name", () => {
    const first = command("quit");
    registerCommand(first);

    expect(() => registerCommand(command("quit"))).toThrow(
      /already registered/,
    );
    expect(commandByName("quit")).toBe(first);
    expect(modalRegistry().commands.size).toBe(1);
  });
});

describe("lookups", () => {
  it("find registered entries and return undefined for misses", () => {
    const insert = mode("insert", "i");
    const abort = command("abort");
    registerMode(insert);
    registerCommand(abort);

    expect(modeByName("insert")).toBe(insert);
    expect(modeByEntryKey("i")).toBe(insert);
    expect(commandByName("abort")).toBe(abort);

    expect(modeByName("nope")).toBeUndefined();
    expect(modeByEntryKey("z")).toBeUndefined();
    expect(commandByName("nope")).toBeUndefined();
  });
});
