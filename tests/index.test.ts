import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { modeByName } from "../src/core/modal/api.ts";
import orcaExtension from "../src/index.ts";

describe("orca.pi extension root entry", () => {
  it("wires footer, header, mentions, rules, then worktrees, github, agents, orca, git, orca mode, agents mode, and modal last", () => {
    const calls: Array<[string, string]> = [];
    const starts: Array<
      (event: SessionStartEvent, ctx: ExtensionContext) => void
    > = [];
    const pi = {
      registerCommand: (name: string) => {
        calls.push(["registerCommand", name]);
      },
      registerMessageRenderer: (name: string) => {
        calls.push(["registerMessageRenderer", name]);
      },
      registerEntryRenderer: (name: string) => {
        calls.push(["registerEntryRenderer", name]);
      },
      registerTool: (tool: { name: string }) => {
        calls.push(["registerTool", tool.name]);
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
      ["on", "session_start"],
      ["on", "session_start"],
      ["on", "input"],
      ["on", "before_agent_start"],
      ["registerMessageRenderer", "mentions"],
      ["on", "session_start"],
      ["on", "before_agent_start"],
      ["on", "tool_result"],
      ["on", "session_compact"],
      ["on", "session_tree"],
      ["registerCommand", "worktree"],
      ["registerCommand", "commit"],
      ["registerFlag", "worktree"],
      ["registerEntryRenderer", "worktree:notice"],
      ["on", "session_start"],
      ["registerCommand", "pr"],
      ["registerEntryRenderer", "github:notice"],
      ["registerEntryRenderer", "agents:notice"],
      ["on", "session_start"],
      ["on", "session_shutdown"],
      ["registerMessageRenderer", "orca:context"],
      ["registerEntryRenderer", "orca:notice"],
      ["registerEntryRenderer", "orca:document"],
      ["registerCommand", "orca"],
      ["registerTool", "orca_run"],
      ["registerTool", "orca_investigate"],
      ["registerTool", "orca_resolve"],
      ["registerTool", "orca_context"],
      ["registerTool", "orca_research"],
      ["registerTool", "orca_save_preparation"],
      ["registerTool", "orca_launch"],
      ["registerTool", "orca_objective"],
      ["registerTool", "orca_decide"],
      ["registerTool", "orca_plan"],
      ["registerTool", "orca_loop"],
      ["registerTool", "orca_stop"],
      ["on", "session_start"],
      ["on", "session_before_switch"],
      ["on", "session_before_fork"],
      ["on", "session_shutdown"],
      ["on", "session_start"],
      ["on", "session_start"],
      ["on", "session_start"],
      ["on", "session_start"],
      ["on", "session_shutdown"],
    ]);
    // The mode hooks run after the Orca workflow and before editor installation.
    starts[6]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("git")?.entryKey).toBe("g");
    starts[7]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("orca")?.entryKey).toBe("o");
    starts[8]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("agents")?.entryKey).toBe("a");
  });
});
