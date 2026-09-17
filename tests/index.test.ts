import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { modeByName } from "../core/modal/api.ts";
import orcaExtension from "../index.ts";

describe("orca.pi extension root entry", () => {
  it("wires subagents, worktree, git, footer, then the modal substrate last", () => {
    const calls: Array<[string, string]> = [];
    const starts: Array<
      (event: SessionStartEvent, ctx: ExtensionContext) => void
    > = [];
    const pi = {
      registerCommand: (name: string) => {
        calls.push(["registerCommand", name]);
      },
      registerFlag: (name: string) => {
        calls.push(["registerFlag", name]);
      },
      on: (
        event: string,
        handler: (event: SessionStartEvent, ctx: ExtensionContext) => void,
      ) => {
        calls.push(["on", event]);
        if (event === "session_start") starts.push(handler);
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
      ["on", "session_start"],
      ["on", "session_start"],
      ["on", "session_shutdown"],
    ]);
    // The git hook runs after worktree hydration and before editor installation.
    starts[1]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("git")?.entryKey).toBe("g");
  });
});
