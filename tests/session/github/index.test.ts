import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerCommand } from "../../../src/core/modal/api.ts";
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
    sendUserMessage,
  } as unknown as ExtensionAPI;
  githubExtension(pi);
  return { pi, calls, sendUserMessage };
}

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[REGISTRY_KEY];
  delete holder[DISPATCH_KEY];
});

describe("github wiring", () => {
  it("registers /pr, :pr, and the notices, and no session_start handler at all", () => {
    const { calls } = fakePi();
    expect(calls).toEqual([
      ["registerCommand", "pr"],
      ["registerEntryRenderer", "github:notice"],
    ]);
    expect(() => registerCommand({ name: "pr", execute: () => {} })).toThrow(
      /already registered/,
    );
  });
});
