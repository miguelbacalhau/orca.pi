import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  MessageRenderer,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireOwnership, STALE_MS } from "../../../src/core/execution/api.ts";
import type { CommandDefinition } from "../../../src/core/modal/api.ts";
import { refreshWorktrees } from "../../../src/session/worktrees/api.ts";
import { stages } from "../../../src/workflows/orca/contracts.ts";
import {
  OrcaController,
  progress,
} from "../../../src/workflows/orca/controller.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import { loadPlan } from "../../../src/workflows/orca/objective-store.ts";
import * as runtime from "../../../src/workflows/orca/runtime.ts";
import {
  activeRun,
  clearSelection,
  loadedObjective,
  runChoices,
  selectRun,
} from "../../../src/workflows/orca/selection.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import {
  archived,
  archiveRun,
  event,
} from "../../../src/workflows/orca/store.ts";
import { plantLegacyLock, plantLock } from "../../core/execution/fixture.ts";
import { git } from "../../core/worktree/fixture.ts";
import {
  answer,
  approvalUI,
  content,
  contextOf,
  decline,
  fixture,
  legacyRun,
  options,
} from "./fixture.ts";
import { draft } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  clearSelection();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const research: StageRunner = async () =>
  ({
    currentBehavior: "Current behavior",
    decisions: [],
    tensions: ["Design choice"],
    unknowns: [],
  }) as never;
async function harness(agent: StageRunner = research) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<
    string,
    Parameters<ExtensionAPI["registerCommand"]>[1]
  >();
  const hooks = new Map<
    string,
    (event: never, ctx: ExtensionContext) => Promise<void>
  >();
  f.ctx.sessionManager = {
    getSessionFile: () => undefined,
    getSessionId: () => f.manifest.id,
  } as unknown as ExtensionContext["sessionManager"];
  Object.assign(f.ctx, { waitForIdle: vi.fn(async () => {}) });
  f.ctx.ui.notify = vi.fn();
  f.ctx.ui.setStatus = vi.fn();
  const sendMessage = vi.fn();
  const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
  const appendEntry = vi.fn<ExtensionAPI["appendEntry"]>();
  const exec = vi.fn<ExtensionAPI["exec"]>((command, args, opts) =>
    command === "pi"
      ? Promise.resolve({
          code: 0,
          stdout: "--tools --approve",
          stderr: "",
          killed: false,
          truncated: false,
        })
      : f.pi.exec(command, args, opts),
  );
  const pi = {
    ...f.pi,
    exec,
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerCommand: (
      name: string,
      command: Parameters<ExtensionAPI["registerCommand"]>[1],
    ) => commands.set(name, command),
    on: (
      name: string,
      handler: (event: never, ctx: ExtensionContext) => Promise<void>,
    ) => hooks.set(name, handler),
    sendMessage,
    sendUserMessage,
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    appendEntry,
  } as unknown as ExtensionAPI;
  wireOrca(pi, { agent });
  const call = async (name: string, params: unknown) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Missing tool ${name}`);
    return tool.execute(
      "test",
      params,
      undefined,
      undefined,
      f.ctx as ExtensionToolContext,
    );
  };
  const command = (name: string, args = "") =>
    commands.get(name)?.handler(args, f.ctx as ExtensionCommandContext);
  /** `/orca <verb> <args>` through the registered handler. */
  const orca = (verb: string, args = "") =>
    command("orca", args === "" ? verb : `${verb} ${args}`);
  /** `/obj <verb> <args>` through the registered handler. */
  const obj = (verb: string, args = "") =>
    command("obj", args === "" ? verb : `${verb} ${args}`);
  const start = (reason = "startup") =>
    hooks.get("session_start")?.(
      { type: "session_start", reason } as never,
      f.ctx,
    );
  const stop = () => hooks.get("session_shutdown")?.({} as never, f.ctx);
  return {
    ...f,
    pi,
    tools,
    commands,
    sendMessage,
    sendUserMessage,
    appendEntry,
    hooks,
    exec,
    call,
    command,
    orca,
    obj,
    start,
    stop,
  };
}
const data = (output: Awaited<ReturnType<ToolDefinition["execute"]>>) =>
  JSON.parse((output.content[0] as { text: string }).text);

const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");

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

describe("Orca commands and conversation tools", () => {
  it("gives /orca the repository verbs only, and the moved verbs the standard unknown-verb error", async () => {
    const h = await harness();
    const said = () =>
      String(
        (h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
      );
    try {
      await h.orca("");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining(
          "/orca config [<stage>|all|default <provider/id> [<thinking>]]",
        ),
        "info",
      );
      expect(
        said()
          .split("\n")
          .map((row) => row.match(/^\/orca (\S+)/)?.[1] ?? null),
      ).toEqual(["init", "doctor", "config", null]);
      const usage = said();
      await h.orca("help");
      expect(said()).toBe(usage);
      // No hint where a verb moved: /orca's own verb list, nothing run.
      for (const verb of [
        "new",
        "open",
        "plan",
        "loop",
        "run",
        "stop",
        "status",
        "archive",
        "prepare",
        "list",
        "retry",
        "cancel",
      ]) {
        await h.orca(verb, verb === "new" ? "Add retry backoff" : "");
        expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
          `Unknown verb "${verb}". Verbs: init, doctor, config, help`,
          "error",
        );
      }
      expect(h.exec).not.toHaveBeenCalled();
      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(loadedObjective(h.repo)).toBeUndefined();
    } finally {
      await h.stop();
    }
  });
  it("prints the /obj usage for help, an unknown verb, and stray arguments, and rejects a missing idea", async () => {
    const h = await harness();
    const said = () =>
      String(
        (h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
      );
    try {
      await h.obj("new", "  \n ");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("new: needs an idea"),
        "error",
      );
      await h.obj("new", "--base");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("new: --base needs a ref"),
        "error",
      );
      await h.obj("help");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("/obj new [--base <ref>] <idea>"),
        "info",
      );
      expect(
        said()
          .split("\n")
          .map((row) => row.match(/^\/obj (\S+)/)?.[1] ?? null),
      ).toEqual([
        "new",
        "open",
        "plan",
        "loop",
        "run",
        "stop",
        "status",
        "archive",
        null,
        "help",
      ]);
      for (const verb of ["bogus", "init", "doctor", "config"]) {
        await h.obj(verb);
        expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
          `Unknown verb "${verb}". Verbs: new, open, plan, loop, run, stop, status, archive, help`,
          "error",
        );
      }
      await h.obj("open", "one two");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(
          /^open: takes at most a slug\n\/obj open \[slug\]/,
        ),
        "error",
      );
      // None of these reach the repository or the conversation.
      expect(h.exec).not.toHaveBeenCalled();
      expect(h.sendMessage).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("offers the verbs and nothing after them as argument completions", async () => {
    const h = await harness();
    try {
      const completeObj = h.commands.get("obj")?.getArgumentCompletions;
      const complete = h.commands.get("orca")?.getArgumentCompletions;
      if (!complete || !completeObj)
        throw new Error("No completion registered");
      expect((await completeObj(""))?.map((item) => item.value)).toEqual([
        "new",
        "open",
        "plan",
        "loop",
        "run",
        "stop",
        "status",
        "archive",
        "help",
      ]);
      expect((await completeObj("st"))?.map((item) => item.value)).toEqual([
        "stop",
        "status",
      ]);
      expect((await completeObj("sta"))?.map((item) => item.value)).toEqual([
        "status",
      ]);
      expect(await completeObj("new some idea")).toEqual([]);
      expect((await complete(""))?.map((item) => item.value)).toEqual([
        "init",
        "doctor",
        "config",
        "help",
      ]);
      // config completes stages, then models (once a session has started),
      // then thinking levels; each value is the rebuilt argument string.
      expect((await complete("config re"))?.map((item) => item.value)).toEqual([
        "config research",
        "config reconcile",
        "config review",
        "config repair",
      ]);
      expect(await complete("config research fa")).toEqual([]);
      await h.start();
      expect(
        (await complete("config research fa"))?.map((item) => item.value),
      ).toEqual(["config research fake/model", "config research fake/other"]);
      expect(
        (await complete("config default "))?.map((item) => item.label),
      ).toEqual(["session", "fake/model", "fake/other"]);
      expect(
        (await complete("config all fake/model hi"))?.map((item) => item.value),
      ).toEqual(["config all fake/model high"]);
      expect(await complete("config all fake/model high x")).toEqual([]);
    } finally {
      await h.stop();
    }
  });
  it("registers the obj_* tools, and conversation.md names only those", async () => {
    const h = await harness();
    try {
      const names = [...h.tools.keys()].sort();
      expect(names).toEqual([
        "obj_context",
        "obj_decide",
        "obj_investigate",
        "obj_loop",
        "obj_plan",
        "obj_research",
        "obj_run",
        "obj_stop",
        "obj_update",
      ]);
      const conversation = fs.readFileSync(
        new URL("../../../src/workflows/orca/conversation.md", import.meta.url),
        "utf8",
      );
      const named = new Set(
        [...conversation.matchAll(/\b(?:obj|orca)_[a-z_]+\b/g)].map(
          ([name]) => name,
        ),
      );
      expect(named.size).toBeGreaterThan(0);
      for (const name of named) expect(names).toContain(name);
    } finally {
      await h.stop();
    }
  });
  it("hands :orca and :obj their commands' verb tables, help included, and dispatches through the session", async () => {
    const h = await harness();
    try {
      for (const name of ["orca", "obj"])
        expect(modalCommand(name).verbs?.()?.leadingArgument).toBeUndefined();
      expect(modalCommand("orca").verbs?.()?.names).toEqual([
        "init",
        "doctor",
        "config",
        "help",
      ]);
      expect(modalCommand("obj").verbs?.()?.names).toEqual([
        "new",
        "open",
        "plan",
        "loop",
        "run",
        "stop",
        "status",
        "archive",
        "help",
      ]);
      modalCommand("obj").execute("status", h.ctx);
      modalCommand("orca").execute("doctor", h.ctx);
      expect(h.sendUserMessage.mock.calls).toEqual([
        ["/obj status", { expandPromptTemplates: true }],
        ["/orca doctor", { expandPromptTemplates: true }],
      ]);
    } finally {
      await h.stop();
    }
  });
  it("writes model defaults from /orca config arguments and reports the resolved table", async () => {
    const h = await harness();
    const file = path.join(h.repo.root, ".orca", "configs", "orca.json");
    const stored = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const said = () =>
      String(
        (h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
      );
    try {
      await h.orca("config", "research fake/other high");
      expect(stored()).toEqual({
        "research.model": "fake/other",
        "research.thinking": "high",
      });
      expect(said()).toContain("research   fake/other · high");
      expect(said()).toContain("spec       fake/model · off");
      await h.orca("config", "default fake/other");
      expect(stored()["default.model"]).toBe("fake/other");
      expect(said()).toContain("spec       fake/other · off");
      await h.orca("config", "all inherit inherit");
      const everyStageInherits = {
        "default.model": "fake/other",
        ...Object.fromEntries(
          [...stages, "doctor"].flatMap((stage) => [
            [`${stage}.model`, "inherit"],
            [`${stage}.thinking`, "inherit"],
          ]),
        ),
      };
      expect(stored()).toEqual(everyStageInherits);
      expect(said()).toContain("research   fake/other · off");
      for (const [args, message] of [
        ["bogus fake/model", 'config: unknown stage "bogus"'],
        ["research", "config: needs a provider/id model"],
        ["research nope/model", 'config: unknown model "nope/model"'],
        ["research fake/model deep", 'config: unknown thinking level "deep"'],
        ["research fake/model high extra", "config: takes at most three words"],
      ]) {
        await h.orca("config", args);
        expect(said()).toMatch(
          new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
        );
      }
      expect(stored()).toEqual(everyStageInherits);
      expect(fs.existsSync(path.join(h.bare.main, ".pi"))).toBe(false);
      expect(h.sendMessage).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("carries the configured table in the context snapshot and spawns research on its research entry", async () => {
    const agent = vi.fn<StageRunner>(async (request) => research(request));
    const h = await harness(agent as StageRunner);
    try {
      await h.orca("config", "default fake/other low");
      await h.orca("config", "research fake/model high");
      const context = data(await h.call("obj_context", {}));
      expect(context.defaults.models.research).toEqual({
        model: "fake/model",
        thinking: "high",
      });
      expect(context.defaults.models.implement).toEqual({
        model: "fake/other",
        thinking: "low",
      });
      expect(context.defaults.modelFallbacks).toEqual([]);
      expect(context.model).toBe("fake/model");
      await h.obj("new", "--base main Add retry backoff");
      const key = loadedObjective(h.repo);
      await h.call("obj_research", { objective: key });
      expect(agent).toHaveBeenCalledOnce();
      expect(agent.mock.calls[0][0].options).toMatchObject({
        model: "fake/model",
        thinking: "high",
      });
      // The context message /obj new sends carries the same table.
      expect(h.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        '"modelFallbacks": []',
      );
      // With nothing configured and no session model, investigation
      // inherits: the spawn names no model or thinking at all.
      fs.rmSync(path.join(h.repo.root, ".orca", "configs", "orca.json"));
      Object.assign(h.ctx, { model: undefined, thinkingLevel: undefined });
      await h.call("obj_investigate", {
        objective: key,
        kind: "research",
        question: "Where?",
      });
      expect(agent.mock.calls[1][0].options).not.toHaveProperty("model");
      expect(agent.mock.calls[1][0].options).not.toHaveProperty("thinking");
    } finally {
      await h.stop();
    }
  });
  it("bases context and research on the default worktree's branch", async () => {
    const h = await harness();
    try {
      expect(data(await h.call("obj_context", {})).defaults.baseRef).toBe(null);
      git(h.bare.commonDir, "config", "orca.defaultWorktree", "feature");
      await refreshWorktrees(h.pi, h.bare.main);
      expect(data(await h.call("obj_context", {})).defaults.baseRef).toBe(
        "feature/x",
      );
      await h.obj("new", "A new idea");
      const key = loadedObjective(h.repo);
      const researched = data(await h.call("obj_research", { objective: key }));
      expect(researched.research.commit).toBe(
        git(h.bare.feature, "rev-parse", "HEAD"),
      );
    } finally {
      // Outside any repository: leaves no snapshot behind for later tests.
      await refreshWorktrees(h.pi, os.tmpdir());
      await h.stop();
    }
  });
  it("opens the config menu for a bare /orca config and prints nothing after it", async () => {
    const h = await harness();
    try {
      h.ctx.ui.custom = approvalUI((component) => {
        // Tab to Models; space cycles its first cell, Default model, to the
        // first model.
        component.handleInput?.("\t");
        component.handleInput?.(" ");
        component.handleInput?.("\x1b");
      });
      await h.orca("config");
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(h.repo.root, ".orca", "configs", "orca.json"),
            "utf8",
          ),
        ),
      ).toEqual({ "default.model": "fake/model" });
      // The menu showed the table; nothing reprints it.
      expect(h.ctx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("verify     fake/model · off"),
        "info",
      );
      Object.assign(h.ctx, { mode: "print" });
      await expect(h.orca("config")).rejects.toThrow('"print"');
    } finally {
      await h.stop();
    }
  });
  it("speaks for the objective in the chat: an OBJECTIVE chip on its context lines, tool titles and notices, ORCA on the repository's", async () => {
    const h = await harness();
    // Only the chip is drawn visibly, so the rows read as plain text.
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      inverse: (text: string) => `[${text}]`,
      style: (text: string) => text,
    } as unknown as Theme;
    try {
      await h.obj("new", "--base main Add retry backoff");
      const message = h.sendMessage.mock.calls.at(-1)?.[0];
      const render = vi
        .mocked(h.pi.registerMessageRenderer)
        .mock.calls.find(([type]) => type === "orca:context")?.[1] as
        | MessageRenderer
        | undefined;
      const rows = (expanded: boolean) =>
        render?.(
          message,
          { expanded, outputPad: 1, keyText: () => "", keyHint: () => "" },
          theme,
        )?.render(200);
      expect(rows(false)).toEqual([
        " [ OBJECTIVE ] Objective created · feature/add-retry-backoff",
      ]);
      expect(rows(true)).toEqual([
        " [ OBJECTIVE ] Objective created · feature/add-retry-backoff",
        "               New objective: call obj_research with its key, then discuss it in this conversation.",
      ]);
      for (const [name, title] of [
        ["obj_plan", "Plan"],
        ["obj_update", "Update"],
        ["obj_loop", "Loop"],
        ["obj_run", "Run"],
      ])
        expect(
          h.tools
            .get(name)
            ?.renderCall?.({} as never, theme, {} as never)
            .render(80),
        ).toEqual([`[ OBJECTIVE ] ${title}`]);
      // Notices: the objective's type wears OBJECTIVE, the repository's
      // (and every entry an older session wrote) ORCA.
      const entry = (type: string, data: unknown) => {
        const renderer = vi
          .mocked(h.pi.registerEntryRenderer)
          .mock.calls.find(([registered]) => registered === type)?.[1];
        return renderer?.(
          { type: "custom", customType: type, data } as never,
          {
            expanded: false,
          } as never,
          theme,
        )?.render(200)[0];
      };
      const notice = { level: "info", text: "Plan 1 installed" };
      expect(entry("obj:notice", notice)).toContain("[ OBJECTIVE ]");
      expect(entry("orca:notice", notice)).toContain("[ ORCA ]");
      expect(
        entry("orca:document", {
          title: "Plan",
          summary: "Body",
          source: "objective",
        }),
      ).toContain("[ OBJECTIVE ]");
      expect(
        entry("orca:document", {
          title: "Install worktree provisioning",
          summary: "Body",
        }),
      ).toContain("[ ORCA ]");
    } finally {
      await h.stop();
    }
  });
  it("names the models that did a tool's work on its title row: its agents', else the session's", async () => {
    const h = await harness();
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      inverse: (text: string) => `[${text}]`,
      style: (text: string) => text,
    } as unknown as Theme;
    try {
      await h.orca("config", "research fake/other");
      await h.obj("new", "--base main Add retry backoff");
      const key = loadedObjective(h.repo);
      const update = vi.fn();
      const call = (name: string, params: unknown) =>
        h.tools
          .get(name)
          ?.execute(
            "call",
            params,
            undefined,
            update,
            h.ctx as ExtensionToolContext,
          );
      // Research spawns its agent on the research row's model, and the row
      // hears of it while the agent works.
      const researched = await call("obj_research", { objective: key });
      expect(researched?.details).toMatchObject({ models: ["fake/other"] });
      expect(update).toHaveBeenCalledWith({
        content: [],
        details: { models: ["fake/other"] },
      });
      // Update spawns nothing: the session's model did its work.
      const updated = await call("obj_update", { objective: key });
      expect(updated?.details).toMatchObject({ models: ["fake/model"] });
      // The title row reads the models the result stored in the row's state.
      const tool = h.tools.get("obj_update");
      const context = { state: {} } as never;
      const title = tool?.renderCall?.({} as never, theme, context);
      expect(title?.render(80)).toEqual(["[ OBJECTIVE ] Update"]);
      tool?.renderResult?.(
        updated as never,
        { expanded: false, isPartial: false },
        theme,
        context,
      );
      expect(title?.render(80)).toEqual(["[ OBJECTIVE ] Update · model"]);
    } finally {
      await h.stop();
    }
  });
  it.each(["startup", "reload", "new", "resume", "fork"])(
    "session_start clears the selection and appends no message, reason=%s",
    async (reason) => {
      const h = await harness();
      try {
        selectRun(h.repo, h.manifest.id);
        await h.obj("new", "--base main An idea");
        expect(loadedObjective(h.repo)).toBeDefined();
        h.sendMessage.mockClear();
        await h.start(reason);
        expect(activeRun(h.repo)).toBeUndefined();
        expect(loadedObjective(h.repo)).toBeUndefined();
        expect(h.sendMessage).not.toHaveBeenCalled();
      } finally {
        await h.stop();
      }
    },
  );
  it("starts silently in an ordinary checkout, and still says when the layout is broken", async () => {
    const h = await harness();
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "orca-plain-"));
    cleanups.push(() => fs.rmSync(checkout, { recursive: true, force: true }));
    git(checkout, "init", "-q");
    const cwd = h.ctx.cwd;
    try {
      h.ctx.cwd = checkout;
      await h.start();
      expect(h.ctx.ui.notify).not.toHaveBeenCalled();

      h.ctx.cwd = cwd;
      git(h.repo.commonDir, "config", "extensions.worktreeConfig", "true");
      await h.start();
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Orca context unavailable: extensions\.worktreeConfig/,
        ),
        "info",
      );
    } finally {
      h.ctx.cwd = cwd;
      await h.stop();
    }
  });
  it("keeps the footer, /obj open and obj_context working beside a broken legacy run", async () => {
    const h = await harness();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const second = legacyRun(
        h.repo,
        { ...content, title: "Second" },
        { ...options(), slug: "second" },
        h.manifest.baseCommit,
      );
      await h.start();
      fs.writeFileSync(path.join(second.directory, "metadata.json"), "{");
      vi.advanceTimersByTime(3000);
      expect(h.ctx.ui.setStatus).not.toHaveBeenCalledWith(
        "orca",
        "! orca state unavailable",
      );
      expect(data(await h.call("obj_context", {})).objective).toBeNull();
      // Opening the broken run only explains itself.
      await h.obj("open", second.id);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Second cannot be read"),
        "warning",
      );
      expect(activeRun(h.repo)).toBeUndefined();
      // The healthy run opens read-only.
      await h.obj("open", h.manifest.id);
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("read-only, never resumed"),
        "info",
      );
      expect(h.sendMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await h.stop();
    }
  });
  it("publishes progress only when what it shows changes, including a beat going stale", async () => {
    const h = await harness();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const published: string[][] = [];
    const unsubscribe = progress.subscribe((states) =>
      published.push(states.map((state) => state.status)),
    );
    try {
      // A live owner (this process) that beat just now.
      plantLock(path.join(h.manifest.directory, "owner"), {}, 0);
      await h.start();
      // session_start clears the store, then the first refresh publishes.
      expect(published).toEqual([[], ["running-recently-observed"]]);
      vi.advanceTimersByTime(3000);
      expect(published).toHaveLength(2);
      event(h.manifest.directory, "phase", { phase: "Specification" });
      vi.advanceTimersByTime(1000);
      expect(published).toHaveLength(3);
      vi.advanceTimersByTime(1000);
      expect(published).toHaveLength(3);
      // No file changes; only the clock moves past the stale threshold.
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + STALE_MS + 1000);
      vi.advanceTimersByTime(1000);
      expect(published.at(-1)).toEqual(["owned-or-uncertain"]);
      expect(published).toHaveLength(4);
    } finally {
      unsubscribe();
      vi.useRealTimers();
      fs.rmSync(path.join(h.manifest.directory, "owner"), {
        recursive: true,
      });
      await h.stop();
    }
  });
  it("opens a legacy run read-only, archives it only after confirmation, and never resumes it", async () => {
    const h = await harness();
    const start = vi.spyOn(OrcaController.prototype, "start");
    try {
      await h.obj("archive");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objective loaded and no legacy run open. Load an objective with /obj open.",
        "info",
      );
      await h.obj("open", h.manifest.id);
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      // Opening a legacy run unloads nothing it should not: no objective.
      expect(loadedObjective(h.repo)).toBeUndefined();
      // The status verb speaks only of objectives.
      await h.obj("status");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objective loaded. Load one with /obj open, or start one with /obj new <idea>.",
        "info",
      );
      // A plain question: no document, and a decline leaves nothing behind.
      const confirm = vi.fn(async () => false);
      h.ctx.ui.confirm = confirm;
      await h.obj("archive");
      expect(archived(h.manifest)).toBe(false);
      expect(confirm).toHaveBeenCalledWith(
        `Archive legacy Orca run ${content.title}?`,
        expect.stringContaining("retained"),
      );
      h.ctx.ui.confirm = async () => true;
      await h.obj("archive");
      expect(archived(h.manifest)).toBe(true);
      expect(activeRun(h.repo)).toBeUndefined();
      expect(h.appendEntry).toHaveBeenLastCalledWith("obj:notice", {
        level: "info",
        text: `Archived legacy run ${content.title}`,
      });
      expect(
        fs.existsSync(path.join(h.manifest.directory, "manifest.json")),
      ).toBe(true);
      await h.obj("open", h.manifest.id);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        `Legacy run ${h.manifest.id} is archived.`,
        "info",
      );
      expect(start).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("offers the locks older builds left in /orca doctor, and takes them over on approval", async () => {
    const h = await harness();
    const owner = path.join(h.manifest.directory, "owner");
    const reservation = path.join(
      h.repo.commonDir,
      "orca-checkouts",
      createHash("sha256").update(h.manifest.targetRef).digest("hex"),
    );
    plantLegacyLock(owner);
    fs.mkdirSync(reservation, { recursive: true });
    // The doctor's own pass, after the takeover, is not under test here:
    // this harness's agent answers it with research, which it refuses.
    const doctor = () =>
      expect(h.orca("doctor")).rejects.toThrow("Invalid doctor answer");
    try {
      // The mode's periodic list never scans for them.
      expect(runChoices(h.repo).map((choice) => choice.value)).toEqual([
        h.manifest.id,
      ]);
      // An older build's owner lock still blocks archiving the run.
      expect(() => archiveRun(h.manifest)).toThrow("older Orca build");
      // Declined: everything stays where it is.
      h.ctx.ui.select = decline;
      await doctor();
      expect(fs.existsSync(path.join(owner, "owner.jsonl"))).toBe(true);
      expect(fs.existsSync(reservation)).toBe(true);
      h.ctx.ui.select = answer();
      await doctor();
      expect(h.appendEntry).toHaveBeenCalledWith("orca:notice", {
        level: "success",
        text: "Took over 2 locks left by an older Orca build",
      });
      expect(fs.existsSync(owner)).toBe(false);
      expect(fs.existsSync(reservation)).toBe(false);
      expect(
        fs
          .readdirSync(h.manifest.directory)
          .filter((name) => name.startsWith("owner.legacy-")),
      ).toHaveLength(1);
      archiveRun(h.manifest);
      expect(archived(h.manifest)).toBe(true);
    } finally {
      await h.stop();
    }
  });
  it("refuses unavailable pinned reviewers without substitution", async () => {
    const selected = options();
    selected.models.review = { model: "missing/reviewer", thinking: "high" };
    const ctx = {
      modelRegistry: {
        getAvailable: () => [{ provider: "fake", id: "model" }],
        getApiKeyAndHeaders: async () => ({ ok: true }),
      },
    } as unknown as ExtensionContext;
    await expect(
      runtime.validateModels(ctx, { options: selected }),
    ).rejects.toThrow("Unavailable pinned review model");
  });
});

describe("Orca objectives", () => {
  const findings = {
    explanation: "Retries live in the client",
    evidence: ["client.ts:10"],
    solutions: [{ correction: "Wrap the call", tradeoffs: "One more layer" }],
    recommendation: "Wrap the call",
    unknowns: [],
  };
  /** Research for the idea, findings for an investigation's JSON prompt. */
  const discussion: StageRunner = async (request) =>
    (request.prompt.startsWith("{")
      ? findings
      : await research(request)) as never;
  /** The context JSON a context message carries after its instructions. */
  const contextJson = (message: { content: string }) =>
    JSON.parse(message.content.split("## Conversation context\n\n")[1]);

  it("runs bare /obj as status with an objective loaded, the picker without one, and the usage outside the TUI", async () => {
    const h = await harness(discussion);
    const notify = h.ctx.ui.notify as ReturnType<typeof vi.fn>;
    try {
      await h.obj("new", "Add retry backoff");
      expect(loadedObjective(h.repo)).toBeDefined();
      await h.command("obj");
      expect(notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/^Add retry backoff · discussing\n/),
        "info",
      );
      clearSelection();
      const custom = vi.fn(async () => ({ kind: "cancelled" }));
      h.ctx.ui.custom = custom as never;
      const said = notify.mock.calls.length;
      await h.command("obj");
      expect(custom).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledTimes(said);
      expect(loadedObjective(h.repo)).toBeUndefined();
      Object.assign(h.ctx, { mode: "print" });
      await h.command("obj");
      expect(custom).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenLastCalledWith(
        expect.stringContaining("/obj new [--base <ref>] <idea>"),
        "info",
      );
    } finally {
      await h.stop();
    }
  });
  it("creates, researches, discusses, reports and reopens an objective", async () => {
    const h = await harness(discussion);
    try {
      await h.obj("new", "--base main Add retry backoff");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      const worktree = path.join(h.repo.root, "orca-add-retry-backoff");
      expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
        "feature/add-retry-backoff",
      );
      const [message, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(message.content).toMatch(/^# Orca conversation: objectives/);
      expect(message.details.summary).toBe(
        "Objective created · feature/add-retry-backoff",
      );
      expect(delivery).toEqual({ triggerTurn: true, deliverAs: "followUp" });
      expect(contextJson(message).objective).toMatchObject({
        key,
        state: "discussing",
        research: null,
      });
      expect(h.appendEntry).toHaveBeenCalledWith(
        "worktree:notice",
        expect.objectContaining({
          text: "Added orca-add-retry-backoff on feature/add-retry-backoff",
        }),
      );

      const researched = data(await h.call("obj_research", { objective: key }));
      expect(researched).toMatchObject({
        objective: key,
        restored: false,
        research: { status: "completed" },
        provisioning: { worktree: null },
      });
      expect(researched.provisioning.readiness).toMatch(/^! Provisioning:/);
      expect(
        data(await h.call("obj_research", { objective: key })).restored,
      ).toBe(true);
      await expect(h.call("obj_research", {})).rejects.toThrow(
        "is not the one loaded",
      );

      const written = data(
        await h.call("obj_update", {
          objective: key,
          write: {
            outcome: "Retries back off",
            requirements: [{ text: "Back off exponentially" }],
          },
        }),
      );
      expect(written.state).toBe("discussing");
      expect(written.digest).toContain("Outcome: Retries back off");
      expect(written.digest).toContain("1 requirement (R1)");
      expect(
        data(await h.call("obj_update", { objective: key, read: "objective" }))
          .objective.requirements,
      ).toEqual([{ id: "R1", text: "Back off exponentially" }]);
      await expect(
        h.call("obj_update", {
          objective: "20261106-120000-other",
          read: "digest",
        }),
      ).rejects.toThrow("not the one loaded");

      const decided = data(
        await h.call("obj_decide", {
          objective: key,
          question: "Cap the delay?",
          state: "open",
        }),
      );
      expect(decided.decision.id).toBe("D1");
      const investigated = data(
        await h.call("obj_investigate", {
          objective: key,
          kind: "research",
          question: "Where do retries live?",
        }),
      );
      expect(investigated).toMatchObject({
        number: 1,
        status: "completed",
        findings,
      });

      await h.obj("status");
      const status = String(
        (h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
      );
      expect(status.split("\n")[0]).toBe("Add retry backoff · discussing");
      expect(status).toContain("  D1: Cap the delay?");

      // The idea again names the same branch: refused, nothing created.
      await h.obj("new", "Add retry backoff");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining(
          "Branch feature/add-retry-backoff already exists",
        ),
        "error",
      );
      expect(loadedObjective(h.repo)).toBe(key);

      clearSelection();
      await h.obj("status");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective loaded"),
        "info",
      );
      await expect(h.call("obj_update", { objective: key })).rejects.toThrow(
        "load it with /obj open",
      );
      await h.obj("open", "nothing-here");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objective named nothing-here. Open /obj open to pick one.",
        "info",
      );
      await h.obj("open", "add-retry-backoff");
      expect(loadedObjective(h.repo)).toBe(key);
      const [opened, openedDelivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(opened.details.summary).toBe(
        "Objective loaded · Add retry backoff",
      );
      expect(openedDelivery.triggerTurn).toBe(false);
      expect(contextJson(opened).objective.research.status).toBe("completed");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/^Add retry backoff · discussing\n/),
        "info",
      );
    } finally {
      await h.stop();
    }
  });
  it("plans the loaded objective with obj_plan and /obj plan, installing only an approved plan", async () => {
    const planning: StageRunner = async (request) =>
      (request.stage === "planner"
        ? draft()
        : request.stage === "reconcile"
          ? { findings: [] }
          : await discussion(request)) as never;
    const h = await harness(planning);
    try {
      await h.obj("plan");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective loaded"),
        "info",
      );
      await h.obj("new", "Two files");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      await h.call("obj_update", {
        objective: key,
        write: {
          outcome: "Deliver two independent files",
          requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
          constraints: [{ text: "Write nothing outside a.txt and b.txt" }],
        },
      });
      await h.call("obj_decide", {
        objective: key,
        question: "Which line ending?",
        state: "decided",
        decision: "LF",
      });
      await h.call("obj_decide", {
        objective: key,
        question: "Cap the delay?",
        state: "open",
      });
      await expect(h.call("obj_plan", { objective: key })).rejects.toThrow(
        "Decision D2 is open",
      );
      await h.call("obj_decide", {
        objective: key,
        id: "D2",
        state: "deferred",
      });

      h.ctx.ui.select = decline;
      await h.obj("plan");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Plan 1 declined · kept as a proposal; the objective is planning",
        "warning",
      );
      const [declined, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(delivery.triggerTurn).toBe(false);
      expect(declined.details.request).toMatch(/declined the proposed plan/);
      expect(contextJson(declined).objective).toMatchObject({
        state: "planning",
        proposal: 1,
      });
      expect(h.appendEntry).toHaveBeenCalledWith(
        "orca:document",
        expect.objectContaining({
          title: "Plan for Two files",
          summary: expect.stringMatching(/^# Proposed plan 1\n/),
          source: "objective",
        }),
      );

      h.ctx.ui.select = answer();
      const planned = data(await h.call("obj_plan", { objective: key }));
      expect(planned).toMatchObject({
        objective: key,
        status: "installed",
        proposal: 2,
        revision: { status: "none" },
        state: "ready",
      });
      expect(planned.plan).toBeUndefined();
      expect(planned.digest).toContain("Phases: 0/2 done");
      // An installed plan says so in the chat, with its phases.
      expect(h.appendEntry).toHaveBeenCalledWith("obj:notice", {
        level: "success",
        text: "Plan 2 installed · 2 phases · Two files\nP1 Create a · P2 Create b",
      });
      expect(
        h.appendEntry.mock.calls.filter(
          ([type, value]) =>
            type === "obj:notice" &&
            String((value as { text: string }).text).startsWith("Plan 1"),
        ),
      ).toEqual([]);
      await expect(
        h.call("obj_plan", { objective: "20261106-120000-other" }),
      ).rejects.toThrow("not the one loaded");
    } finally {
      await h.stop();
    }
  });
  it("builds the loaded objective with obj_loop and /obj loop, and says what /obj stop can stop", async () => {
    const building: StageRunner = async (request) => {
      const context = contextOf(request) ?? {};
      const item = context.item as
        | { id: string; title: string; files: string[] }
        | undefined;
      switch (request.stage) {
        case "planner":
          return draft() as never;
        case "reconcile":
          return { findings: [] } as never;
        case "plan":
          return {
            steps: ["Write it"],
            interfaces: [],
            checks: ["test -f"],
            blockers: [],
          } as never;
        case "implement":
        case "repair":
          for (const file of item?.files ?? [])
            fs.writeFileSync(
              path.join(request.options.cwd as string, file),
              `${item?.id}\n`,
            );
          return {
            message: `feat: ${item?.title}`,
            summary: "Wrote it",
            readings: [],
            status: "done",
            questions: [],
            ...(request.stage === "repair" ? { declines: [] } : {}),
          } as never;
        case "review":
          return { findings: [] } as never;
        case "verify":
          return {
            coverage: ["R1", "R2"].map((id) => ({
              briefId: id,
              met: true,
              evidence: id,
            })),
            blockers: [],
          } as never;
        default:
          return (await discussion(request)) as never;
      }
    };
    const h = await harness(building);
    try {
      await h.obj("loop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective loaded"),
        "info",
      );
      await h.obj("new", "Two files");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      await h.call("obj_update", {
        objective: key,
        write: {
          outcome: "Deliver two independent files",
          requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
          constraints: [{ text: "Write nothing outside a.txt and b.txt" }],
        },
      });
      await h.call("obj_decide", {
        objective: key,
        question: "Which line ending?",
        state: "decided",
        decision: "LF",
      });
      h.ctx.ui.select = answer();
      await h.call("obj_plan", { objective: key });
      await expect(h.call("obj_loop", { objective: key })).rejects.toThrow(
        "/orca doctor",
      );
      const checks = path.join(h.repo.root, ".orca", "checks.json");
      fs.mkdirSync(path.dirname(checks), { recursive: true });
      fs.writeFileSync(
        checks,
        JSON.stringify({
          provenance: { derivedAt: "now", sources: {} },
          checks: [{ id: "lint", run: "true", timeout: 60, gate: "phase" }],
        }),
      );
      await h.obj("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No loop is running for this objective.",
        "info",
      );
      const phase = (id: string) =>
        loadPlan(h.repo, key)?.phases.find((p) => p.id === id)?.state;
      const started = data(
        await h.call("obj_loop", { objective: key, until: "P1" }),
      );
      expect(started).toMatchObject({
        objective: key,
        status: "started",
        phases: ["P1"],
        adHoc: null,
      });
      await vi.waitFor(
        () =>
          expect(h.sendMessage.mock.calls.at(-1)?.[0].details.summary).toBe(
            "Loop stopped · 1 phase done",
          ),
        { timeout: 20000 },
      );
      expect(phase("P1")).toBe("done");
      expect(phase("P2")).toBe("pending");
      const [ended, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(delivery.triggerTurn).toBe(false);
      expect(ended.details.request).toBe(
        "The loop stopped: Stopped after P1 (--until)",
      );
      expect(contextJson(ended).objective.state).toBe("ready");

      // Instructions go to the session, which writes the ad-hoc phase.
      await h.obj("loop", "--until P3 add a notes file");
      const [adHoc, adHocDelivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(adHocDelivery.triggerTurn).toBe(true);
      expect(adHoc.details.request).toMatch(
        /^The user ran \/obj loop --until P3 with instructions: "add a notes file"\. .*obj_loop.*until P3/,
      );

      await h.obj("loop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Loop started · P2",
        "info",
      );
      await vi.waitFor(() => expect(phase("P2")).toBe("done"), {
        timeout: 20000,
      });
      await vi.waitFor(
        () =>
          expect(h.sendMessage.mock.calls.at(-1)?.[0].details.request).toBe(
            "The loop stopped: Every phase is done and final acceptance passed",
          ),
        { timeout: 20000 },
      );
      const stopped = data(await h.call("obj_stop", { objective: key }));
      expect(stopped).toMatchObject({ status: "not-running" });
    } finally {
      await h.stop();
    }
  }, 60000);
  it("runs the loaded objective with obj_run and /obj run, and stops a run with obj_stop", async () => {
    const building: StageRunner = async (request) => {
      const context = contextOf(request) ?? {};
      if (String(context.instruction ?? "").startsWith("Startup probe"))
        return { ok: true } as never;
      const item = context.item as
        | { id: string; title: string; files: string[] }
        | undefined;
      switch (request.stage) {
        case "planner":
          return draft() as never;
        case "reconcile":
          return context.plans
            ? ({ clean: true, issues: [] } as never)
            : ({ findings: [] } as never);
        case "plan":
          return {
            steps: ["Write it"],
            interfaces: [],
            checks: ["test -f"],
            blockers: [],
          } as never;
        case "implement":
        case "repair":
          for (const file of item?.files ?? [])
            fs.writeFileSync(
              path.join(request.options.cwd as string, file),
              `${item?.id}\n`,
            );
          return {
            message: `feat: ${item?.title}`,
            summary: "Wrote it",
            blockers: [],
            ...(request.stage === "repair" ? { declines: [] } : {}),
          } as never;
        case "review":
          return { findings: [] } as never;
        case "verify":
          return {
            coverage: ["R1", "R2"].map((id) => ({
              briefId: id,
              met: true,
              evidence: id,
            })),
            blockers: [],
          } as never;
        default:
          return (await discussion(request)) as never;
      }
    };
    const h = await harness(building);
    try {
      await h.obj("run");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective loaded"),
        "info",
      );
      await h.obj("new", "Two files");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      await h.call("obj_update", {
        objective: key,
        write: {
          outcome: "Deliver two independent files",
          requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
          constraints: [{ text: "Write nothing outside a.txt and b.txt" }],
        },
      });
      await h.call("obj_decide", {
        objective: key,
        question: "Which line ending?",
        state: "decided",
        decision: "LF",
      });
      h.ctx.ui.select = answer();
      await h.call("obj_plan", { objective: key });
      const checks = path.join(h.repo.root, ".orca", "checks.json");
      fs.mkdirSync(path.dirname(checks), { recursive: true });
      fs.writeFileSync(
        checks,
        JSON.stringify({
          provenance: { derivedAt: "now", sources: {} },
          checks: [{ id: "lint", run: "true", timeout: 60, gate: "phase" }],
        }),
      );
      await h.obj("run", "P9");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Orca could not start the run: No phase P9 in the plan",
        "error",
      );
      expect(
        data(await h.call("obj_run", { objective: key, action: "status" })),
      ).toMatchObject({ run: null });
      const phase = (id: string) =>
        loadPlan(h.repo, key)?.phases.find((p) => p.id === id)?.state;
      const started = data(
        await h.call("obj_run", {
          objective: key,
          action: "start",
          phases: ["P1"],
        }),
      );
      expect(started).toMatchObject({
        status: "started",
        run: "R1",
        phases: ["P1"],
      });
      await vi.waitFor(
        () =>
          expect(h.sendMessage.mock.calls.at(-1)?.[0].details.summary).toBe(
            "Run ended · 1 phase done",
          ),
        { timeout: 20000 },
      );
      expect(phase("P1")).toBe("done");
      expect(phase("P2")).toBe("pending");
      const [ended] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(ended.details.request).toMatch(
        /^The run ended: R1 drained\. feature\/two-files fast-forwarded/,
      );
      await h.obj("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No loop is running for this objective.",
        "info",
      );
      // The next run starts, and is told to start nothing new at once.
      await h.obj("run");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Run R2 started · P2",
        "info",
      );
      await expect(
        h.call("obj_stop", { objective: key, mode: "after", after: "P2" }),
      ).rejects.toThrow("stops a loop");
      expect(
        data(await h.call("obj_stop", { objective: key, mode: "after" })),
      ).toMatchObject({ status: "stopping", mode: "after", run: "R2" });
      await vi.waitFor(
        () =>
          expect(h.sendMessage.mock.calls.at(-1)?.[0].details.request).toMatch(
            /^The run ended: R2 drained/,
          ),
        { timeout: 20000 },
      );
      expect(phase("P2")).toBe("pending");
      expect(
        data(await h.call("obj_run", { objective: key, action: "status" })),
      ).toMatchObject({ run: "R2", running: false, interrupted: false });
    } finally {
      await h.stop();
    }
  }, 60000);
  it("archives the loaded objective with /obj archive, restores it with --undo, and /obj open adds its worktree back", async () => {
    const h = await harness(discussion);
    try {
      await h.obj("new", "--base main Park this");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      const worktree = path.join(h.repo.root, "orca-park-this");
      fs.writeFileSync(path.join(worktree, "draft.txt"), "draft\n");
      // A plain question naming what is set aside; a decline keeps it all.
      const confirm = vi.fn(async () => false);
      h.ctx.ui.confirm = confirm;
      await h.obj("archive");
      expect(confirm).toHaveBeenCalledWith(
        "Set Park this aside? It has not landed",
        expect.stringContaining(
          '1 uncommitted change in orca-park-this become one "wip: Park this" commit.',
        ),
      );
      expect(fs.existsSync(worktree)).toBe(true);
      expect(loadedObjective(h.repo)).toBe(key);
      // Refused from inside the worktree it would remove.
      const cwd = h.ctx.cwd;
      h.ctx.cwd = worktree;
      await h.obj("archive");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("This session is in orca-park-this"),
        "warning",
      );
      h.ctx.cwd = cwd;
      // Refused while an executor holds it.
      const lock = acquireOwnership(
        path.join(h.repo.storage, "objectives", key, "executor"),
      );
      await h.obj("archive");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Orca cannot archive it: A loop or run holds Park this; stop it first (/obj stop)",
        "warning",
      );
      lock.release();
      h.ctx.ui.confirm = async () => true;
      await h.obj("archive");
      expect(fs.existsSync(worktree)).toBe(false);
      expect(loadedObjective(h.repo)).toBeUndefined();
      const tip = git(
        h.repo.commonDir,
        "rev-parse",
        "refs/orca/archive/park-this",
      );
      expect(git(h.repo.commonDir, "log", "-1", "--format=%s", tip)).toBe(
        "wip: Park this",
      );
      expect(h.appendEntry).toHaveBeenCalledWith(
        "obj:notice",
        expect.objectContaining({
          text: expect.stringContaining("Set aside Park this"),
        }),
      );
      await h.obj("open", "park-this");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Objective Park this is archived (set-aside).",
        "info",
      );
      await h.obj("archive", "--undo nothing-here");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No archived objective named nothing-here.",
        "info",
      );
      await h.obj("archive", "--undo park-this");
      expect(
        git(h.repo.commonDir, "rev-parse", "refs/heads/feature/park-this"),
      ).toBe(tip);
      expect(fs.existsSync(worktree)).toBe(false);
      await h.obj("open", "park-this");
      expect(loadedObjective(h.repo)).toBe(key);
      expect(fs.readFileSync(path.join(worktree, "draft.txt"), "utf8")).toBe(
        "draft\n",
      );
      expect(h.appendEntry).toHaveBeenCalledWith(
        "worktree:notice",
        expect.objectContaining({
          text: "Added orca-park-this on feature/park-this",
        }),
      );
      await h.obj("archive", "--undo a b");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("--undo takes at most a slug"),
        "error",
      );
    } finally {
      await h.stop();
    }
  });
  it("opens an objective from the picker", async () => {
    const h = await harness(discussion);
    try {
      await h.obj("open");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objectives. Use /obj new <idea> to start one.",
        "info",
      );
      await h.obj("new", "First idea");
      const key = loadedObjective(h.repo);
      clearSelection();
      h.ctx.ui.custom = approvalUI((component) =>
        setImmediate(() => component.handleInput?.("\r")),
      );
      await h.obj("open");
      expect(loadedObjective(h.repo)).toBe(key);
    } finally {
      await h.stop();
    }
  });
  it("loads the objective whose worktree the session starts in, with its context for the next turn", async () => {
    const h = await harness(discussion);
    try {
      await h.obj("new", "Switch target");
      const key = loadedObjective(h.repo);
      const calls = h.sendMessage.mock.calls.length;
      await h.start();
      expect(loadedObjective(h.repo)).toBeUndefined();
      expect(h.sendMessage.mock.calls.length).toBe(calls);
      h.ctx.cwd = path.join(h.repo.root, "orca-switch-target");
      await h.start("resume");
      expect(loadedObjective(h.repo)).toBe(key);
      const [message, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(message.details.summary).toBe("Objective loaded · Switch target");
      expect(delivery).toEqual({ triggerTurn: false, deliverAs: "nextTurn" });
      expect(contextJson(message).objective.key).toBe(key);
    } finally {
      await h.stop();
    }
  });
});
