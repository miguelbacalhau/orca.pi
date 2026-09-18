import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import githubExtension from "../../../src/core/github/index.ts";
import { registerCommand } from "../../../src/core/modal/api.ts";
import type { CommandDefinition } from "../../../src/core/modal/types.ts";

const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");
const DISPATCH_KEY = Symbol.for("orca.pi/alias/pr");

/** A recording `pi`, so the wiring's registrations can be read back. */
function fakePi() {
  const calls: Array<[string, string]> = [];
  const sendUserMessage = vi.fn();
  const pi = {
    registerCommand: (name: string) => {
      calls.push(["registerCommand", name]);
    },
    registerFlag: (name: string) => {
      calls.push(["registerFlag", name]);
    },
    on: (event: string) => {
      calls.push(["on", event]);
    },
    sendUserMessage,
  } as unknown as ExtensionAPI;
  githubExtension(pi);
  return { pi, calls, sendUserMessage };
}

/** The `:pr` command as the modal registry holds it. */
function prCommand(): CommandDefinition {
  const registry = (
    globalThis as Record<
      symbol,
      { commands: Map<string, CommandDefinition> } | undefined
    >
  )[REGISTRY_KEY];
  const command = registry?.commands.get("pr");
  if (command === undefined) throw new Error(":pr is not registered");
  return command;
}

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[REGISTRY_KEY];
  delete holder[DISPATCH_KEY];
});

describe("github wiring", () => {
  it("registers /pr and :pr, and no session_start handler at all", () => {
    const { calls } = fakePi();
    expect(calls).toEqual([["registerCommand", "pr"]]);
    expect(() => registerCommand({ name: "pr", execute: () => {} })).toThrow(
      /already registered/,
    );
  });

  it("survives a second wiring and dispatches through the live pi", () => {
    const first = fakePi();
    expect(() => fakePi()).not.toThrow();
    const last = fakePi();
    prCommand().execute("", {} as never);
    prCommand().execute("  comments --all ", {} as never);
    expect(last.sendUserMessage.mock.calls).toEqual([
      ["/pr", { expandPromptTemplates: true }],
      ["/pr comments --all", { expandPromptTemplates: true }],
    ]);
    expect(first.sendUserMessage).not.toHaveBeenCalled();
  });

  it("fails loudly when :pr runs with no dispatcher installed", () => {
    fakePi();
    delete (globalThis as Record<symbol, unknown>)[DISPATCH_KEY];
    expect(() => prCommand().execute("", {} as never)).toThrow(/no dispatcher/);
  });
});
