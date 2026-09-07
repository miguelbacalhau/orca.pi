import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import orcaExtension from "../index.ts";

describe("orca.pi extension root entry", () => {
  it("wires subagents, then worktree, then the modal substrate last, and nothing else", () => {
    const calls: Array<[string, string]> = [];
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
    } as unknown as ExtensionAPI;

    orcaExtension(pi);

    expect(calls).toEqual([
      ["registerCommand", "agents"],
      ["registerCommand", "worktree"],
      ["registerCommand", "commit"],
      ["registerFlag", "worktree"],
      ["on", "session_start"],
      ["on", "session_start"],
    ]);
  });
});
