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
import {
  acquireOwnership,
  currentExecutionScope,
  STALE_MS,
} from "../../../src/core/execution/api.ts";
import type { CommandDefinition } from "../../../src/core/modal/api.ts";
import { addWorktree } from "../../../src/core/worktree/api.ts";
import { refreshWorktrees } from "../../../src/session/worktrees/api.ts";
import { stages } from "../../../src/workflows/orca/contracts.ts";
import {
  OrcaController,
  progress,
} from "../../../src/workflows/orca/controller.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import { loadPlan } from "../../../src/workflows/orca/objective-store.ts";
import { pendingResolutions } from "../../../src/workflows/orca/resolution.ts";
import * as runtime from "../../../src/workflows/orca/runtime.ts";
import {
  activeRun,
  clearSelection,
  currentPreparation,
  loadedObjective,
  runChoices,
  selectRun,
} from "../../../src/workflows/orca/selection.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import {
  archived,
  archiveRun,
  briefDigest,
  briefDir,
  briefs,
  dismissBroken,
  event,
  events,
  launchPreparation,
  loadPreparation,
  preparationDir,
  requestCancellation,
  runEntries,
  savePreparation,
  writeJson,
} from "../../../src/workflows/orca/store.ts";
import {
  deadPid,
  plantLegacyLock,
  plantLock,
} from "../../core/execution/fixture.ts";
import { git } from "../../core/worktree/fixture.ts";
import {
  answer,
  approvalUI,
  content,
  contextOf,
  decline,
  fakeAgent,
  fixture,
  healthyRuns,
  options,
  spec,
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
/** A start that registers a stand-in run as executing until `finish` is called. */
function stubExecuting() {
  let controller: OrcaController | undefined;
  const start = vi
    .spyOn(OrcaController.prototype, "start")
    .mockImplementation(function (this: OrcaController, _ctx, _repo, manifest) {
      controller = this;
      const run = {
        manifest,
        done: Promise.resolve(),
        cancel: () => this.active.delete(manifest.id),
      } as unknown as ReturnType<OrcaController["start"]>;
      this.active.set(manifest.id, run);
      return run;
    });
  return {
    start,
    finish: (id: string) => controller?.active.delete(id),
  };
}
function secondRun(h: Awaited<ReturnType<typeof harness>>) {
  const prep = savePreparation(h.repo, { ...content, title: "Second" });
  return launchPreparation(
    h.repo,
    prep.id,
    briefDigest(prep),
    { ...options(), slug: "second" },
    h.manifest.baseCommit,
  );
}
/** The preparation whose launch created run `id`. */
function launchedFrom(h: Awaited<ReturnType<typeof harness>>, id: string) {
  const root = path.join(h.repo.storage, "preparations");
  const found = fs
    .readdirSync(root)
    .find(
      (name) =>
        !name.endsWith(".lock") &&
        fs.existsSync(path.join(root, name, "launch.json")) &&
        JSON.parse(
          fs.readFileSync(path.join(root, name, "launch.json"), "utf8"),
        ).manifest.id === id,
    );
  if (!found) throw new Error(`No preparation launched ${id}`);
  return found;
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
  await h.orca("prepare", "A new idea");
  const prep = currentPreparation(h.repo);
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
  it("prints the usage for a bare /orca, help, an unknown verb, and stray arguments, and rejects a missing description", async () => {
    const h = await harness();
    const preparations = path.join(h.repo.storage, "preparations");
    const before = fs.readdirSync(preparations);
    try {
      await h.orca("prepare", "  \n ");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("prepare: needs a description"),
        "error",
      );
      expect(fs.readdirSync(preparations)).toEqual(before);
      expect(currentPreparation(h.repo)).toBeUndefined();
      await h.orca("new", "  \n ");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("new: needs an idea"),
        "error",
      );
      await h.orca("new", "--base");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("new: --base needs a ref"),
        "error",
      );
      await h.orca("");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("/orca new [--base <ref>] <idea>"),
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
        expect.stringMatching(
          /^Unknown verb "bogus"\. Verbs: new, open, plan, loop, run, stop, status, archive, init, doctor, config, prepare, list, retry, cancel, help/,
        ),
        "error",
      );
      await h.orca("list", "one two");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "list: takes at most a run id\n/orca list [id]  legacy run flow: pick a run (or take <id>) and load its context; a ✕ row offers dismissal or a lock takeover",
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
      const complete = h.commands.get("orca")?.getArgumentCompletions;
      if (!complete) throw new Error("No completion registered");
      expect((await complete(""))?.map((item) => item.value)).toEqual([
        "new",
        "open",
        "plan",
        "loop",
        "run",
        "stop",
        "status",
        "archive",
        "init",
        "doctor",
        "config",
        "prepare",
        "list",
        "retry",
        "cancel",
        "help",
      ]);
      expect((await complete("st"))?.map((item) => item.value)).toEqual([
        "stop",
        "status",
      ]);
      expect((await complete("sta"))?.map((item) => item.value)).toEqual([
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
  it("hands :orca the /orca verb table, help included, and dispatches through the session", async () => {
    const h = await harness();
    try {
      const table = modalCommand("orca").verbs?.();
      expect(table?.names).toEqual([
        "new",
        "open",
        "plan",
        "loop",
        "run",
        "stop",
        "status",
        "archive",
        "init",
        "doctor",
        "config",
        "prepare",
        "list",
        "retry",
        "cancel",
        "help",
      ]);
      expect(table?.leadingArgument).toBeUndefined();
      modalCommand("orca").execute("status", h.ctx);
      expect(h.sendUserMessage).toHaveBeenCalledExactlyOnceWith(
        "/orca status",
        { expandPromptTemplates: true },
      );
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
      const prep = await prepare(h);
      expect(prep.research?.status).toBe("completed");
      expect(prep.research?.detail).toContain("Design choice");
      expect(agent).toHaveBeenCalledOnce();
      expect(agent.mock.calls[0][0].options).toMatchObject({
        model: "fake/model",
        thinking: "high",
      });
      // The context message /orca new sends carries the same table.
      expect(h.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        '"modelFallbacks": []',
      );
      // With nothing configured and no session model, research inherits:
      // the spawn names no model or thinking at all.
      fs.rmSync(path.join(h.repo.root, ".orca", "configs", "orca.json"));
      Object.assign(h.ctx, { model: undefined, thinkingLevel: undefined });
      await h.orca("prepare", "Another idea");
      const next = currentPreparation(h.repo);
      await h.call("orca_research", { preparationId: next?.id });
      expect(agent.mock.calls[1][0].options).not.toHaveProperty("model");
      expect(agent.mock.calls[1][0].options).not.toHaveProperty("thinking");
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
      await h.orca("prepare", "A new idea");
      const prep = currentPreparation(h.repo);
      if (!prep) throw new Error("No preparation");
      await h.call("orca_research", { preparationId: prep.id });
      expect(loadPreparation(h.repo, prep.id).research?.commit).toBe(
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
  it("reports the active run's status without writing anything", async () => {
    const h = await harness();
    try {
      await h.orca("status");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objective loaded. Load one with /orca open, or start one with /orca new <idea>.",
        "info",
      );
      selectRun(h.repo, h.manifest.id);
      await h.orca("status");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("■ interrupted · setup"),
        "info",
      );
      pending(h);
      await h.orca("status");
      const said = String(
        (h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
      );
      expect(said).toContain(content.title);
      expect(said).toContain("! needs input · setup");
      expect(said).toContain("R1: Missing coverage");
      expect(said).toContain("spec-0 · spec · 0 investigations saved");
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
      selectRun(h.repo, h.manifest.id);
      await h.orca("prepare", " same idea ");
      const first = currentPreparation(h.repo);
      await h.orca("prepare", "same idea");
      const second = currentPreparation(h.repo);
      expect(first?.id).not.toBe(second?.id);
      expect(second?.content.title).toBe("same idea");
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      expect(healthyRuns(h.repo)).toHaveLength(1);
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
      ).rejects.toThrow("not selected in this session");
    } finally {
      await h.stop();
    }
  });
  // Success is covered wherever a test prepares; failure must still persist.
  it("records failed isolated research and returns it again without rerunning", async () => {
    const agent = vi.fn<StageRunner>(async (request) => {
      expect(request.options.tools).toEqual(["read", "grep", "find", "ls"]);
      expect(request.options.noExtensions).toBe(true);
      expect(request.options.cwd).not.toContain("/main");
      throw new Error("Unavailable research");
    });
    const h = await harness(agent as StageRunner);
    try {
      const prep = await prepare(h);
      expect(prep.research?.status).toBe("failed");
      expect(prep.research?.commit).toMatch(/^[a-f0-9]{40}$/);
      expect(prep.research?.detail).toContain("Research unavailable");
      expect(prep.approval).toBeUndefined();
      expect(briefs(h.repo)).toHaveLength(1);
      expect(healthyRuns(h.repo)).toHaveLength(1);
      const again = data(
        await h.call("orca_research", { preparationId: prep.id }),
      );
      expect(again.research).toBe(prep.research?.detail);
      expect(agent).toHaveBeenCalledOnce();
      expect(fs.existsSync(path.join(h.bare.main, ".pi"))).toBe(false);
    } finally {
      await h.stop();
    }
  });
  it("declines launch without publishing a brief or run", async () => {
    const h = await harness();
    const start = stubStart();
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    try {
      const prep = await prepare(h);
      h.ctx.ui.select = decline;
      const output = await h.call("orca_launch", {
        preparationId: prep.id,
        revision: prep.revision,
        options: options(),
      });
      expect(data(output).status).toBe("preparation");
      expect(briefs(h.repo)).toHaveLength(1);
      expect(healthyRuns(h.repo)).toHaveLength(1);
      expect(currentPreparation(h.repo)?.id).toBe(prep.id);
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
  it("prefills the launch's checks from .orca/checks.json and says so in the dialog", async () => {
    const h = await harness();
    const start = stubStart();
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    try {
      expect(data(await h.call("orca_context", {})).defaults).toMatchObject({
        checks: null,
        finalChecks: null,
      });
      fs.mkdirSync(path.join(h.repo.root, ".orca"), { recursive: true });
      fs.writeFileSync(
        path.join(h.repo.root, ".orca", "checks.json"),
        JSON.stringify({
          provenance: { derivedAt: "2026-11-06T00:00:00.000Z", sources: {} },
          checks: [
            { id: "diff", run: "git diff --check", timeout: 10, gate: "phase" },
            { id: "status", run: "git status", timeout: 20, gate: "final" },
          ],
        }),
      );
      const defaults = data(await h.call("orca_context", {})).defaults;
      expect(defaults.checks).toEqual([
        {
          id: "diff",
          command: "bash",
          args: ["-c", "git diff --check"],
          timeout: 10000,
        },
      ]);
      expect(defaults.finalChecks).toEqual([
        {
          id: "status",
          command: "bash",
          args: ["-c", "git status"],
          timeout: 20000,
        },
      ]);
      const prep = await prepare(h);
      h.ctx.ui.select = decline;
      await h.call("orca_launch", {
        preparationId: prep.id,
        revision: prep.revision,
        options: {
          ...options(),
          checks: defaults.checks,
          finalChecks: defaults.finalChecks,
        },
      });
      const shown = h.appendEntry.mock.calls
        .filter(([type]) => type === "orca:document")
        .map(([, data]) => (data as { summary: string }).summary)
        .join("\n");
      expect(shown).toContain(
        "**Checks:** 1 check, 1 final check (from .orca/checks.json)",
      );
      expect(shown).toContain("Checks: current (2 checks (1 final))");
      expect(start).not.toHaveBeenCalled();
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
      const confirm = vi.spyOn(h.ctx.ui, "select");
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
      expect(healthyRuns(h.repo)).toHaveLength(1);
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
      h.ctx.ui.select = answer((_title, labels) => {
        savePreparation(h.repo, { ...content, title: "Changed" }, prep);
        return labels[0];
      });
      await expect(
        h.call("orca_launch", {
          preparationId: prep.id,
          revision: prep.revision,
          options: options(),
        }),
      ).rejects.toThrow("revision changed");
      expect(start).not.toHaveBeenCalled();
      expect(healthyRuns(h.repo)).toHaveLength(1);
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
        let shown = "";
        h.ctx.ui.select = answer((_title, labels) => {
          shown = h.appendEntry.mock.calls
            .filter(([type]) => type === "orca:document")
            .map(([, data]) => (data as { summary: string }).summary)
            .join("\n");
          return labels[0];
        });
        const confirm = vi.spyOn(h.ctx.ui, "select");
        const params = {
          preparationId: prep.id,
          revision: prep.revision,
          options: options(),
        };
        const launched = data(await h.call("orca_launch", params));
        expect(launched.status).toBe(success ? "started" : "created");
        // A missing .orca/setup or .orca/checks.json warns in the summary but does not block.
        expect(shown).toContain(
          "! Provisioning: absent — worktrees get tracked files only · Checks: absent — no .orca/checks.json to gate on. Run /orca doctor.",
        );
        const active = activeRun(h.repo);
        expect(active?.id).toBe(launched.runId);
        expect(active?.id).not.toBe(prep.id);
        expect(active?.brief.id).not.toBe(prep.id);
        expect(active?.brief.approval).toBeDefined();
        expect(healthyRuns(h.repo)).toHaveLength(2);
        expect(briefs(h.repo)).toHaveLength(2);
        expect(currentPreparation(h.repo)).toBeUndefined();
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
  it("launch starts the approved run in place", async () => {
    let reached: () => void = () => {};
    const childWork = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const agent = vi.fn<StageRunner>(async (request) => {
      if (request.options.storageRoot?.includes("/preparations/"))
        return research(request) as never;
      // The first child stage is the evidence; the rest of the run is not.
      reached();
      return new Promise<never>((_resolve, reject) =>
        currentExecutionScope()?.signal.addEventListener(
          "abort",
          () => reject(new Error("cancelled")),
          { once: true },
        ),
      );
    });
    const h = await harness(agent as StageRunner);
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    const starts = vi.spyOn(OrcaController.prototype, "start");
    const switchSession = vi.fn();
    Object.assign(h.ctx, { switchSession });
    const cwd = h.ctx.cwd;
    try {
      const prep = await prepare(h);
      const launched = data(
        await h.call("orca_launch", {
          preparationId: prep.id,
          revision: prep.revision,
          options: options(),
        }),
      );
      expect(launched.status).toBe("started");
      await childWork;
      expect(switchSession).not.toHaveBeenCalled();
      expect(h.sendUserMessage).not.toHaveBeenCalled();
      expect(starts).toHaveBeenCalledOnce();
      expect(starts.mock.calls[0]).toHaveLength(3);
      expect(h.ctx.cwd).toBe(cwd);
      expect(activeRun(h.repo)?.id).toBe(launched.runId);
      expect(currentPreparation(h.repo)).toBeUndefined();
      const running = starts.mock.results[0]?.value as ReturnType<
        OrcaController["start"]
      >;
      requestCancellation(running.manifest);
      await running.done;
      expect(
        events(running.manifest.directory).filter(
          (e) => e.type === "retained-worktree",
        ),
      ).toHaveLength(1);
    } finally {
      await h.stop();
    }
  }, 30000);
  it("speaks as Orca in the chat: a chip on its context lines and tool titles", async () => {
    const h = await harness();
    // Only the chip is drawn visibly, so the rows read as plain text.
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      inverse: (text: string) => `[${text}]`,
      colors: { modeOrca: "" },
    } as unknown as Theme;
    try {
      await h.orca("prepare", "Add retry backoff");
      const message = h.sendMessage.mock.calls.at(-1)?.[0];
      const render = vi
        .mocked(h.pi.registerMessageRenderer)
        .mock.calls.find(([type]) => type === "orca:context")?.[1] as
        | MessageRenderer
        | undefined;
      const rows = (expanded: boolean) =>
        render?.(message, { expanded, outputPad: 1 }, theme)?.render(200);
      expect(rows(false)).toEqual([" [ ORCA ] Interview started"]);
      expect(rows(true)).toEqual([
        " [ ORCA ] Interview started",
        "          New preparation: research this idea, then interview in this conversation.",
      ]);
      expect(
        h.tools
          .get("orca_launch")
          ?.renderCall?.({} as never, theme, {} as never)
          .render(80),
      ).toEqual(["[ ORCA ] Launch Orca run"]);
    } finally {
      await h.stop();
    }
  });
  it("selects by picker or by id without starting, and Escape or a stale id preserves context", async () => {
    const h = await harness();
    const start = stubStart();
    const selected = () => {
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      expect(h.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        content.outcome,
      );
      expect(h.sendMessage.mock.calls.at(-1)?.[1].triggerTurn).toBe(false);
      expect(start).not.toHaveBeenCalled();
    };
    try {
      h.ctx.ui.custom = approvalUI((component) =>
        component.handleInput?.("\x1b"),
      );
      await h.orca("list");
      expect(activeRun(h.repo)).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();
      h.ctx.ui.custom = approvalUI((component) =>
        setImmediate(() => component.handleInput?.("\r")),
      );
      await h.orca("list");
      selected();
      // By id, the picker never opens.
      selectRun(h.repo, null);
      const picker = vi.fn();
      h.ctx.ui.custom = picker as unknown as ExtensionContext["ui"]["custom"];
      await h.orca("list", h.manifest.id);
      selected();
      const sent = h.sendMessage.mock.calls.length;
      await h.orca("list", "run-nope");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("no longer available"),
        "info",
      );
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      expect(h.sendMessage).toHaveBeenCalledTimes(sent);
      selectRun(h.repo, null);
      archiveRun(h.manifest);
      await h.orca("list", h.manifest.id);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("no longer available"),
        "info",
      );
      expect(activeRun(h.repo)).toBeUndefined();
      expect(picker).not.toHaveBeenCalled();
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
        await h.orca("prepare", "An idea");
        expect(currentPreparation(h.repo)).toBeDefined();
        h.sendMessage.mockClear();
        await h.start(reason);
        expect(activeRun(h.repo)).toBeUndefined();
        expect(currentPreparation(h.repo)).toBeUndefined();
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
  it("keeps the footer, /orca list and orca_context working beside a broken run", async () => {
    const h = await harness();
    const start = stubStart();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const second = secondRun(h);
      await h.start();
      selectRun(h.repo, second.id);
      fs.writeFileSync(path.join(second.directory, "metadata.json"), "{");
      vi.advanceTimersByTime(3000);
      expect(h.ctx.ui.setStatus).not.toHaveBeenCalledWith(
        "orca",
        "! orca state unavailable",
      );
      // The selected run is broken: no active run, and the snapshot says why.
      const context = data(await h.call("orca_context", {}));
      expect(context.activeRun).toBeNull();
      expect(context.problem).toContain("metadata.json");
      // Picking its row offers dismissal instead of selecting it; decline.
      const picker = approvalUI((component) =>
        setImmediate(() => {
          component.handleInput?.("j");
          component.handleInput?.("\r");
        }),
      );
      const select = vi.fn(decline);
      h.ctx.ui.custom = picker;
      h.ctx.ui.select = select;
      await h.orca("list");
      expect(select).toHaveBeenCalledOnce();
      expect(fs.existsSync(second.directory)).toBe(true);
      expect(activeRun(h.repo)).toBeUndefined();
      // A held lock makes the same row only explain itself.
      plantLock(path.join(second.directory, "owner"), {}, 0);
      await h.orca("list", `broken:${second.id}`);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("metadata.json"),
        "warning",
      );
      await h.orca("list", second.id);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Second cannot be read"),
        "warning",
      );
      expect(activeRun(h.repo)).toBeUndefined();
      // The healthy run is still selectable.
      await h.orca("list", h.manifest.id);
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      expect(start).not.toHaveBeenCalled();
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
  it("keeps Usage in report.md through orca_run status and carries it in orca_context", async () => {
    const h = await harness();
    try {
      const agents = path.join(h.manifest.directory, "agents");
      fs.mkdirSync(agents, { recursive: true });
      fs.writeFileSync(
        path.join(agents, "a.json"),
        JSON.stringify({
          id: "a",
          name: "orca-verify",
          description: "",
          pid: null,
          model: null,
          cwd: "/",
          status: "failed",
          startedAt: "2026-09-29T00:00:00.000Z",
          usage: {
            input: 5,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0.5,
          },
        }),
      );
      writeJson(path.join(h.manifest.directory, "report.json"), {
        version: 1,
        runId: h.manifest.id,
        status: "blocked",
        commit: h.manifest.baseCommit,
        branch: h.manifest.targetRef,
        branchVerified: false,
        coverage: [],
        items: [],
        blockers: [],
        retained: [],
        evidence: h.manifest.directory,
        findings: [],
        deviations: [],
        cleanupErrors: [],
        usage: "unavailable",
      });
      selectRun(h.repo, h.manifest.id);
      await h.call("orca_run", { runId: h.manifest.id, action: "status" });
      const markdown = fs.readFileSync(
        path.join(h.manifest.directory, "report.md"),
        "utf8",
      );
      expect(markdown).toContain("## Usage");
      expect(markdown).toContain("| verify | 0 in");
      expect(markdown).toContain("$0.5000 | 1 |");
      const context = data(await h.call("orca_context", {}));
      expect(context.activeRun.usage.total.cost).toBe(0.5);
      expect(context.activeRun.usage.byAgent["orca-verify"].attempts).toBe(1);
    } finally {
      await h.stop();
    }
  });
  it("dismisses a broken run's preparation, brief and run only after confirmation, and refuses an owned one", async () => {
    const h = await harness();
    try {
      const second = secondRun(h);
      const preparation = path.join(
        h.repo.storage,
        "preparations",
        launchedFrom(h, second.id),
      );
      fs.writeFileSync(path.join(second.directory, "metadata.json"), "{");
      const lock = path.join(second.directory, "owner");
      fs.mkdirSync(lock);
      await h.orca("list", `broken:${second.id}`);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("A lock exists for it"),
        "warning",
      );
      expect(() => dismissBroken(h.repo, second.id)).toThrow("owned");
      fs.rmdirSync(lock);
      // Declining moves nothing.
      h.ctx.ui.select = decline;
      await h.orca("list", `broken:${second.id}`);
      expect(fs.existsSync(second.directory)).toBe(true);
      h.ctx.ui.select = answer();
      await h.orca("list", `broken:${second.id}`);
      const target = path.join(h.repo.storage, "broken", second.id);
      for (const moved of [
        preparation,
        briefDir(h.repo, second.brief.id),
        second.directory,
      ]) {
        expect(fs.existsSync(moved)).toBe(false);
        expect(fs.existsSync(path.join(target, path.basename(moved)))).toBe(
          true,
        );
      }
      expect(fs.existsSync(path.join(target, second.id, "owner"))).toBe(false);
      expect(fs.existsSync(`${preparation}.lock`)).toBe(false);
      expect(runEntries(h.repo).map((entry) => entry.kind)).toEqual(["run"]);
      expect(healthyRuns(h.repo).map((m) => m.id)).toEqual([h.manifest.id]);
    } finally {
      await h.stop();
    }
  });
  it("dismisses only the preparation of a corrupt launch whose run is healthy", async () => {
    const h = await harness();
    try {
      const second = secondRun(h);
      const preparation = path.join(
        h.repo.storage,
        "preparations",
        launchedFrom(h, second.id),
      );
      const launch = path.join(preparation, "launch.json");
      fs.writeFileSync(
        launch,
        JSON.stringify({
          ...JSON.parse(fs.readFileSync(launch, "utf8")),
          preparationDigest: "changed",
        }),
      );
      const broken = runEntries(h.repo).find((e) => e.kind === "broken");
      expect(broken).toMatchObject({
        key: `preparation:${path.basename(preparation)}`,
        paths: [preparation],
      });
      dismissBroken(h.repo, `preparation:${path.basename(preparation)}`);
      expect(fs.existsSync(preparation)).toBe(false);
      expect(
        healthyRuns(h.repo)
          .map((m) => m.id)
          .sort(),
      ).toEqual([h.manifest.id, second.id].sort());
      expect(runEntries(h.repo).every((e) => e.kind === "run")).toBe(true);
    } finally {
      await h.stop();
    }
  });
  it("hides an interrupted dismissal and completes it when dismissed again", async () => {
    const h = await harness();
    try {
      const second = secondRun(h);
      fs.appendFileSync(path.join(second.directory, "events.jsonl"), "{\n");
      const broken = runEntries(h.repo).find((e) => e.kind === "broken");
      if (broken?.kind !== "broken") throw new Error("not broken");
      expect(broken.paths).toHaveLength(3);
      // A crash after the intent and the first move.
      const target = path.join(h.repo.storage, "broken", second.id);
      writeJson(path.join(target, "dismissal.json"), {
        key: second.id,
        paths: broken.paths,
        at: new Date().toISOString(),
      });
      const first = broken.paths[0] as string;
      fs.renameSync(first, path.join(target, path.basename(first)));
      expect(runEntries(h.repo).map((entry) => entry.kind)).toEqual(["run"]);
      dismissBroken(h.repo, second.id);
      for (const moved of broken.paths) {
        expect(fs.existsSync(moved)).toBe(false);
        expect(fs.existsSync(path.join(target, path.basename(moved)))).toBe(
          true,
        );
      }
      expect(runEntries(h.repo).map((entry) => entry.kind)).toEqual(["run"]);
    } finally {
      await h.stop();
    }
  });
  it("/orca list selects in place from any worktree, including one whose base worktree is missing", async () => {
    const h = await harness();
    const start = stubStart();
    const base = retainBase(h);
    const switchSession = vi.fn();
    Object.assign(h.ctx, { switchSession });
    try {
      for (const cwd of [h.bare.main, h.bare.feature, base]) {
        Object.assign(h.ctx, { cwd });
        selectRun(h.repo, null);
        await h.orca("list", h.manifest.id);
        expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      }
      git(h.repo.commonDir, "worktree", "remove", base);
      Object.assign(h.ctx, { cwd: h.bare.main });
      selectRun(h.repo, null);
      await h.orca("list", h.manifest.id);
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      expect(h.sendMessage).toHaveBeenCalledTimes(4);
      expect(h.sendMessage.mock.calls.at(-1)?.[0].content).toContain(
        content.outcome,
      );
      expect(switchSession).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("/orca list waits for idle before selecting", async () => {
    const h = await harness();
    let idle: () => void = () => {};
    const waited = new Promise<void>((resolve) => {
      idle = resolve;
    });
    let waiting = false;
    Object.assign(h.ctx, {
      waitForIdle: vi.fn(async () => {
        waiting = true;
        await waited;
      }),
    });
    try {
      const listed = h.orca("list", h.manifest.id);
      await vi.waitFor(() => expect(waiting).toBe(true));
      expect(activeRun(h.repo)).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();
      idle();
      await listed;
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      expect(h.sendMessage).toHaveBeenCalledOnce();
    } finally {
      await h.stop();
    }
  });
  it("rechecks archival while the picker is open and explains an empty list", async () => {
    const h = await harness();
    try {
      h.ctx.ui.custom = approvalUI((component) => {
        archiveRun(h.manifest);
        setImmediate(() => component.handleInput?.("\r"));
      });
      await h.orca("list");
      expect(activeRun(h.repo)).toBeUndefined();
      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("no longer available"),
        "info",
      );
      await h.orca("list");
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("/orca prepare <description>"),
        "info",
      );
    } finally {
      await h.stop();
    }
  });
  it("archives only after confirmation and clears the selection", async () => {
    const h = await harness();
    try {
      selectRun(h.repo, h.manifest.id);
      // A plain question: no document, and a decline leaves nothing behind.
      const confirm = vi.fn(async () => false);
      h.ctx.ui.confirm = confirm;
      await h.orca("archive");
      expect(archived(h.manifest)).toBe(false);
      expect(confirm).toHaveBeenCalledWith(
        `Archive Orca run ${content.title}?`,
        expect.stringContaining("retained"),
      );
      expect(h.appendEntry).not.toHaveBeenCalled();
      h.ctx.ui.confirm = async () => true;
      await h.orca("archive");
      expect(archived(h.manifest)).toBe(true);
      expect(activeRun(h.repo)).toBeUndefined();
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
      selectRun(h.repo, h.manifest.id);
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
        selectRun(h.repo, h.manifest.id);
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
        // Findings are durable; only the selection needs redoing.
        await h.start();
        await h.orca("list", h.manifest.id);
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
      selectRun(h.repo, h.manifest.id);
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
        selectRun(h.repo, h.manifest.id);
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
        ).rejects.toThrow("is held");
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
        const context = contextOf(request);
        // Review rejects, and the automatic revision drops a requirement:
        // only that invalid final revision reaches the human.
        if (request.stage === "spec" && ++generated === 2) {
          const invalid = spec();
          invalid.items.pop();
          invalid.requirements.pop();
          return invalid;
        }
        if (request.stage === "reconcile" && !context.plans && ++reviewed === 1)
          return { coverage: [], blockers: ["Clarify durable discovery"] };
      }),
    );
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    const starts = vi.spyOn(OrcaController.prototype, "start");
    h.ctx.ui.input = vi.fn();
    h.ctx.ui.custom = vi.fn();
    h.ctx.ui.select = vi.fn();
    try {
      selectRun(h.repo, h.manifest.id);
      await h.call("orca_run", { runId: h.manifest.id, action: "continue" });
      await starts.mock.results[0].value.done;
      expect(generated).toBe(2);
      expect(h.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Omitted approved requirement"),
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
      expect(generated).toBe(2);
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
      expect(generated).toBe(3);
      expect(reviewed).toBe(2);
      await expect(h.call("orca_resolve", params)).rejects.toThrow(
        "No eligible",
      );
      expect(h.ctx.ui.custom).not.toHaveBeenCalled();
      expect(h.ctx.ui.select).not.toHaveBeenCalled();
      expect(h.ctx.ui.input).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  }, 30000);

  it("continues a crashed run by taking over its owner, reservation and lineage", async () => {
    let blocked = true;
    const h = await harness(
      fakeAgent(spec(), async (request) => {
        if (request.stage !== "spec" || !blocked) return undefined;
        blocked = false;
        const scope = currentExecutionScope();
        return new Promise((_resolve, reject) =>
          scope?.signal.addEventListener(
            "abort",
            () => reject(new Error("cancelled")),
            { once: true },
          ),
        );
      }),
    );
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    const starts = vi.spyOn(OrcaController.prototype, "start");
    try {
      selectRun(h.repo, h.manifest.id);
      await h.call("orca_run", { runId: h.manifest.id, action: "continue" });
      await vi.waitFor(() => expect(blocked).toBe(false));
      const first = starts.mock.results[0].value;
      first.cancel();
      await first.done;
      // The crash: every lock the run held stays behind, its owner gone.
      const lineage = events(h.manifest.directory).findLast(
        (e) => e.type === "workflow-lineage",
      )?.data as { directory: string };
      const pid = await deadPid();
      event(h.manifest.directory, "owner", { token: "crashed" });
      plantLock(path.join(h.manifest.directory, "owner"), {
        pid,
        token: "crashed",
      });
      plantLock(path.join(lineage.directory, "owner"), { pid });
      const reservation = path.join(
        h.repo.commonDir,
        "orca-checkouts",
        createHash("sha256").update(h.manifest.targetRef).digest("hex"),
      );
      plantLock(reservation, { pid });
      clearSelection();
      expect(
        runChoices(h.repo).find((choice) => choice.value === h.manifest.id)
          ?.description,
      ).toContain("interrupted");
      await h.orca("list", h.manifest.id);
      expect(activeRun(h.repo)?.id).toBe(h.manifest.id);
      await h.call("orca_run", { runId: h.manifest.id, action: "continue" });
      const resumed = starts.mock.results.at(-1)?.value;
      await resumed.done;
      expect(await resumed.handle.wait()).toMatchObject({
        status: "completed",
        value: { status: "complete" },
      });
      expect(
        events(h.manifest.directory).find((e) => e.type === "reclaimed")?.data,
      ).toMatchObject({ previous: { token: "crashed", pid } });
      for (const lock of [
        path.join(h.manifest.directory, "owner"),
        path.join(lineage.directory, "owner"),
        reservation,
      ])
        expect(fs.existsSync(lock)).toBe(false);
      archiveRun(h.manifest);
      const added = await addWorktree(
        h.pi,
        h.bare,
        `feature/${h.manifest.options.slug}`,
      );
      expect(added.branch).toBe(`feature/${h.manifest.options.slug}`);
    } finally {
      await h.stop();
    }
  }, 60000);

  it("offers the locks older builds left as one /orca list row, and takes them over on approval", async () => {
    const h = await harness(fakeAgent());
    vi.spyOn(runtime, "validateModels").mockResolvedValue();
    const starts = vi.spyOn(OrcaController.prototype, "start");
    const owner = path.join(h.manifest.directory, "owner");
    const reservation = path.join(
      h.repo.commonDir,
      "orca-checkouts",
      createHash("sha256").update(h.manifest.targetRef).digest("hex"),
    );
    plantLegacyLock(owner);
    fs.mkdirSync(reservation, { recursive: true });
    // The picker filters on typed text, so the arrow key moves to the row.
    const pickLegacy = approvalUI((component) =>
      setImmediate(() => {
        component.handleInput?.("\x1b[B");
        component.handleInput?.("\r");
      }),
    );
    const dialogs = (approval: ExtensionContext["ui"]["select"]) => {
      h.ctx.ui.custom = pickLegacy;
      h.ctx.ui.select = approval;
    };
    try {
      // The mode's periodic list never scans for them.
      expect(runChoices(h.repo).map((choice) => choice.value)).toEqual([
        h.manifest.id,
      ]);
      expect(runChoices(h.repo, undefined, { legacy: true }).at(-1)).toEqual({
        value: "legacy-locks",
        label: "✕ 2 locks left by an older Orca build",
        description: "review and take them over",
      });
      selectRun(h.repo, h.manifest.id);
      await expect(
        h.call("orca_run", { runId: h.manifest.id, action: "continue" }),
      ).rejects.toThrow("older Orca build");
      // Declined: everything stays where it is.
      dialogs(decline);
      await h.orca("list");
      expect(fs.existsSync(path.join(owner, "owner.jsonl"))).toBe(true);
      expect(fs.existsSync(reservation)).toBe(true);
      dialogs(answer());
      await h.orca("list");
      expect(h.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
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
      expect(
        runChoices(h.repo, undefined, { legacy: true }).map(
          (choice) => choice.value,
        ),
      ).toEqual([h.manifest.id]);
      await h.call("orca_run", { runId: h.manifest.id, action: "continue" });
      const resumed = starts.mock.results.at(-1)?.value;
      await resumed.done;
      expect(await resumed.handle.wait()).toMatchObject({
        status: "completed",
        value: { status: "complete" },
      });
    } finally {
      await h.stop();
    }
  }, 60000);

  it("preserves ownership, cancellation and explicit continuation actions", async () => {
    const h = await harness();
    const owner = acquireOwnership(path.join(h.manifest.directory, "owner"));
    try {
      selectRun(h.repo, h.manifest.id);
      pending(h);
      await h.orca("retry");
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("ownership exists"),
        "error",
      );
      await expect(
        h.call("orca_run", { runId: h.manifest.id, action: "continue" }),
      ).rejects.toThrow("is held");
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
  it("refuses switching, forking, /new and /resume only while a run executes here", async () => {
    const h = await harness();
    const executing = stubExecuting();
    const guard = (name: string) =>
      h.hooks.get(name)?.({} as never, h.ctx) as unknown;
    try {
      // Awaiting resolution is not executing.
      selectRun(h.repo, h.manifest.id);
      pending(h);
      expect(guard("session_before_switch")).toBeUndefined();
      expect(guard("session_before_fork")).toBeUndefined();
      expect(h.ctx.ui.notify).not.toHaveBeenCalled();
      await h.call("orca_run", { runId: h.manifest.id, action: "continue" });
      expect(executing.start).toHaveBeenCalledOnce();
      for (const name of ["session_before_switch", "session_before_fork"]) {
        expect(guard(name)).toEqual({ cancel: true });
        expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
          `Orca run ${content.title} is executing here. Wait for it, or stop it with /orca cancel.`,
          "warning",
        );
      }
      executing.finish(h.manifest.id);
      expect(guard("session_before_switch")).toBeUndefined();
      expect(guard("session_before_fork")).toBeUndefined();
    } finally {
      await h.stop();
    }
  });
  it("/orca cancel confirms, then cancels the executing run, or else the selected one", async () => {
    const h = await harness();
    const executing = stubExecuting();
    const second = secondRun(h);
    const owners = [h.manifest, second].map((run) =>
      acquireOwnership(path.join(run.directory, "owner")),
    );
    const requests = (dir: string) =>
      fs.existsSync(path.join(dir, "control"))
        ? fs.readdirSync(path.join(dir, "control"))
        : [];
    try {
      await h.orca("cancel");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No run to cancel",
        "info",
      );
      selectRun(h.repo, h.manifest.id);
      // Declined: nothing is written, and nothing is said.
      h.ctx.ui.confirm = async () => false;
      await h.orca("cancel");
      expect(requests(h.manifest.directory)).toEqual([]);
      expect(h.appendEntry).not.toHaveBeenCalled();
      h.ctx.ui.confirm = async () => true;
      await h.orca("cancel");
      expect(requests(h.manifest.directory)).toHaveLength(1);
      // The outcome is the one line an approval leaves.
      expect(h.appendEntry).toHaveBeenCalledExactlyOnceWith("orca:notice", {
        level: "info",
        text: expect.stringContaining("Cancellation requested"),
      });
      // The run executing here wins over the selection.
      selectRun(h.repo, second.id);
      await h.call("orca_run", { runId: second.id, action: "continue" });
      expect(executing.start).toHaveBeenCalledOnce();
      selectRun(h.repo, h.manifest.id);
      await h.orca("cancel");
      expect(requests(second.directory)).toHaveLength(1);
      expect(requests(h.manifest.directory)).toHaveLength(1);
    } finally {
      for (const owner of owners) owner.release();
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

  it("creates, researches, discusses, reports and reopens an objective", async () => {
    const h = await harness(discussion);
    try {
      await h.orca("new", "--base main Add retry backoff");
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

      const researched = data(
        await h.call("orca_research", { objective: key }),
      );
      expect(researched).toMatchObject({
        objective: key,
        restored: false,
        research: { status: "completed" },
        provisioning: { worktree: null },
      });
      expect(researched.provisioning.readiness).toMatch(/^! Provisioning:/);
      expect(
        data(await h.call("orca_research", { objective: key })).restored,
      ).toBe(true);
      await expect(
        h.call("orca_research", { objective: key, baseRef: "main" }),
      ).rejects.toThrow("pass only `objective`");
      await expect(h.call("orca_research", {})).rejects.toThrow(
        "Name the loaded objective",
      );

      const written = data(
        await h.call("orca_objective", {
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
        data(
          await h.call("orca_objective", { objective: key, read: "objective" }),
        ).objective.requirements,
      ).toEqual([{ id: "R1", text: "Back off exponentially" }]);
      await expect(
        h.call("orca_objective", {
          objective: "20261106-120000-other",
          read: "digest",
        }),
      ).rejects.toThrow("not the one loaded");

      const decided = data(
        await h.call("orca_decide", {
          objective: key,
          question: "Cap the delay?",
          state: "open",
        }),
      );
      expect(decided.decision.id).toBe("D1");
      const investigated = data(
        await h.call("orca_investigate", {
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
      await expect(
        h.call("orca_investigate", {
          objective: key,
          runId: h.manifest.id,
          kind: "research",
          question: "Both?",
        }),
      ).rejects.toThrow("not both");

      await h.orca("status");
      const status = String(
        (h.ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
      );
      expect(status.split("\n")[0]).toBe("Add retry backoff · discussing");
      expect(status).toContain("  D1: Cap the delay?");

      // The idea again names the same branch: refused, nothing created.
      await h.orca("new", "Add retry backoff");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining(
          "Branch feature/add-retry-backoff already exists",
        ),
        "error",
      );
      expect(loadedObjective(h.repo)).toBe(key);

      clearSelection();
      await h.orca("status");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective loaded"),
        "info",
      );
      await expect(
        h.call("orca_objective", { objective: key }),
      ).rejects.toThrow("load it with /orca open");
      await h.orca("open", "nothing-here");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objective named nothing-here. Open /orca open to pick one.",
        "info",
      );
      await h.orca("open", "add-retry-backoff");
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
  it("plans the loaded objective with orca_plan and /orca plan, installing only an approved plan", async () => {
    const planning: StageRunner = async (request) =>
      (request.stage === "planner"
        ? draft()
        : request.stage === "reconcile"
          ? { findings: [] }
          : await discussion(request)) as never;
    const h = await harness(planning);
    try {
      await h.orca("plan");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective loaded"),
        "info",
      );
      await h.orca("new", "Two files");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      await h.call("orca_objective", {
        objective: key,
        write: {
          outcome: "Deliver two independent files",
          requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
          constraints: [{ text: "Write nothing outside a.txt and b.txt" }],
        },
      });
      await h.call("orca_decide", {
        objective: key,
        question: "Which line ending?",
        state: "decided",
        decision: "LF",
      });
      await h.call("orca_decide", {
        objective: key,
        question: "Cap the delay?",
        state: "open",
      });
      await expect(h.call("orca_plan", { objective: key })).rejects.toThrow(
        "Decision D2 is open",
      );
      await h.call("orca_decide", {
        objective: key,
        id: "D2",
        state: "deferred",
      });

      h.ctx.ui.select = decline;
      await h.orca("plan");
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
        }),
      );

      h.ctx.ui.select = answer();
      const planned = data(await h.call("orca_plan", { objective: key }));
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
      expect(h.appendEntry).toHaveBeenCalledWith("orca:notice", {
        level: "success",
        text: "Plan 2 installed · 2 phases · Two files\nP1 Create a · P2 Create b",
      });
      expect(
        h.appendEntry.mock.calls.filter(
          ([type, value]) =>
            type === "orca:notice" &&
            String((value as { text: string }).text).startsWith("Plan 1"),
        ),
      ).toEqual([]);
      await expect(
        h.call("orca_plan", { objective: "20261106-120000-other" }),
      ).rejects.toThrow("not the one loaded");
    } finally {
      await h.stop();
    }
  });
  it("builds the loaded objective with orca_loop and /orca loop, and says what /orca stop can stop", async () => {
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
            blockers: [],
            readings: [],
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
      await h.orca("loop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective loaded"),
        "info",
      );
      await h.orca("new", "Two files");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      await h.call("orca_objective", {
        objective: key,
        write: {
          outcome: "Deliver two independent files",
          requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
          constraints: [{ text: "Write nothing outside a.txt and b.txt" }],
        },
      });
      await h.call("orca_decide", {
        objective: key,
        question: "Which line ending?",
        state: "decided",
        decision: "LF",
      });
      h.ctx.ui.select = answer();
      await h.call("orca_plan", { objective: key });
      await expect(h.call("orca_loop", { objective: key })).rejects.toThrow(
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
      await h.orca("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No loop is running for this objective.",
        "info",
      );
      const phase = (id: string) =>
        loadPlan(h.repo, key)?.phases.find((p) => p.id === id)?.state;
      const started = data(
        await h.call("orca_loop", { objective: key, until: "P1" }),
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
      await h.orca("loop", "--until P3 add a notes file");
      const [adHoc, adHocDelivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(adHocDelivery.triggerTurn).toBe(true);
      expect(adHoc.details.request).toMatch(
        /^The user ran \/orca loop --until P3 with instructions: "add a notes file"\. .*orca_loop.*until P3/,
      );

      await h.orca("loop");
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
      const stopped = data(await h.call("orca_stop", { objective: key }));
      expect(stopped).toMatchObject({ status: "not-running" });
    } finally {
      await h.stop();
    }
  }, 60000);
  it("runs the loaded objective with orca_run and /orca run, and stops a run with orca_stop", async () => {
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
      await h.orca("run");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective loaded"),
        "info",
      );
      await h.orca("new", "Two files");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      await h.call("orca_objective", {
        objective: key,
        write: {
          outcome: "Deliver two independent files",
          requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
          constraints: [{ text: "Write nothing outside a.txt and b.txt" }],
        },
      });
      await h.call("orca_decide", {
        objective: key,
        question: "Which line ending?",
        state: "decided",
        decision: "LF",
      });
      h.ctx.ui.select = answer();
      await h.call("orca_plan", { objective: key });
      const checks = path.join(h.repo.root, ".orca", "checks.json");
      fs.mkdirSync(path.dirname(checks), { recursive: true });
      fs.writeFileSync(
        checks,
        JSON.stringify({
          provenance: { derivedAt: "now", sources: {} },
          checks: [{ id: "lint", run: "true", timeout: 60, gate: "phase" }],
        }),
      );
      await h.orca("run", "P9");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Orca could not start the run: No phase P9 in the plan",
        "error",
      );
      await expect(
        h.call("orca_run", { action: "status", objective: key, runId: "x" }),
      ).rejects.toThrow("exactly one of objective and runId");
      expect(
        data(await h.call("orca_run", { objective: key, action: "status" })),
      ).toMatchObject({ run: null });
      const phase = (id: string) =>
        loadPlan(h.repo, key)?.phases.find((p) => p.id === id)?.state;
      const started = data(
        await h.call("orca_run", {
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
      await h.orca("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No loop is running for this objective.",
        "info",
      );
      // The next run starts, and is told to start nothing new at once.
      await h.orca("run");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Run R2 started · P2",
        "info",
      );
      await expect(
        h.call("orca_stop", { objective: key, mode: "after", after: "P2" }),
      ).rejects.toThrow("stops a loop");
      expect(
        data(await h.call("orca_stop", { objective: key, mode: "after" })),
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
        data(await h.call("orca_run", { objective: key, action: "status" })),
      ).toMatchObject({ run: "R2", running: false, interrupted: false });
    } finally {
      await h.stop();
    }
  }, 60000);
  it("archives the loaded objective with /orca archive, restores it with --undo, and /orca open adds its worktree back", async () => {
    const h = await harness(discussion);
    try {
      await h.orca("new", "--base main Park this");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      const worktree = path.join(h.repo.root, "orca-park-this");
      fs.writeFileSync(path.join(worktree, "draft.txt"), "draft\n");
      // A plain question naming what is set aside; a decline keeps it all.
      const confirm = vi.fn(async () => false);
      h.ctx.ui.confirm = confirm;
      await h.orca("archive");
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
      await h.orca("archive");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("This session is in orca-park-this"),
        "warning",
      );
      h.ctx.cwd = cwd;
      // Refused while an executor holds it.
      const lock = acquireOwnership(
        path.join(h.repo.storage, "objectives", key, "executor"),
      );
      await h.orca("archive");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Orca cannot archive it: A loop or run holds Park this; stop it first (/orca stop)",
        "warning",
      );
      lock.release();
      h.ctx.ui.confirm = async () => true;
      await h.orca("archive");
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
        "orca:notice",
        expect.objectContaining({
          text: expect.stringContaining("Set aside Park this"),
        }),
      );
      await h.orca("open", "park-this");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Objective Park this is archived (set-aside).",
        "info",
      );
      await h.orca("archive", "--undo nothing-here");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No archived objective named nothing-here.",
        "info",
      );
      await h.orca("archive", "--undo park-this");
      expect(
        git(h.repo.commonDir, "rev-parse", "refs/heads/feature/park-this"),
      ).toBe(tip);
      expect(fs.existsSync(worktree)).toBe(false);
      await h.orca("open", "park-this");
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
      await h.orca("archive", "--undo a b");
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
      await h.orca("open");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objectives. Use /orca new <idea> to start one.",
        "info",
      );
      await h.orca("new", "First idea");
      const key = loadedObjective(h.repo);
      clearSelection();
      h.ctx.ui.custom = approvalUI((component) =>
        setImmediate(() => component.handleInput?.("\r")),
      );
      await h.orca("open");
      expect(loadedObjective(h.repo)).toBe(key);
    } finally {
      await h.stop();
    }
  });
  it("loads the objective whose worktree the session starts in, with its context for the next turn", async () => {
    const h = await harness(discussion);
    try {
      await h.orca("new", "Switch target");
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
