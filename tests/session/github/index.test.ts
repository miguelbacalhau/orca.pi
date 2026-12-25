import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandDefinition } from "../../../src/core/modal/api.ts";
import { registerCommand } from "../../../src/core/modal/api.ts";
import { targetOf } from "../../../src/core/modal/room.ts";
import githubExtension from "../../../src/session/github/index.ts";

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
    registerEntryRenderer: (type: string) => {
      calls.push(["registerEntryRenderer", type]);
    },
    registerTool: ({ name }: { name: string }) => {
      calls.push(["registerTool", name]);
    },
    sendUserMessage,
  } as unknown as ExtensionAPI;
  githubExtension(pi);
  return { pi, calls, sendUserMessage };
}

/** The `:name` command as the modal registry holds it. */
function modalCommand(name: string): CommandDefinition {
  const registry = (
    globalThis as Record<
      symbol,
      { commands: Map<string, CommandDefinition> } | undefined
    >
  )[REGISTRY_KEY];
  const command = registry?.commands.get(name);
  if (command === undefined) throw new Error(`:${name} is not registered`);
  return command;
}

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[REGISTRY_KEY];
  delete holder[DISPATCH_KEY];
});

describe("github wiring", () => {
  it("registers /pr, :pr, the notices and the tool for a reply to a draft, and no session_start handler at all", () => {
    const { calls } = fakePi();
    expect(calls).toEqual([
      ["registerCommand", "pr"],
      ["registerEntryRenderer", "github:notice"],
      ["registerTool", "pr_open"],
    ]);
    expect(() => registerCommand({ name: "pr", execute: () => {} })).toThrow(
      /already registered/,
    );
  });
  it("hands :pr the /pr verb table, help included, and treats a leading number as an argument", () => {
    const { sendUserMessage } = fakePi();
    const table = modalCommand("pr").verbs?.();
    expect(table?.names).toEqual([
      "show",
      "comments",
      "checks",
      "web",
      "refresh",
      "create",
      "ready",
      "help",
    ]);
    expect(table?.leadingArgument?.("#123")).toBe(true);
    expect(table?.leadingArgument?.("123")).toBe(true);
    expect(table?.leadingArgument?.("show")).toBe(false);
    modalCommand("pr").execute(
      "#123 show",
      {} as ExtensionContext,
      targetOf(undefined, () => {}),
    );
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("/pr #123 show", {
      expandPromptTemplates: true,
    });
  });
});
