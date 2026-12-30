import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionStartEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { MODE_LABEL_WIDTH, modeByName } from "../src/core/modal/api.ts";
import { readRecordings } from "../src/core/subagents/api.ts";
import orcaExtension from "../src/index.ts";
import { spawnOptions } from "../src/session/agents/api.ts";
import { objectiveRenderers } from "../src/workflows/orca/api.ts";
import { spawnScripted } from "./core/subagents/fixtures/children.ts";
import { createConventionalRepo, exec, git } from "./core/worktree/fixture.ts";
import { logRootOf } from "./log-root.ts";

describe("orca.pi extension root entry", () => {
  it("draws nothing in Pi's chat that a view of an objective's session cannot", () => {
    const messages: string[] = [];
    const entries: string[] = [];
    const tools: string[] = [];
    const known: Record<string, unknown> = {
      registerMessageRenderer: (type: string) => messages.push(type),
      registerEntryRenderer: (type: string) => entries.push(type),
      registerTool: (tool: ToolDefinition) => {
        if (tool.renderCall || tool.renderResult) tools.push(tool.name);
      },
    };
    orcaExtension(
      new Proxy(known, {
        get: (target, name) => target[name as string] ?? (() => {}),
      }) as unknown as ExtensionAPI,
    );
    const renderers = objectiveRenderers();
    expect([...renderers.messages.keys()].sort()).toEqual(messages.sort());
    expect([...renderers.entries.keys()].sort()).toEqual(entries.sort());
    // And the old names of tools that were renamed, whose rows a chat from then has.
    expect(Object.keys(renderers.tools).sort()).toEqual(
      [...tools, "orca_doctor", "pr_open"].sort(),
    );
  });

  it("wires footer, header, answers, mentions, rules, skills, shell, files, thinking, claude provider, notifications, then worktrees, github, the git command, agents, origin, version, web, spawn, orca, discuss, git, obj mode, agents mode, health mode, notifications mode, and modal last", () => {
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
      registerMarkdownTransformer: (
        _transformer: unknown,
        { messageTypes }: { messageTypes: string[] },
      ) => {
        calls.push(["registerMarkdownTransformer", messageTypes.join()]);
      },
      registerTool: (tool: { name: string }) => {
        calls.push(["registerTool", tool.name]);
      },
      registerProvider: (name: string) => {
        calls.push(["registerProvider", name]);
      },
      registerToolRenderer: () => {
        calls.push(["registerToolRenderer", ""]);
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
      // The answers' first: mentions rewrites what is sent.
      ["on", "input"],
      ["on", "message_start"],
      ["on", "agent_settled"],
      ["on", "before_agent_start"],
      ["on", "input"],
      ["on", "before_agent_start"],
      ["registerMessageRenderer", "mentions"],
      ["registerEntryRenderer", "rules:notice"],
      ["on", "session_start"],
      ["on", "before_agent_start"],
      ["on", "tool_result"],
      ["on", "session_compact"],
      ["on", "session_tree"],
      ["on", "session_start"],
      ["on", "session_tree"],
      ["on", "tool_execution_start"],
      ["on", "agent_start"],
      ["on", "agent_end"],
      ["registerToolRenderer", ""],
      ["on", "resources_discover"],
      ["on", "session_start"],
      ["on", "session_tree"],
      ["on", "tool_execution_start"],
      ["on", "agent_start"],
      ["on", "agent_end"],
      ["on", "session_start"],
      ["on", "session_tree"],
      ["on", "tool_execution_start"],
      ["on", "agent_start"],
      ["on", "agent_end"],
      ["registerToolRenderer", ""],
      ["on", "user_bash"],
      ["on", "session_start"],
      ["on", "session_tree"],
      ["on", "tool_execution_start"],
      ["on", "agent_start"],
      ["on", "agent_end"],
      ["registerToolRenderer", ""],
      ["on", "session_start"],
      ["on", "agent_start"],
      ["on", "message_start"],
      ["on", "message_update"],
      ["on", "session_compact"],
      ["on", "agent_end"],
      ["on", "session_shutdown"],
      ["registerProvider", "claude-code"],
      ["on", "session_start"],
      ["on", "session_shutdown"],
      // The one status of what waits: its sources come with the session.
      ["on", "session_start"],
      ["on", "session_shutdown"],
      ["registerFlag", "worktree"],
      ["registerEntryRenderer", "worktree:notice"],
      ["on", "session_start"],
      ["registerEntryRenderer", "github:notice"],
      ["registerToolRenderer", ""],
      ["registerTool", "git_pr"],
      ["registerTool", "git_pr_answer"],
      // The one command over both, after them.
      ["registerCommand", "git"],
      ["registerEntryRenderer", "agents:notice"],
      ["on", "session_start"],
      ["on", "message_end"],
      ["on", "tool_execution_end"],
      ["on", "session_compact"],
      ["on", "session_compact_failed"],
      ["on", "session_shutdown"],
      ["on", "session_start"],
      ["on", "message_start"],
      ["on", "message_end"],
      ["on", "tool_execution_end"],
      ["on", "agent_settled"],
      ["on", "session_start"],
      ["registerTool", "web_research"],
      ["on", "session_start"],
      ["on", "session_shutdown"],
      // Its answers', and what the session's end would stop.
      ["on", "message_start"],
      ["on", "agent_settled"],
      ["on", "session_before_switch"],
      ["on", "session_before_fork"],
      ["on", "session_start"],
      ["on", "resources_discover"],
      ["registerTool", "spawn_agent"],
      ["registerTool", "spawned_agents"],
      ["registerMessageRenderer", "spawn_agent:answer"],
      ["on", "session_start"],
      ["on", "session_shutdown"],
      ["on", "message_start"],
      ["on", "session_start"],
      ["on", "session_tree"],
      ["on", "tool_execution_start"],
      ["on", "agent_start"],
      ["on", "agent_end"],
      ["on", "message_start"],
      ["on", "agent_settled"],
      ["on", "session_start"],
      ["on", "session_tree"],
      ["registerMessageRenderer", "orca:context"],
      ["registerMessageRenderer", "orca:hub"],
      ["registerEntryRenderer", "orca:notice"],
      ["registerEntryRenderer", "obj:notice"],
      ["registerEntryRenderer", "health:notice"],
      ["registerEntryRenderer", "orca:document"],
      ["registerToolRenderer", ""],
      ["registerTool", "health_signal"],
      ["on", "session_start"],
      ["on", "session_shutdown"],
      ["registerFlag", "orca-objective"],
      ["registerFlag", "orca-objective-begin"],
      ["on", "resources_discover"],
      ["on", "input"],
      ["on", "session_shutdown"],
      ["registerTool", "health_answer"],
      ["registerTool", "health_look"],
      ["registerTool", "health_fix"],
      ["registerTool", "health_mark"],
      ["registerTool", "orca_config"],
      ["registerCommand", "orca"],
      ["registerCommand", "obj"],
      ["registerCommand", "health"],
      ["registerTool", "obj_investigate"],
      ["registerTool", "obj_spike"],
      ["registerTool", "obj_interview"],
      ["registerTool", "obj_context"],
      ["registerTool", "obj_research"],
      ["registerTool", "obj_update"],
      ["registerTool", "obj_decide"],
      ["registerTool", "obj_plan"],
      ["registerTool", "obj_start"],
      ["registerTool", "obj_settle"],
      ["on", "turn_start"],
      ["registerTool", "obj_stop"],
      ["registerTool", "obj_archive"],
      ["on", "message_start"],
      ["on", "before_agent_start"],
      ["on", "session_start"],
      ["on", "session_before_switch"],
      ["on", "session_before_fork"],
      ["on", "session_tree"],
      ["on", "session_compact"],
      ["on", "session_shutdown"],
      ["on", "session_start"],
      ["on", "session_start"],
      ["on", "session_start"],
      ["registerCommand", "agents"],
      ["on", "session_start"],
      ["on", "session_start"],
      ["registerCommand", "notifications"],
      ["on", "session_start"],
      ["registerMarkdownTransformer", "user"],
      ["on", "session_start"],
      ["on", "session_before_switch"],
      ["on", "session_before_fork"],
      ["on", "session_shutdown"],
    ]);
    // The mode hooks run after the Orca workflow and before editor installation.
    starts[21]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("discuss")?.entryKey).toBe("d");
    starts[22]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("git")?.entryKey).toBe("g");
    starts[23]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("obj")?.entryKey).toBe("o");
    starts[24]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("agents")?.entryKey).toBe("a");
    starts[25]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("health")?.entryKey).toBe("h");
    starts[26]?.({ type: "session_start", reason: "startup" }, {
      mode: "tui",
    } as ExtensionContext);
    expect(modeByName("notifications")?.entryKey).toBe("n");
    // The box of the mode cuts a longer name: such a mode has a `label`.
    for (const name of [
      "discuss",
      "git",
      "obj",
      "agents",
      "health",
      "notifications",
    ]) {
      const mode = modeByName(name);
      expect(
        (mode?.label ?? mode?.name ?? "").length,
        name,
      ).toBeLessThanOrEqual(MODE_LABEL_WIDTH);
    }
  });

  it("keeps the session's children recording when /git worktree init --convert moves the log root", async () => {
    type Handler = (event: object, ctx: ExtensionContext) => unknown;
    const handlers: Array<[string, Handler]> = [];
    const commands = new Map<
      string,
      (args: string, ctx: ExtensionCommandContext) => Promise<void>
    >();
    const pi = {
      exec: exec.exec,
      appendEntry: () => {},
      sendUserMessage: () => {},
      getFlag: () => undefined,
      registerCommand: (
        name: string,
        command: {
          handler: (
            args: string,
            ctx: ExtensionCommandContext,
          ) => Promise<void>;
        },
      ) => {
        commands.set(name, command.handler);
      },
      registerMessageRenderer: () => {},
      registerEntryRenderer: () => {},
      registerMarkdownTransformer: () => {},
      registerTool: () => {},
      registerFlag: () => {},
      registerToolRenderer: () => {},
      registerProvider: () => {},
      on: (event: string, handler: Handler) => {
        handlers.push([event, handler]);
      },
    } as unknown as ExtensionAPI;
    orcaExtension(pi);
    // The two session modules this is about, in the entry's wiring order:
    // worktrees fills its read model, then agents resolves the log root and
    // opens the session's own recording.
    const starts = handlers.filter(([event]) => event === "session_start");
    const shutdowns = handlers.filter(
      ([event]) => event === "session_shutdown",
    );

    const repo = createConventionalRepo();
    try {
      // Convert: the old files are kept, and the session stays where it is.
      const confirm = vi.fn(async () => false);
      const switchSession = vi.fn();
      const ctx = {
        cwd: repo.root,
        mode: "tui",
        hasUI: true,
        ui: {
          notify: () => {},
          confirm,
          setWidget: () => {},
        },
        sessionManager: {
          getSessionId: () => "pi-1",
          getSessionFile: () => undefined,
        },
        waitForIdle: async () => {},
        switchSession,
      } as unknown as ExtensionCommandContext;
      const start = { type: "session_start", reason: "reload" };
      await starts[10]?.[1](start, ctx);
      await starts[11]?.[1](start, ctx);

      const before = spawnOptions(ctx);
      expect(before.logRoot).toBe(logRootOf(path.join(repo.root, ".git")));
      expect(before.recording).toBeDefined();
      const definition = { name: "worker", description: "", systemPrompt: "" };
      // A child that is still running while the layout is converted.
      let finish: () => void = () => {};
      const running = spawnScripted(
        before,
        definition,
        { prompt: "before the conversion" },
        {
          output: "done",
          until: new Promise<void>((resolve) => {
            finish = resolve;
          }),
        },
      );
      expect(running.sessionFile.startsWith(before.logRoot)).toBe(true);

      await commands.get("git")?.("worktree init --convert", ctx);
      expect(confirm).not.toHaveBeenCalled();
      expect(switchSession).not.toHaveBeenCalled();

      // The session stayed where it was, and so did the log root: the name
      // it has went with the common directory. Its spawns still name the
      // session's recording as their parent.
      const after = before.logRoot;
      expect(logRootOf(path.join(repo.root, ".bare"))).toBe(after);
      expect(spawnOptions(ctx)).toMatchObject({
        cwd: repo.root,
        logRoot: after,
        recording: before.recording,
      });
      const fresh = spawnScripted(
        spawnOptions(ctx),
        definition,
        { prompt: "after the conversion" },
        { output: "done" },
      );
      expect(path.dirname(fresh.sessionFile)).toBe(after);
      expect((await fresh.wait()).status).toBe("completed");
      // The one that was running writes through its open file and settles.
      finish();
      expect((await running.wait()).status).toBe("completed");
      // The agents module's shutdown ends the session's own recording.
      shutdowns[3]?.[1]({ type: "session_shutdown" }, ctx);

      const ids = [running.id, fresh.id, before.recording ?? ""];
      expect(fs.readdirSync(after).sort()).toEqual(
        ids.map((id) => `${id}.jsonl`).sort(),
      );
      const recorded = new Map(
        readRecordings(after, ids).map((summary) => [summary.id, summary]),
      );
      expect(recorded.get(running.id)).toMatchObject({
        status: "completed",
        parent: before.recording,
      });
      expect(recorded.get(fresh.id)).toMatchObject({
        status: "completed",
        parent: before.recording,
      });
      expect(recorded.get(before.recording ?? "")).toMatchObject({
        status: "completed",
        main: true,
      });
      // The pointer file took `.git`'s place: nothing was recreated there,
      // and no checkout holds a log.
      expect(fs.statSync(path.join(repo.root, ".git")).isFile()).toBe(true);
      expect(
        git(path.join(repo.root, "main"), "status", "--porcelain", "--ignored"),
      ).not.toMatch(/orca|jsonl/);
    } finally {
      repo.cleanup();
    }
  });
});
