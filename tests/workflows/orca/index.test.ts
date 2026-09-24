import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import { currentExecutionScope } from "../../../src/core/subagents/api.ts";
import { refreshWorktrees, worktrees } from "../../../src/core/worktree/api.ts";
import { stages } from "../../../src/workflows/orca/contracts.ts";
import { OrcaController } from "../../../src/workflows/orca/controller.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import { pendingResolutions } from "../../../src/workflows/orca/resolution.ts";
import * as runtime from "../../../src/workflows/orca/runtime.ts";
import {
  activeRun,
  currentPreparation,
  selectRun,
} from "../../../src/workflows/orca/session.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import {
  archived,
  archiveRun,
  briefs,
  event,
  events,
  loadPreparation,
  manifests,
  preparationDir,
  savePreparation,
  writeJson,
} from "../../../src/workflows/orca/store.ts";
import { git } from "../../core/worktree/fixture.ts";
import {
  approvalUI,
  content,
  fakeAgent,
  fixture,
  options,
  spec,
} from "./fixture.ts";

const cleanups: Array<() => void> = [];
type ReplacedSessionContext = Parameters<
  NonNullable<
    NonNullable<
      Parameters<ExtensionCommandContext["switchSession"]>[1]
    >["withSession"]
  >
>[0];
afterEach(() => {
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
  const entries: SessionEntry[] = [];
  f.ctx.sessionManager = {
    getBranch: () => entries,
    getSessionFile: () => undefined,
    getSessionId: () => f.manifest.id,
  } as unknown as ExtensionContext["sessionManager"];
  Object.assign(f.ctx, { waitForIdle: vi.fn(async () => {}) });
  f.ctx.ui.notify = vi.fn();
  f.ctx.ui.setStatus = vi.fn();
  const sendMessage = vi.fn();
  const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
  const exec = vi.fn<ExtensionAPI["exec"]>((command, args, opts) =>
    command === "pi"
      ? Promise.resolve({
          code: 0,
          stdout: "--tools --approve",
          stderr: "",
          killed: false,
        })
      : f.pi.exec(command, args, opts),
  );
  const pi = {
    ...f.pi,
    exec,
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data } as SessionEntry),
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
  } as unknown as ExtensionAPI;
  wireOrca(pi, { agent });
  const call = async (name: string, params: unknown) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Missing tool ${name}`);
    return tool.execute("test", params, undefined, undefined, f.ctx);
  };
  const command = (name: string, args = "") =>
    commands.get(name)?.handler(args, f.ctx as ExtensionCommandContext);
  /** `/orca <verb> <args>` through the registered handler. */
  const orca = (verb: string, args = "") =>
    command("orca", args === "" ? verb : `${verb} ${args}`);
  const start = () => hooks.get("session_start")?.({} as never, f.ctx);
  const stop = () => hooks.get("session_shutdown")?.({} as never, f.ctx);
  return {
    ...f,
    pi,
    entries,
    tools,
    commands,
    sendMessage,
    sendUserMessage,
    hooks,
    exec,
    call,
    command,
    orca,
    start,
    stop,
  };
}
function stubStart() {
  return vi
    .spyOn(OrcaController.prototype, "start")
    .mockImplementation(
      (_ctx, _repo, manifest) =>
        ({ manifest }) as ReturnType<OrcaController["start"]>,
    );
}
function retainBase(h: Awaited<ReturnType<typeof harness>>) {
  const cwd = path.join(h.repo.root, `orca-${h.manifest.options.slug}`);
  git(
    h.repo.commonDir,
    "worktree",
    "add",
    "--detach",
    cwd,
    h.manifest.baseCommit,
  );
  event(h.manifest.directory, "retained-worktree", {
    key: "base",
    cwd,
    commit: h.manifest.baseCommit,
    branch: null,
  });
  h.ctx.ui.custom = approvalUI((component) =>
    setImmediate(() => component.handleInput?.("\r")),
  );
  return cwd;
}
async function prepare(h: Awaited<ReturnType<typeof harness>>) {
  await h.orca("new", "A new idea");
  const prep = currentPreparation(h.ctx, h.repo);
  if (!prep) throw new Error("No preparation");
  await h.call("orca_research", { preparationId: prep.id, baseRef: "main" });
  return loadPreparation(h.repo, prep.id);
}
function pending(h: Awaited<ReturnType<typeof harness>>) {
  const request = {
    version: 1,
    id: "spec-0",
    phase: "Specification",
    reason: "R1: Missing coverage",
    context: { spec: spec() },
  };
  const file = path.join(h.manifest.directory, "resolutions/spec-0.json");
  writeJson(file, request);
  event(h.manifest.directory, "resolution-required", { ...request, file });
  return pendingResolutions(h.manifest)[0];
}
const data = (output: Awaited<ReturnType<ToolDefinition["execute"]>>) =>
  JSON.parse((output.content[0] as { text: string }).text);

describe("Orca commands and conversation tools", () => {
  it("rejects missing descriptions before repository access or persistence", async () => {
    const h = await harness();
    try {
      await h.orca("new", "  \n ");
      expect(h.exec).not.toHaveBeenCalled();
      expect(h.entries).toEqual([]);
      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(h.repo.storage, "preparations"))).toBe(
        false,
      );
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("new: needs a description"),
        "error",
      );
      expect(h.commands.has("feature")).toBe(false);
      expect(
        [...h.tools.keys()].every((name) => name.startsWith("orca_")),
      ).toBe(true);
    } finally {
      await h.stop();
    }
  });
  it("prints the usage for a bare /orca, help, an unknown verb, and stray arguments", async () => {
    const h = await harness();
    try {
      await h.orca("");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("/orca new <description>"),
        "info",
      );
      await h.orca("help");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("/orca status"),
        "info",
      );
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining(
          "/orca config [<stage>|all|default <provider/id> [<thinking>]]",
        ),
        "info",
      );
      await h.orca("bogus");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/^unknown verb "bogus"\n/),
        "error",
      );
      await h.orca("list", "one two");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/^list: takes at most a run id\n/),
        "error",
      );
      expect(h.exec).not.toHaveBeenCalled();
      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(h.commands.has("orca:new")).toBe(false);
    } finally {
      await h.stop();
    }
  });
  it("offers the verbs and nothing after them as argument completions", async () => {
    const h = await harness();
    try {
      const complete = h.commands.get("orca")?.getArgumentCompletions;
      if (!complete) throw new Error("No completion registered");
      expect((await complete(""))?.map((item) => item.value)).toEqual([
        "new",
        "list",
        "status",
        "retry",
        "archive",
        "init",
        "doctor",
        "config",
        "help",
      ]);
      expect((await complete("st"))?.map((item) => item.value)).toEqual([
        "status",
      ]);
      expect(await complete("new some idea")).toEqual([]);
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
      const context = data(await h.call("orca_context", {}));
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
      await prepare(h);
      expect(agent).toHaveBeenCalledOnce();
      expect(agent.mock.calls[0][0].options).toMatchObject({
        model: "fake/model",
        thinking: "high",
      });
      // The context message /orca new sends carries the same table.
      expect(h.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        '"modelFallbacks": []',
      );
    } finally {
      await h.stop();
    }
  });
  it("bases context and research on the default worktree's branch", async () => {
    const h = await harness();
    try {
      expect(data(await h.call("orca_context", {})).defaults.baseRef).toBe(
        null,
      );
      git(h.bare.commonDir, "config", "orca.defaultWorktree", "feature");
      await refreshWorktrees(h.pi, h.bare.main);
      expect(data(await h.call("orca_context", {})).defaults.baseRef).toBe(
        "feature/x",
      );
      await h.orca("new", "A new idea");
      const prep = currentPreparation(h.ctx, h.repo);
      if (!prep) throw new Error("No preparation");
      await h.call("orca_research", { preparationId: prep.id });
      expect(loadPreparation(h.repo, prep.id).research?.commit).toBe(
        git(h.bare.feature, "rev-parse", "HEAD"),
      );
    } finally {
      worktrees.set(undefined);
      await h.stop();
    }
  });
  it("lets research inherit the session when nothing is configured", async () => {
    const agent = vi.fn<StageRunner>(async (request) => research(request));
    const h = await harness(agent as StageRunner);
    try {
      await prepare(h);
      // Session model and thinking are the fixture's: passing them through
      // is the same as inheriting, and the spawn option stays explicit.
      expect(agent.mock.calls[0][0].options).toMatchObject({
        model: "fake/model",
        thinking: "off",
      });
      Object.assign(h.ctx, { model: undefined, thinkingLevel: undefined });
      await h.orca("new", "Another idea");
      const prep = currentPreparation(h.ctx, h.repo);
      await h.call("orca_research", { preparationId: prep?.id });
      expect(agent.mock.calls[1][0].options).not.toHaveProperty("model");
      expect(agent.mock.calls[1][0].options).not.toHaveProperty("thinking");
      expect(
        data(await h.call("orca_context", {})).defaults.models.spec,
      ).toEqual({ model: null, thinking: null });
    } finally {
      await h.stop();
    }
  });
  it("opens the config menu for a bare /orca config and prints the table on close", async () => {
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
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("verify     fake/model · off"),
        "info",
      );
      Object.assign(h.ctx, { mode: "print" });
      await expect(h.orca("config")).rejects.toThrow('"print"');
    } finally {
      await h.stop();
    }
  });
  it("reports the active run's status without writing anything", async () => {
    const h = await harness();
    try {
      await h.orca("status");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No active run. Select one with /orca list.",
        "info",
      );
      selectRun(h.pi, h.repo, h.manifest.id);
      await h.orca("status");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Orca interrupted · Setup"),
        "info",
      );
      pending(h);
      await h.orca("status");
      const said = String(
        (h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
      );
      expect(said).toContain(content.title);
      expect(said).toContain("Orca needs your input · Setup");
      expect(said).toContain("R1: Missing coverage");
      expect(said).toContain("spec-0 · Specification · 0 investigations saved");
      expect(fs.existsSync(path.join(h.manifest.directory, "report.md"))).toBe(
        false,
      );
      expect(h.sendMessage).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("starts independent preparations while preserving the active run and hiding legacy briefs", async () => {
    const h = await harness();
    const start = stubStart();
    try {
      selectRun(h.pi, h.repo, h.manifest.id);
      await h.orca("new", " same idea ");
      const first = currentPreparation(h.ctx, h.repo);
      await h.orca("new", "same idea");
      const second = currentPreparation(h.ctx, h.repo);
      expect(first?.id).not.toBe(second?.id);
      expect(second?.content.title).toBe("same idea");
      expect(activeRun(h.ctx, h.repo)?.id).toBe(h.manifest.id);
      expect(manifests(h.repo)).toHaveLength(1);
      expect(briefs(h.repo)).toHaveLength(1);
      expect(start).not.toHaveBeenCalled();
      const context = h.sendMessage.mock.calls.at(-1);
      expect(context?.[0].content).toContain(second?.id);
      expect(context?.[1]).toEqual({
        triggerTurn: true,
        deliverAs: "followUp",
      });
      expect(data(await h.call("orca_context", {}))).not.toHaveProperty(
        "briefs",
      );
      await expect(
        h.call("orca_save_preparation", {
          preparationId: first?.id,
          revision: 1,
          content,
        }),
      ).rejects.toThrow("current conversation target");
    } finally {
      await h.stop();
    }
  });
  it.each([true, false])(
    "records isolated research and restores its grounding, success=%s",
    async (success) => {
      const agent = vi.fn<StageRunner>(async (request) => {
        expect(request.options.tools).toEqual(["read", "grep", "find", "ls"]);
        expect(request.options.noExtensions).toBe(true);
        expect(request.options.cwd).not.toContain("/main");
        if (!success) throw new Error("Unavailable research");
        return research(request) as never;
      });
      const h = await harness(agent as StageRunner);
      try {
        const prep = await prepare(h);
        expect(prep.research?.status).toBe(success ? "completed" : "failed");
        expect(prep.research?.commit).toMatch(/^[a-f0-9]{40}$/);
        expect(prep.research?.detail).toContain(
          success ? "Design choice" : "Research unavailable",
        );
        expect(prep.approval).toBeUndefined();
        expect(briefs(h.repo)).toHaveLength(1);
        expect(manifests(h.repo)).toHaveLength(1);
        await h.call("orca_research", { preparationId: prep.id });
        expect(agent).toHaveBeenCalledOnce();
        await h.start();
        expect(h.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
          prep.research?.detail.replaceAll('"', '\\"'),
        );
        expect(h.sendMessage.mock.calls.at(-1)?.[1].triggerTurn).toBe(false);
        expect(fs.existsSync(path.join(h.bare.main, ".pi"))).toBe(false);
      } finally {
        await h.stop();
      }
    },
  );
  it("declines launch without publishing a brief or run", async () => {
    const h = await harness();
    const start = stubStart();
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    try {
      const prep = await prepare(h);
      h.ctx.ui.custom = approvalUI((component) =>
        component.handleInput?.("\r"),
      );
      const output = await h.call("orca_launch", {
        preparationId: prep.id,
        revision: prep.revision,
        options: options(),
      });
      expect(data(output).status).toBe("preparation");
      expect(briefs(h.repo)).toHaveLength(1);
      expect(manifests(h.repo)).toHaveLength(1);
      expect(currentPreparation(h.ctx, h.repo)?.id).toBe(prep.id);
      expect(start).not.toHaveBeenCalled();
      expect(
        fs.existsSync(
          path.join(preparationDir(h.repo, prep.id), "launch.json"),
        ),
      ).toBe(false);
    } finally {
      await h.stop();
    }
  });
  it("warns about missing provisioning in the launch summary and still launches", async () => {
    const h = await harness();
    const start = stubStart();
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    try {
      const prep = await prepare(h);
      let shown = "";
      h.ctx.ui.custom = approvalUI((component) => {
        shown = component.render(200).join("\n");
        component.handleInput?.("\t");
        component.handleInput?.("\r");
      });
      const launched = data(
        await h.call("orca_launch", {
          preparationId: prep.id,
          revision: prep.revision,
          options: options(),
        }),
      );
      expect(shown).toContain(
        "⚠ Provisioning: absent — worktrees get tracked files only. Run /orca doctor.",
      );
      expect(launched.status).toBe("started");
      expect(start).toHaveBeenCalledOnce();
    } finally {
      await h.stop();
    }
  });
  it("refuses a slug whose base worktree is still on disk before asking for approval", async () => {
    const h = await harness();
    const start = stubStart();
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    try {
      const prep = await prepare(h);
      const confirm = vi.spyOn(h.ctx.ui, "custom");
      const leftover = path.join(h.repo.root, `orca-${options().slug}`);
      fs.mkdirSync(leftover);
      await expect(
        h.call("orca_launch", {
          preparationId: prep.id,
          revision: prep.revision,
          options: options(),
        }),
      ).rejects.toThrow("Leftover worktree from a previous run");
      expect(confirm).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(manifests(h.repo)).toHaveLength(1);
    } finally {
      await h.stop();
    }
  });
  it("rejects an approval whose preparation changed while its dialog was open", async () => {
    const h = await harness();
    const start = stubStart();
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    try {
      const prep = await prepare(h);
      h.ctx.ui.custom = approvalUI((component) => {
        savePreparation(h.repo, { ...content, title: "Changed" }, prep);
        component.handleInput?.("\t");
        component.handleInput?.("\r");
      });
      await expect(
        h.call("orca_launch", {
          preparationId: prep.id,
          revision: prep.revision,
          options: options(),
        }),
      ).rejects.toThrow("revision changed");
      expect(start).not.toHaveBeenCalled();
      expect(manifests(h.repo)).toHaveLength(1);
    } finally {
      await h.stop();
    }
  });
  it.each([true, false])(
    "creates and activates exactly one run, startup succeeds=%s",
    async (success) => {
      const h = await harness();
      const start = stubStart();
      if (!success)
        start.mockImplementation(() => {
          throw new Error("Startup failure");
        });
      vi.spyOn(runtime, "validateModels").mockResolvedValue();
      try {
        const prep = await prepare(h);
        const confirm = vi.spyOn(h.ctx.ui, "custom");
        const params = {
          preparationId: prep.id,
          revision: prep.revision,
          options: options(),
        };
        const launched = data(await h.call("orca_launch", params));
        expect(launched.status).toBe(success ? "started" : "created");
        const active = activeRun(h.ctx, h.repo);
        expect(active?.id).toBe(launched.runId);
        expect(active?.id).not.toBe(prep.id);
        expect(active?.brief.id).not.toBe(prep.id);
        expect(active?.brief.approval).toBeDefined();
        expect(manifests(h.repo)).toHaveLength(2);
        expect(briefs(h.repo)).toHaveLength(2);
        expect(currentPreparation(h.ctx, h.repo)).toBeUndefined();
        expect(data(await h.call("orca_launch", params)).runId).toBe(
          launched.runId,
        );
        expect(start).toHaveBeenCalledOnce();
        expect(confirm).toHaveBeenCalledOnce();
        await expect(
          h.call("orca_launch", {
            ...params,
            options: { ...params.options, concurrency: 1 },
          }),
        ).rejects.toThrow("approval changed");
      } finally {
        await h.stop();
      }
    },
  );
  it.each([
    "switched",
    "cancelled",
    "failed",
    "unavailable",
    "cancelled-before-switch",
  ])(
    "moves a newly approved run into its worktree before child work, switch=%s",
    async (outcome) => {
      let landed = false;
      const execute = fakeAgent();
      const agent = vi.fn<StageRunner>(async (request) => {
        if (request.options.storageRoot?.includes("/preparations/"))
          return research(request) as never;
        expect(landed).toBe(true);
        return execute(request) as never;
      });
      const h = await harness(agent as StageRunner);
      vi.stubEnv("PI_CODING_AGENT_DIR", path.join(h.bare.root, "agent"));
      vi.spyOn(runtime, "validateModels").mockResolvedValue();
      const starts = vi.spyOn(OrcaController.prototype, "start");
      let dispatch: Promise<void> | undefined;
      let line = "";
      h.sendUserMessage.mockImplementation((message) => {
        line = message as string;
        dispatch = h.command("orca", line.slice("/orca ".length));
      });
      let next: ReplacedSessionContext | undefined;
      let nextStop: (() => Promise<void>) | undefined;
      const nextCommands = new Map<
        string,
        Parameters<ExtensionAPI["registerCommand"]>[1]
      >();
      const nextSendUserMessage = vi.fn(async () => {
        throw new Error("A launch handoff must not send a prompt to the model");
      });
      const switchSession = vi.fn<ExtensionCommandContext["switchSession"]>(
        async (file, options) => {
          // Mirror Pi's lifecycle; all outgoing owners must drain before replacement.
          await h.hooks.get("session_before_switch")?.({} as never, h.ctx);
          if (outcome === "cancelled") return { cancelled: true };
          if (outcome === "failed")
            throw new Error("Session replacement failed");
          await h.stop();
          const manager = SessionManager.open(file);
          const selected = activeRun(h.ctx, h.repo);
          expect(manager.getCwd()).toBe(
            path.join(h.repo.root, `orca-${selected?.options.slug}`),
          );
          expect(
            fs.existsSync(path.join(selected?.directory ?? "", "owner")),
          ).toBe(false);
          const nextHooks = new Map<
            string,
            (event: never, ctx: ExtensionContext) => Promise<void>
          >();
          const sendMessage: ReplacedSessionContext["sendMessage"] = async (
            message,
          ) => {
            manager.appendCustomMessageEntry(
              message.customType,
              message.content,
              message.display ?? true,
              message.details,
            );
          };
          next = {
            ...h.ctx,
            cwd: manager.getCwd(),
            sessionManager: manager,
            ui: { ...h.ctx.ui, notify: vi.fn(), setStatus: vi.fn() },
            sendMessage,
            sendUserMessage: nextSendUserMessage,
          } as unknown as ReplacedSessionContext;
          const nextPi = {
            ...h.pi,
            appendEntry: (type: string, data: unknown) =>
              manager.appendCustomEntry(type, data),
            sendMessage,
            registerCommand: (
              name: string,
              command: Parameters<ExtensionAPI["registerCommand"]>[1],
            ) => nextCommands.set(name, command),
            on: (
              name: string,
              handler: (event: never, ctx: ExtensionContext) => Promise<void>,
            ) => nextHooks.set(name, handler),
          } as unknown as ExtensionAPI;
          if (outcome !== "unavailable")
            wireOrca(nextPi, { agent: agent as StageRunner });
          nextStop = async () => {
            await nextHooks.get("session_shutdown")?.(
              {} as never,
              next as ReplacedSessionContext,
            );
          };
          await nextHooks.get("session_start")?.({} as never, next);
          landed = true;
          await options?.withSession?.(next);
          return { cancelled: false };
        },
      );
      Object.assign(h.ctx, { switchSession });
      if (outcome === "cancelled-before-switch")
        Object.assign(h.ctx, {
          waitForIdle: async () => {
            await h.call("orca_run", {
              runId: activeRun(h.ctx, h.repo)?.id,
              action: "cancel",
            });
            const launched = starts.mock.results[0]?.value as
              | ReturnType<OrcaController["start"]>
              | undefined;
            if (!launched) throw new Error("No launched controller");
            await launched.done;
          },
        });
      try {
        const researched = await prepare(h);
        const prep = savePreparation(h.repo, content, researched);
        const launched = data(
          await h.call("orca_launch", {
            preparationId: prep.id,
            revision: prep.revision,
            options: options(),
          }),
        );
        await vi.waitFor(() => expect(dispatch).toBeDefined(), {
          timeout: 10000,
        });
        await dispatch;
        expect(switchSession).toHaveBeenCalledTimes(
          outcome === "cancelled-before-switch" ? 0 : 1,
        );
        expect(nextSendUserMessage).not.toHaveBeenCalled();
        expect(currentPreparation(next ?? h.ctx, h.repo)).toBeUndefined();
        expect(activeRun(next ?? h.ctx, h.repo)?.id).toBe(launched.runId);
        expect(manifests(h.repo)).toHaveLength(2);
        if (outcome === "switched") {
          expect(starts).toHaveBeenCalledTimes(2);
          const running = starts.mock.results.at(-1)?.value as ReturnType<
            OrcaController["start"]
          >;
          await running.done;
          expect(
            JSON.parse(
              fs.readFileSync(
                path.join(running.manifest.directory, "report.json"),
                "utf8",
              ),
            ).blockers,
          ).toEqual([]);
          expect(
            events(running.manifest.directory).findLast(
              (e) => e.type === "terminal",
            )?.data,
          ).toMatchObject({ status: "complete" });
          expect(
            events(running.manifest.directory).filter(
              (e) =>
                e.type === "retained-worktree" &&
                (e.data as { key: string }).key === "base",
            ),
          ).toHaveLength(1);
          await expect(
            nextCommands
              .get("orca")
              ?.handler(
                line.slice("/orca ".length),
                next as ReplacedSessionContext,
              ),
          ).rejects.toThrow("no longer available");
          expect(starts).toHaveBeenCalledTimes(2);
        } else {
          expect(starts).toHaveBeenCalledOnce();
          expect(
            agent.mock.calls.every(([request]) => request.stage === "research"),
          ).toBe(true);
          expect((next ?? h.ctx).ui.notify).toHaveBeenCalledWith(
            expect.stringContaining(
              outcome === "cancelled" ? "switch cancelled" : "handoff failed",
            ),
            outcome === "cancelled" ? "info" : "error",
          );
          await expect(
            h.command("orca", line.slice("/orca ".length)),
          ).rejects.toThrow("no longer available");
        }
      } finally {
        await nextStop?.();
        await h.stop();
      }
    },
    30000,
  );
  it("selects through the picker without starting and Escape preserves context", async () => {
    const h = await harness();
    const start = stubStart();
    try {
      h.ctx.ui.custom = approvalUI((component) =>
        component.handleInput?.("\x1b"),
      );
      await h.orca("list");
      expect(activeRun(h.ctx, h.repo)).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();
      h.ctx.ui.custom = approvalUI((component) =>
        setImmediate(() => component.handleInput?.("\r")),
      );
      await h.orca("list");
      expect(activeRun(h.ctx, h.repo)?.id).toBe(h.manifest.id);
      expect(h.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        content.outcome,
      );
      expect(h.sendMessage.mock.calls.at(-1)?.[1].triggerTurn).toBe(false);
      expect(start).not.toHaveBeenCalled();
      await h.start();
      expect(activeRun(h.ctx, h.repo)?.id).toBe(h.manifest.id);
      expect(start).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("selects a run by id without the picker and reports an unknown or archived id", async () => {
    const h = await harness();
    const start = stubStart();
    try {
      const picker = vi.fn();
      h.ctx.ui.custom = picker as unknown as ExtensionContext["ui"]["custom"];
      await h.orca("list", h.manifest.id);
      expect(picker).not.toHaveBeenCalled();
      expect(activeRun(h.ctx, h.repo)?.id).toBe(h.manifest.id);
      expect(h.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        content.outcome,
      );
      expect(h.sendMessage.mock.calls.at(-1)?.[1].triggerTurn).toBe(false);
      expect(start).not.toHaveBeenCalled();
      const sent = h.sendMessage.mock.calls.length;
      await h.orca("list", "run-nope");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("no longer available"),
        "info",
      );
      expect(activeRun(h.ctx, h.repo)?.id).toBe(h.manifest.id);
      expect(h.sendMessage).toHaveBeenCalledTimes(sent);
      selectRun(h.pi, h.repo, null);
      archiveRun(h.manifest);
      await h.orca("list", h.manifest.id);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("no longer available"),
        "info",
      );
      expect(activeRun(h.ctx, h.repo)).toBeUndefined();
      expect(picker).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it.each([true, false])(
    "switches into the run's base worktree and selects it in the replacement session, persisted=%s",
    async (persisted) => {
      const h = await harness();
      const start = stubStart();
      const cwd = retainBase(h);
      vi.stubEnv("PI_CODING_AGENT_DIR", path.join(h.bare.root, "agent"));
      selectRun(h.pi, h.repo, null);
      const source = path.join(h.bare.root, "source.jsonl");
      if (persisted) {
        fs.writeFileSync(
          source,
          `${[
            {
              type: "session",
              version: 3,
              id: "source",
              timestamp: "t",
              cwd: h.ctx.cwd,
            },
            {
              ...h.entries[0],
              id: "selection",
              parentId: null,
              timestamp: "t",
            },
            {
              type: "message",
              id: "conversation",
              parentId: "selection",
              timestamp: "t",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Previous conversation" }],
              },
            },
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n")}\n`,
        );
        Object.assign(h.ctx.sessionManager, { getSessionFile: () => source });
      }
      type Next = Parameters<
        NonNullable<
          NonNullable<
            Parameters<ExtensionCommandContext["switchSession"]>[1]
          >["withSession"]
        >
      >[0];
      let next: Next | undefined;
      let selectedFile = "";
      const sendMessage = vi.fn<Next["sendMessage"]>(async (message) => {
        if (!next) throw new Error("Replacement context unavailable");
        (next.sessionManager as SessionManager).appendCustomMessageEntry(
          message.customType,
          message.content,
          message.display ?? true,
          message.details,
        );
      });
      const switchSession = vi.fn<ExtensionCommandContext["switchSession"]>(
        async (file, options) => {
          selectedFile = file;
          const manager = SessionManager.open(file);
          expect(manager.getCwd()).toBe(cwd);
          expect(activeRun(h.ctx, h.repo)).toBeUndefined();
          next = {
            ...h.ctx,
            cwd: manager.getCwd(),
            sessionManager: manager,
            ui: { ...h.ctx.ui, setStatus: vi.fn(), notify: vi.fn() },
            sendMessage,
          } as unknown as Next;
          await options?.withSession?.(next);
          return { cancelled: false };
        },
      );
      Object.assign(h.ctx, { switchSession });
      try {
        await h.orca("list");
        expect(switchSession).toHaveBeenCalledOnce();
        expect(activeRun(next as Next, h.repo)?.id).toBe(h.manifest.id);
        const context = sendMessage.mock.calls.at(-1);
        expect(context?.[0].content).toContain(h.manifest.id);
        expect(context?.[0].content).toContain(content.outcome);
        expect(
          sendMessage.mock.calls.every(
            (call) => call[1]?.triggerTurn === false,
          ),
        ).toBe(true);
        expect(h.sendMessage).not.toHaveBeenCalled();
        expect(h.entries).toHaveLength(1);
        expect(start).not.toHaveBeenCalled();
        if (persisted) {
          expect(fs.existsSync(source)).toBe(false);
          const restored = {
            ...h.ctx,
            sessionManager: SessionManager.open(selectedFile),
          };
          expect(activeRun(restored, h.repo)?.id).toBe(h.manifest.id);
          expect(fs.readFileSync(selectedFile, "utf8")).toContain(
            "Previous conversation",
          );
        }
      } finally {
        await h.stop();
      }
    },
  );
  it("keeps the old selection and conversation when the worktree switch is cancelled", async () => {
    const h = await harness();
    retainBase(h);
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(h.bare.root, "agent"));
    selectRun(h.pi, h.repo, null);
    let prepared = "";
    const switchSession = vi.fn<ExtensionCommandContext["switchSession"]>(
      async (file) => {
        prepared = file;
        return { cancelled: true };
      },
    );
    Object.assign(h.ctx, { switchSession });
    try {
      await h.orca("list");
      expect(switchSession).toHaveBeenCalledOnce();
      expect(fs.existsSync(prepared)).toBe(false);
      expect(activeRun(h.ctx, h.repo)).toBeUndefined();
      expect(h.entries).toHaveLength(1);
      expect(h.sendMessage).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("selects locally when already in the run's worktree", async () => {
    const h = await harness();
    const cwd = retainBase(h);
    const switchSession = vi.fn();
    Object.assign(h.ctx, { cwd, switchSession });
    try {
      await h.orca("list");
      expect(switchSession).not.toHaveBeenCalled();
      expect(activeRun(h.ctx, h.repo)?.id).toBe(h.manifest.id);
      expect(h.sendMessage).toHaveBeenCalledOnce();
    } finally {
      await h.stop();
    }
  });
  it.each(["removed", "changed-commit", "changed-branch"])(
    "preserves context if the recorded worktree is %s",
    async (change) => {
      const h = await harness();
      const cwd = retainBase(h);
      if (change === "removed")
        git(h.repo.commonDir, "worktree", "remove", cwd);
      else if (change === "changed-commit")
        git(cwd, "checkout", "--detach", "feature/x");
      else git(cwd, "checkout", "-b", "different-work");
      const switchSession = vi.fn();
      Object.assign(h.ctx, { switchSession });
      try {
        await expect(h.orca("list")).rejects.toThrow(
          change === "removed"
            ? "missing or unregistered"
            : "branch or commit changed",
        );
        expect(switchSession).not.toHaveBeenCalled();
        expect(activeRun(h.ctx, h.repo)).toBeUndefined();
        expect(h.sendMessage).not.toHaveBeenCalled();
      } finally {
        await h.stop();
      }
    },
  );
  it("rechecks archival while the picker is open and explains an empty list", async () => {
    const h = await harness();
    try {
      h.ctx.ui.custom = approvalUI((component) => {
        archiveRun(h.manifest);
        setImmediate(() => component.handleInput?.("\r"));
      });
      await h.orca("list");
      expect(activeRun(h.ctx, h.repo)).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("no longer available"),
        "info",
      );
      await h.orca("list");
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("/orca new <description>"),
        "info",
      );
    } finally {
      await h.stop();
    }
  });
  it("archives only after confirmation and clears the selection", async () => {
    const h = await harness();
    try {
      selectRun(h.pi, h.repo, h.manifest.id);
      h.ctx.ui.custom = approvalUI((component) =>
        component.handleInput?.("\r"),
      );
      await h.orca("archive");
      expect(archived(h.manifest)).toBe(false);
      h.ctx.ui.custom = approvalUI();
      await h.orca("archive");
      expect(archived(h.manifest)).toBe(true);
      expect(activeRun(h.ctx, h.repo)).toBeUndefined();
      expect(
        fs.existsSync(path.join(h.manifest.directory, "manifest.json")),
      ).toBe(true);
    } finally {
      await h.stop();
    }
  });
  it("retries only the selected escalation with unchanged settings and rejects unsupported outcomes", async () => {
    const h = await harness();
    const start = stubStart();
    try {
      await h.orca("retry");
      expect(start).not.toHaveBeenCalled();
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("/orca list"),
        "info",
      );
      selectRun(h.pi, h.repo, h.manifest.id);
      await h.orca("retry");
      expect(start).not.toHaveBeenCalled();
      pending(h);
      await h.orca("retry");
      expect(start).not.toHaveBeenCalled();
      expect(h.sendMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("propose concrete solutions"),
        }),
        { triggerTurn: true, deliverAs: "followUp" },
      );
      expect(
        data(await h.call("orca_context", {})).activeRun.resolutions[0],
      ).toMatchObject({ id: "spec-0", context: { spec: spec() } });
      start.mockClear();
      event(h.manifest.directory, "phase", { phase: "Verification" });
      event(h.manifest.directory, "terminal", {
        status: "blocked",
        commit: h.manifest.baseCommit,
        report: "report.md",
      });
      await h.orca("retry");
      expect(start).not.toHaveBeenCalled();
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("unsupported"),
        "info",
      );
    } finally {
      await h.stop();
    }
  });
  it.each(["research", "audit"] as const)(
    "runs %s for the exact blocker and restores findings without authorizing retry",
    async (kind) => {
      const findings = {
        explanation: "Discovery is incomplete",
        evidence: ["R1"],
        solutions: [
          { correction: "Persist roots", tradeoffs: "More durable state" },
        ],
        recommendation: "Persist roots",
        unknowns: [],
      };
      const agent = vi.fn<StageRunner>(async () => findings as never);
      const h = await harness(agent as StageRunner);
      vi.spyOn(runtime, "validateModels").mockResolvedValue();
      const start = stubStart();
      try {
        selectRun(h.pi, h.repo, h.manifest.id);
        const request = pending(h);
        const params = {
          runId: h.manifest.id,
          requestId: request.id,
          requestDigest: request.requestDigest,
          kind,
          question: "How can we preserve R1?",
        };
        await expect(
          h.call("orca_investigate", { ...params, runId: "other" }),
        ).rejects.toThrow("not active");
        await expect(
          h.call("orca_investigate", { ...params, requestDigest: "stale" }),
        ).rejects.toThrow("stale");
        expect(agent).not.toHaveBeenCalled();
        const output = data(await h.call("orca_investigate", params));
        expect(output).toMatchObject({
          status: "completed",
          findings,
          commit: h.manifest.baseCommit,
        });
        expect(agent).toHaveBeenCalledOnce();
        expect(agent.mock.calls[0][0]).toMatchObject({
          stage: kind === "audit" ? "reconcile" : "research",
          options: {
            ...h.manifest.options.models[
              kind === "audit" ? "reconcile" : "research"
            ],
            tools: ["read", "grep", "find", "ls"],
            noExtensions: true,
          },
        });
        expect(fs.existsSync(output.cwd)).toBe(false);
        expect(fs.existsSync(path.join(h.manifest.directory, "owner"))).toBe(
          false,
        );
        expect(
          fs.existsSync(
            path.join(h.manifest.directory, "resolutions/spec-0.response.json"),
          ),
        ).toBe(false);
        await h.start();
        expect(
          data(await h.call("orca_context", {})).activeRun.resolutions[0]
            .investigations,
        ).toEqual([output]);
        expect(start).not.toHaveBeenCalled();
      } finally {
        await h.stop();
      }
    },
  );

  it("records investigation failures and leaves the blocker pending", async () => {
    const h = await harness(async () => {
      throw new Error("Research unavailable");
    });
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    try {
      selectRun(h.pi, h.repo, h.manifest.id);
      const request = pending(h);
      const output = data(
        await h.call("orca_investigate", {
          runId: h.manifest.id,
          requestId: request.id,
          requestDigest: request.requestDigest,
          kind: "research",
          question: "Inspect R1",
        }),
      );
      expect(output).toMatchObject({
        status: "failed",
        error: expect.stringContaining("Research unavailable"),
      });
      expect(fs.existsSync(path.join(h.manifest.directory, "owner"))).toBe(
        false,
      );
      expect(pendingResolutions(h.manifest)[0].investigations).toEqual([
        output,
      ]);
    } finally {
      await h.stop();
    }
  });

  it.each(["cancel", "shutdown"] as const)(
    "drains investigation on %s without answering the blocker",
    async (action) => {
      let entered = false;
      const h = await harness(async () => {
        const scope = currentExecutionScope();
        if (!scope) throw new Error("Missing execution scope");
        entered = true;
        return new Promise((_resolve, reject) =>
          scope.signal.addEventListener(
            "abort",
            () => reject(new Error("Investigation cancelled")),
            { once: true },
          ),
        );
      });
      vi.spyOn(runtime, "validateModels").mockResolvedValue();
      try {
        selectRun(h.pi, h.repo, h.manifest.id);
        const request = pending(h);
        const investigation = h.call("orca_investigate", {
          runId: h.manifest.id,
          requestId: request.id,
          requestDigest: request.requestDigest,
          kind: "audit",
          question: "Inspect R1",
        });
        const aborted = expect(investigation).rejects.toThrow("aborted");
        await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
        await expect(
          h.call("orca_resolve", {
            runId: h.manifest.id,
            requestId: request.id,
            requestDigest: request.requestDigest,
            resolution: "Persist roots",
          }),
        ).rejects.toThrow("ownership exists");
        if (action === "shutdown") await h.stop();
        else
          await h.call("orca_run", { runId: h.manifest.id, action: "cancel" });
        await aborted;
        expect(fs.existsSync(path.join(h.manifest.directory, "owner"))).toBe(
          false,
        );
        expect(
          fs.existsSync(
            path.join(h.manifest.directory, "resolutions/spec-0.response.json"),
          ),
        ).toBe(false);
        expect(pendingResolutions(h.manifest)[0].investigations).toMatchObject([
          { status: "failed", error: expect.stringContaining("cancelled") },
        ]);
        expect(
          data(
            await h.call("orca_run", {
              runId: h.manifest.id,
              action: "status",
            }),
          ).run.cancellation,
        ).toBe("drained");
      } finally {
        await h.stop();
      }
    },
    10000,
  );

  it("opens new blockers in chat after drain and resumes through the conversational resolution tool", async () => {
    let generated = 0;
    let reviewed = 0;
    const h = await harness(
      fakeAgent(spec(), async (request) => {
        const context = JSON.parse(request.prompt).context;
        if (request.stage === "spec") generated++;
        if (request.stage === "reconcile" && !context.plans && ++reviewed === 1)
          return { coverage: [], blockers: ["Clarify durable discovery"] };
      }),
    );
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    const starts = vi.spyOn(OrcaController.prototype, "start");
    h.ctx.ui.input = vi.fn();
    h.ctx.ui.custom = vi.fn();
    try {
      selectRun(h.pi, h.repo, h.manifest.id);
      await h.call("orca_run", { runId: h.manifest.id, action: "continue" });
      await starts.mock.results[0].value.done;
      expect(generated).toBe(1);
      expect(h.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Clarify durable discovery"),
        }),
        { triggerTurn: true, deliverAs: "followUp" },
      );
      expect(fs.existsSync(path.join(h.manifest.directory, "owner"))).toBe(
        false,
      );
      const request = pendingResolutions(h.manifest)[0];
      const params = {
        runId: h.manifest.id,
        requestId: request.id,
        requestDigest: request.requestDigest,
        resolution: "Record all storage roots durably",
      };
      await expect(
        h.call("orca_resolve", { ...params, requestDigest: "stale" }),
      ).rejects.toThrow("stale");
      expect(generated).toBe(1);
      expect(fs.existsSync(path.join(h.manifest.directory, "owner"))).toBe(
        false,
      );
      await h.call("orca_resolve", params);
      const resumed = starts.mock.results.at(-1)?.value;
      await resumed.done;
      expect(await resumed.handle.wait()).toMatchObject({
        status: "completed",
        value: { status: "complete" },
      });
      expect(generated).toBe(2);
      expect(reviewed).toBe(2);
      await expect(h.call("orca_resolve", params)).rejects.toThrow(
        "No eligible",
      );
      expect(h.ctx.ui.custom).not.toHaveBeenCalled();
      expect(h.ctx.ui.input).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  }, 30000);

  it("preserves ownership, cancellation and explicit continuation actions", async () => {
    const h = await harness();
    const owner = acquireOwnership(path.join(h.manifest.directory, "owner"));
    try {
      selectRun(h.pi, h.repo, h.manifest.id);
      pending(h);
      await h.orca("retry");
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("ownership exists"),
        "error",
      );
      await expect(
        h.call("orca_run", { runId: h.manifest.id, action: "continue" }),
      ).rejects.toThrow("ownership exists");
      expect(
        data(
          await h.call("orca_run", { runId: h.manifest.id, action: "status" }),
        ).run.owned,
      ).toBe(true);
      expect(
        data(
          await h.call("orca_run", { runId: h.manifest.id, action: "cancel" }),
        ).message,
      ).toContain("Cancellation requested");
      expect(fs.existsSync(owner.directory)).toBe(true);
    } finally {
      owner.release();
      await h.stop();
    }
  });
  it("refuses unavailable pinned reviewers without substitution", async () => {
    const h = await harness();
    try {
      const selected = options();
      selected.models.review = { model: "missing/reviewer", thinking: "high" };
      h.ctx.modelRegistry = {
        getAvailable: () => [{ provider: "fake", id: "model" }],
        getApiKeyAndHeaders: async () => ({ ok: true }),
      } as unknown as typeof h.ctx.modelRegistry;
      await expect(
        runtime.validateModels(h.ctx, { options: selected }),
      ).rejects.toThrow("Unavailable pinned review model");
    } finally {
      await h.stop();
    }
  });
});
