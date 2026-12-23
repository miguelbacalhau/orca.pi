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
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  acquireOwnership,
  currentExecutionScope,
} from "../../../src/core/execution/api.ts";
import type { CommandDefinition } from "../../../src/core/modal/api.ts";
import { targetOf } from "../../../src/core/modal/room.ts";
import * as origin from "../../../src/session/origin/api.ts";
import { refreshWorktrees } from "../../../src/session/worktrees/api.ts";
import { NO_OBJECTIVE } from "../../../src/workflows/orca/commands.ts";
import { stages } from "../../../src/workflows/orca/contracts.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import { LoopExecutor } from "../../../src/workflows/orca/loop.ts";
import type { Phase } from "../../../src/workflows/orca/objective.ts";
import * as objectiveStore from "../../../src/workflows/orca/objective-store.ts";
import {
  loadObjective,
  loadPlan,
  loadSpikes,
} from "../../../src/workflows/orca/objective-store.ts";
import * as runtime from "../../../src/workflows/orca/runtime.ts";
import {
  clearSelection,
  loadedObjective,
  selectObjective,
} from "../../../src/workflows/orca/selection.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import { git } from "../../core/worktree/fixture.ts";
import {
  answer,
  approvalUI,
  contextOf,
  decline,
  fixture,
  options,
  type StageScript,
  scriptRunner,
} from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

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
async function harness(agent: StageScript | StageRunner = research) {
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
    getLeafId: () => null,
    getSessionFile: () => undefined,
    getSessionId: () => "test-session",
  } as unknown as ExtensionContext["sessionManager"];
  Object.assign(f.ctx, {
    waitForIdle: vi.fn(async () => {}),
    isIdle: () => true,
  });
  f.ctx.ui.notify = vi.fn();
  f.ctx.ui.setStatus = vi.fn();
  const sendMessage = vi.fn();
  /** The objective the session is hosted for; none but in a test of that. */
  const flag: { objective?: string } = {};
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
    registerFlag: vi.fn(),
    getFlag: () => flag.objective,
    getActiveTools: () => [...tools.keys()],
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    appendEntry,
  } as unknown as ExtensionAPI;
  wireOrca(pi, { agent: scriptRunner(agent) });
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
  /** `/obj new <args>`, then its objective loaded here, as in its worktree. */
  const begin = async (args: string) => {
    const before = objectiveStore.objectiveKeys(f.repo);
    await obj("new", args);
    const key = objectiveStore
      .objectiveKeys(f.repo)
      .find((k) => !before.includes(k));
    if (key === undefined) throw new Error("No objective was created");
    selectObjective(f.repo, key);
    await obj("open", key);
  };
  /** `obj_plan`, and the message that says what came of it. */
  const plan = async (key: string) => {
    const before = sendMessage.mock.calls.length;
    const started = data(await call("obj_plan", { objective: key }));
    expect(started).toMatchObject({ objective: key, status: "started" });
    await vi.waitFor(() =>
      expect(sendMessage.mock.calls.length).toBeGreaterThan(before),
    );
    const [message, delivery] = sendMessage.mock.calls.at(-1) ?? [];
    expect(message.details.request).toMatch(/^The planning is over\. /);
    return { message, delivery };
  };
  const start = (reason = "startup") =>
    hooks.get("session_start")?.(
      { type: "session_start", reason } as never,
      f.ctx,
    );
  const stop = () => hooks.get("session_shutdown")?.({} as never, f.ctx);
  return {
    ...f,
    pi,
    flag,
    tools,
    commands,
    sendMessage,
    sendUserMessage,
    appendEntry,
    hooks,
    exec,
    call,
    plan,
    command,
    orca,
    obj,
    begin,
    start,
    stop,
  };
}
/** What the handler of `event` answers Pi. */
const hookResult = async (
  h: Awaited<ReturnType<typeof harness>>,
  event: string,
): Promise<unknown> => h.hooks.get(event)?.({} as never, h.ctx);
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
          "/orca config [<stage>|all|default [<harness>] [<model> [<thinking>]]",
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
        "spike",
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
        expect.stringContaining("/obj new [--base <ref>] [idea]"),
        "info",
      );
      expect(
        said()
          .split("\n")
          .map((row) => row.match(/^\/obj (\S+)/)?.[1] ?? null),
      ).toEqual([
        "new",
        "open",
        "close",
        "start",
        "stop",
        "status",
        "spike",
        "archive",
        null,
        "help",
      ]);
      for (const verb of [
        "bogus",
        "init",
        "doctor",
        "config",
        "interview",
        "plan",
        "loop",
      ]) {
        await h.obj(verb);
        expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
          `Unknown verb "${verb}". Verbs: new, open, close, start, stop, status, spike, archive, help`,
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
        "close",
        "start",
        "stop",
        "status",
        "spike",
        "archive",
        "help",
      ]);
      expect((await completeObj("st"))?.map((item) => item.value)).toEqual([
        "start",
        "stop",
        "status",
      ]);
      expect((await completeObj("sta"))?.map((item) => item.value)).toEqual([
        "start",
        "status",
      ]);
      expect(await completeObj("new some idea")).toEqual([]);
      expect((await complete(""))?.map((item) => item.value)).toEqual([
        "init",
        "doctor",
        "config",
        "help",
      ]);
      // config completes stages, then harnesses and models (the models once
      // a session has started), then thinking levels; each value is the
      // rebuilt argument string.
      expect((await complete("config re"))?.map((item) => item.value)).toEqual([
        "config research",
      ]);
      expect(await complete("config research fa")).toEqual([]);
      await h.start();
      expect(
        (await complete("config research fa"))?.map((item) => item.value),
      ).toEqual(["config research fake/model", "config research fake/other"]);
      expect(
        (await complete("config default "))?.map((item) => item.label),
      ).toEqual(["pi", "claude", "session", "fake/model", "fake/other"]);
      // After a harness word come that harness's models, and no harness.
      expect(
        (await complete("config default pi "))?.map((item) => item.label),
      ).toEqual(["session", "fake/model", "fake/other"]);
      expect(
        (await complete("config code-review pi fake/model hi"))?.map(
          (item) => item.value,
        ),
      ).toEqual(["config code-review pi fake/model high"]);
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
      // An ad-hoc phase says which design points it realizes, [] for none:
      // leaving the field out is refused, as is anything but a G id.
      const adHoc = (phase: object) =>
        Check(
          (h.tools.get("obj_start") as { parameters: TSchema }).parameters,
          {
            objective: "20261106-120000-two-files",
            phase: {
              title: "Add notes",
              goal: "notes.txt exists",
              acceptance: [
                { id: "N1", command: "true", args: [], timeout: 1000 },
              ],
              ...phase,
            },
          },
        );
      expect(adHoc({})).toBe(false);
      expect(adHoc({ design: [] })).toBe(true);
      expect(adHoc({ design: ["G2", "G7"] })).toBe(true);
      expect(adHoc({ design: ["D1"] })).toBe(false);
      const names = [...h.tools.keys()].sort();
      expect(names).toEqual([
        "obj_ask",
        "obj_choose",
        "obj_context",
        "obj_decide",
        "obj_interview",
        "obj_investigate",
        "obj_plan",
        "obj_research",
        "obj_spike",
        "obj_start",
        "obj_stop",
        "obj_update",
      ]);
      const conversation = fs.readFileSync(
        new URL("../../../src/workflows/orca/conversation.md", import.meta.url),
        "utf8",
      );
      const interview = fs.readFileSync(
        new URL("../../../src/workflows/orca/interview.md", import.meta.url),
        "utf8",
      );
      for (const text of [conversation, interview]) {
        const named = new Set(
          [...text.matchAll(/\b(?:obj|orca)_[a-z_]+\b/g)].map(([name]) => name),
        );
        expect(named.size).toBeGreaterThan(0);
        for (const name of named) expect(names).toContain(name);
      }
      // The hub lists every action, and no route is a lock.
      expect(conversation).toContain("## Actions");
      for (const action of [
        "obj_investigate",
        "obj_spike",
        "obj_interview",
        "obj_start",
        "obj_plan",
      ])
        expect(conversation.split("## Actions")[1]).toContain(action);
      expect(conversation).toContain("They are proposals, not\nlocks");
      expect(conversation).not.toMatch(/council/i);
    } finally {
      await h.stop();
    }
  });
  it("hands :orca and :obj their commands' verb tables, help included, and dispatches through the session", async () => {
    const h = await harness();
    try {
      await h.start();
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
        "close",
        "start",
        "stop",
        "status",
        "spike",
        "archive",
        "help",
      ]);
      modalCommand("obj").execute(
        "status",
        h.ctx,
        targetOf(undefined, () => {}),
      );
      modalCommand("orca").execute(
        "doctor",
        h.ctx,
        targetOf(undefined, () => {}),
      );
      expect(h.sendUserMessage.mock.calls).toEqual([
        ["/orca doctor", { expandPromptTemplates: true }],
      ]);
      // That one is called, with the key that gave it.
      await vi.waitFor(() =>
        expect(h.ctx.ui.notify).toHaveBeenCalledWith(NO_OBJECTIVE, "info"),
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
      expect(said()).toContain("research     pi · fake/other · high");
      expect(said()).toContain("spec         pi · fake/model · off");
      await h.orca("config", "default fake/other");
      expect(stored()["default.model"]).toBe("fake/other");
      expect(said()).toContain("spec         pi · fake/other · off");
      await h.orca("config", "all inherit inherit");
      const everyStageInherits = {
        "default.model": "fake/other",
        ...Object.fromEntries(
          [...stages, "doctor", "spike"].flatMap((stage) => [
            [`${stage}.model`, "inherit"],
            [`${stage}.thinking`, "inherit"],
          ]),
        ),
      };
      expect(stored()).toEqual(everyStageInherits);
      expect(said()).toContain("research     pi · fake/other · off");
      for (const [args, message] of [
        ["bogus fake/model", 'config: unknown stage "bogus"'],
        ["research", "config: needs a harness (pi, claude), a model, or both"],
        [
          "research nope/model",
          'config: research: unknown model "nope/model" on pi',
        ],
        [
          "research fake/model deep",
          'config: research: unknown thinking level "deep" on pi',
        ],
        // `session` is the default row's word: no stage row offers it.
        ["all session", 'config: research: unknown model "session" on pi'],
        [
          "research pi fake/model high extra",
          "config: takes at most four words",
        ],
      ]) {
        await h.orca("config", args);
        expect(said()).toMatch(
          new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
        );
      }
      expect(stored()).toEqual(everyStageInherits);
      // A bulk edit names every row that refuses it, and saves none of them.
      await h.orca("config", "all nope/model high");
      for (const row of [...stages, "doctor", "spike"])
        expect(said()).toContain(`${row}: unknown model "nope/model" on pi`);
      expect(said()).toContain("Nothing was saved.");
      expect(stored()).toEqual(everyStageInherits);
      // A harness word sets the row's harness, alone or before a model.
      await h.orca("config", "code-review pi");
      expect(stored()).toEqual({
        ...everyStageInherits,
        "code-review.harness": "pi",
      });
      await h.orca("config", "default pi fake/model low");
      expect(stored()).toMatchObject({
        "default.harness": "pi",
        "default.model": "fake/model",
        "default.thinking": "low",
      });
      expect(said()).toContain("code-review  pi · fake/model · low");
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
        harness: "pi",
        model: "fake/model",
        thinking: "high",
      });
      expect(context.defaults.models.implement).toEqual({
        harness: "pi",
        model: "fake/other",
        thinking: "low",
      });
      expect(context.defaults.modelFallbacks).toEqual([]);
      expect(context.model).toBe("fake/model");
      await h.begin("--base main Add retry backoff");
      const key = loadedObjective(h.repo);
      await h.call("obj_research", { objective: key });
      expect(agent).toHaveBeenCalledOnce();
      expect(agent.mock.calls[0][0].options).toMatchObject({
        harness: "pi",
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
      await vi.waitFor(() => expect(agent).toHaveBeenCalledTimes(2));
      expect(agent.mock.calls[1][0].options).not.toHaveProperty("model");
      expect(agent.mock.calls[1][0].options).not.toHaveProperty("thinking");
    } finally {
      await h.stop();
    }
  });
  it("starts a spike with obj_spike, returns at launch, and sends its findings when it ends", async () => {
    let answer: (value: unknown) => void = () => {};
    const agent = vi.fn<StageRunner>(async (request) =>
      request.stage === "spike"
        ? ((await new Promise<unknown>((resolve) => {
            answer = resolve;
          })) as never)
        : research(request),
    );
    const h = await harness(agent as StageRunner);
    try {
      await h.begin("--base main Add retry backoff");
      const key = loadedObjective(h.repo) as string;
      // The row names the spike's configured model, not the session's.
      await h.orca("config", "spike fake/other");
      const launched = await h.call("obj_spike", {
        objective: key,
        question: "Streams?",
      });
      expect((launched.details as { models: string[] }).models).toEqual([
        "fake/other",
      ]);
      const started = data(launched);
      expect(started).toMatchObject({
        objective: key,
        status: "started",
        spike: "S1",
        minutes: 20,
      });
      expect(loadSpikes(h.repo, key)).toMatchObject([{ state: "running" }]);
      expect(data(await h.call("obj_context", {})).objective).toMatchObject({
        spikes: [{ id: "S1", state: "running", question: "Streams?" }],
      });
      await vi.waitFor(() =>
        expect(agent.mock.calls.some(([r]) => r.stage === "spike")).toBe(true),
      );
      h.sendMessage.mockClear();
      answer({
        verdict: "yes",
        answer: "It streams",
        tried: ["ran it"],
        learned: ["streams"],
        limits: [],
      });
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalled());
      const [message, options] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(message.details.summary).toBe("Spike S1 yes");
      expect(message.content).toContain("Spike S1 ended: yes: It streams");
      expect(message.content).toContain("Spikes: S1 yes");
      expect(options).toMatchObject({ triggerTurn: true });
      // The spike is evidence a decision can name from now on.
      const decided = data(
        await h.call("obj_decide", {
          objective: key,
          question: "Stream?",
          state: "decided",
          decision: "Yes",
          evidence: ["S1"],
        }),
      );
      expect(JSON.stringify(decided)).toContain('"evidence"');
      // A spike still running when the session ends is abandoned and swept,
      // and asks no turn of anybody.
      await h.call("obj_spike", { objective: key, question: "And big?" });
      h.sendMessage.mockClear();
    } finally {
      await h.stop();
    }
    expect(h.sendMessage).not.toHaveBeenCalled();
    const key = fs.readdirSync(
      path.join(h.repo.storage, "objectives"),
    )[0] as string;
    expect(loadSpikes(h.repo, key)[1]).toMatchObject({
      id: "S2",
      state: "abandoned",
      error: "Its session ended before it did",
    });
    expect(
      fs.readdirSync(h.repo.root).filter((name) => name.includes("spike")),
    ).toEqual([]);
  });
  it("says so in the UI when a spike's findings cannot be sent or its end cannot be recorded, shutdown included", async () => {
    let answer: (value: unknown) => void = () => {};
    const agent = vi.fn<StageRunner>(async (request) =>
      request.stage === "spike"
        ? ((await new Promise<unknown>((resolve) => {
            answer = resolve;
          })) as never)
        : research(request),
    );
    const h = await harness(agent as StageRunner);
    const notified = () =>
      vi.mocked(h.ctx.ui.notify).mock.calls.map(([message]) => message);
    let journalFile = "";
    try {
      await h.begin("--base main Add retry backoff");
      const key = loadedObjective(h.repo) as string;
      await h.call("obj_spike", { objective: key, question: "Streams?" });
      await vi.waitFor(() =>
        expect(agent.mock.calls.some(([r]) => r.stage === "spike")).toBe(true),
      );
      // Sending the findings fails: the spike is recorded all the same, and
      // the user is told.
      h.sendMessage.mockClear();
      h.sendMessage.mockImplementationOnce(() => {
        throw new Error("session gone");
      });
      answer({
        verdict: "yes",
        answer: "It streams",
        tried: [],
        learned: [],
        limits: [],
      });
      await vi.waitFor(() =>
        expect(notified().join("\n")).toContain(
          "Spike S1 ended (yes: It streams) but its findings could not be sent: session gone",
        ),
      );
      expect(loadSpikes(h.repo, key)).toMatchObject([{ state: "done" }]);
      // Still running at shutdown, with records that no longer read.
      await h.call("obj_spike", { objective: key, question: "And big?" });
      journalFile = path.join(
        h.repo.storage,
        "objectives",
        key,
        "journal.jsonl",
      );
      fs.appendFileSync(journalFile, "not json\n");
    } finally {
      await h.stop();
    }
    expect(notified().join("\n")).toContain(
      "Spike S2 ended but its end could not be recorded",
    );
  }, 15000);
  it("stops one running spike with /obj spike stop, and tells the conversation without a turn", async () => {
    let drained: () => void = () => {};
    let spiking = 0;
    const agent = vi.fn<StageRunner>(async (request) => {
      if (request.stage !== "spike") return research(request);
      spiking++;
      // The third answers at once, over a process that is slow to end.
      if (spiking === 3) {
        const gone = new Promise<void>((resolve) => {
          drained = resolve;
        });
        currentExecutionScope()?.registerChild({
          kill: () => undefined,
          drain: () => gone,
        });
        return {
          verdict: "yes",
          answer: "It streams",
          tried: [],
          learned: [],
          limits: [],
        } as never;
      }
      return await new Promise<never>(() => {});
    });
    const h = await harness(agent as StageRunner);
    const offered = async (typed: string) =>
      (
        (await h.commands
          .get("obj")
          ?.getArgumentCompletions?.(`spike ${typed}`)) ?? []
      ).map((item) => item.label);
    const last = () => vi.mocked(h.ctx.ui.notify).mock.calls.at(-1)?.[0];
    try {
      await h.obj("spike", "stop S1");
      expect(last()).toContain("No objective");
      await h.begin("--base main Add retry backoff");
      const key = loadedObjective(h.repo) as string;
      const states = () => loadSpikes(h.repo, key).map((s) => s.state);
      await h.obj("spike", "stop S1");
      expect(last()).toBe("The loaded objective has no spike S1.");
      for (const words of ["", "stop", "start S1", "stop S1 S2"]) {
        await h.obj("spike", words);
        expect(last()).toContain("takes stop and a spike's id");
      }
      await h.call("obj_spike", { objective: key, question: "Streams?" });
      await h.call("obj_spike", { objective: key, question: "And big?" });
      await vi.waitFor(() => expect(spiking).toBe(2));
      h.sendMessage.mockClear();
      expect(await offered("stop ")).toEqual(["S1", "S2"]);
      await h.obj("spike", "stop s1");
      expect(last()).toBe("Spike S1 stopping");
      // The one named, and no other.
      expect(loadSpikes(h.repo, key)).toMatchObject([
        { id: "S1", state: "abandoned", error: "Stopped by the user" },
        { id: "S2", state: "running" },
      ]);
      expect(loadSpikes(h.repo, key)[0].worktree).toBeUndefined();
      expect(
        fs.readdirSync(h.repo.root).filter((name) => name.includes("spike")),
      ).toHaveLength(1);
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
      const [message, options] = h.sendMessage.mock.calls[0];
      expect(message.details).toMatchObject({
        summary: "Spike S1 stopped",
        request: expect.stringContaining("its question is still open"),
      });
      expect(options).toMatchObject({ triggerTurn: false });
      expect(await offered("")).toEqual(["stop"]);
      expect(await offered("stop ")).toEqual(["S2"]);
      await h.obj("spike", "stop S1");
      expect(last()).toBe(
        "Spike S1 has ended already (abandoned: Stopped by the user).",
      );
      // One whose answer is in keeps it: a stop during its cleanup is refused.
      await h.call("obj_spike", { objective: key, question: "Done?" });
      await vi.waitFor(() => expect(spiking).toBe(3));
      await new Promise((resolve) => setImmediate(resolve));
      h.sendMessage.mockClear();
      await h.obj("spike", "stop S3");
      expect(last()).toBe("Spike S3 is ending already.");
      expect(await offered("stop ")).toEqual(["S2"]);
      drained();
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalled());
      expect(h.sendMessage.mock.calls[0][0].details.summary).toBe(
        "Spike S3 yes",
      );
      expect(states()).toEqual(["abandoned", "running", "done"]);
      // Another objective's spike is not the loaded one's to stop.
      await h.begin("--base main Another idea");
      expect(await offered("stop ")).toEqual([]);
      await h.obj("spike", "stop S2");
      expect(last()).toBe("The loaded objective has no spike S2.");
      // An end that cannot be recorded: the conversation still learns that
      // no findings come.
      const other = loadedObjective(h.repo) as string;
      await h.call("obj_spike", { objective: other, question: "Lost?" });
      await vi.waitFor(() => expect(spiking).toBe(4));
      vi.spyOn(objectiveStore, "endSpike").mockImplementation(() => {
        throw new Error("records busy");
      });
      h.sendMessage.mockClear();
      await h.obj("spike", "stop S1");
      expect(h.sendMessage.mock.calls[0][0].details.request).toContain(
        "Its end could not be fully recorded",
      );
      vi.mocked(objectiveStore.endSpike).mockRestore();
      // Still on record as running, and nobody here runs it.
      await h.obj("spike", "stop S1");
      expect(last()).toContain("Spike S1 is not running in this session");
    } finally {
      drained();
      await h.stop();
    }
  });
  it("hands the model a spec interview with obj_interview, and asks closed questions with obj_ask", async () => {
    const h = await harness();
    try {
      await h.begin("--base main Add retry backoff");
      const key = loadedObjective(h.repo) as string;
      const interview = (section?: string) =>
        h.call("obj_interview", {
          objective: key,
          ...(section && { section }),
        });
      await expect(interview()).rejects.toThrow(
        "There is no draft to interview: the outcome is not written yet",
      );
      await h.call("obj_update", {
        objective: key,
        write: {
          outcome: "Retries back off",
          design: [{ title: "Backoff", text: "Exponential, capped" }],
        },
      });
      const lock = acquireOwnership(
        path.join(h.repo.storage, "objectives", key, "executor"),
      );
      await expect(interview()).rejects.toThrow(
        "A build is running against the spec; interview once it has stopped",
      );
      lock.release();
      await expect(interview("direction")).rejects.toThrow(
        "Unknown section direction",
      );
      const told = await interview("G1");
      const { text } = told.content[0] as { text: string };
      expect(text).toContain("# Orca interview");
      expect(text).toContain('"section": "G1"');
      expect(text).toContain('"title": "Backoff"');
      expect((told.details as { summary: string }).summary).toBe(
        "Interview · G1",
      );
      // A closed fork goes to the user as a pick; without a UI it refuses.
      const select = vi.fn(async () => "1. Capped at 30 s");
      Object.assign(h.ctx.ui, { select });
      const asked = {
        objective: key,
        question: "Cap the backoff?",
        options: [{ label: "Capped at 30 s" }, { label: "Uncapped" }],
      };
      expect(data(await h.call("obj_ask", asked))).toEqual({
        status: "chosen",
        answer: "Capped at 30 s",
      });
      expect(select.mock.calls[0]?.slice(0, 2)).toEqual([
        "Orca asks\nCap the backoff?\n\n1. Capped at 30 s\n2. Uncapped",
        ["1. Capped at 30 s", "2. Uncapped", "Other…"],
      ]);
      await expect(
        h.call("obj_ask", { ...asked, objective: "20200101-000000-other" }),
      ).rejects.toThrow();
      Object.assign(h.ctx, { hasUI: false });
      await expect(h.call("obj_ask", asked)).rejects.toThrow(
        "No interactive session to ask in",
      );
      expect(select).toHaveBeenCalledOnce();
    } finally {
      Object.assign(h.ctx, { hasUI: true });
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
      await h.begin("A new idea");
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
        // Tab to Models; its first cell is the default row's harness. One
        // column right, space cycles Default model to the first model.
        component.handleInput?.("\t");
        component.handleInput?.("\x1b[C");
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
        expect.stringContaining("verify     pi · fake/model · off"),
        "info",
      );
      Object.assign(h.ctx, { mode: "print" });
      await h.orca("config");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("type /orca config <stage>|all|default"),
        "info",
      );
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
      await h.begin("--base main Add retry backoff");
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
        " [ OBJECTIVE ] Objective loaded · Add retry backoff",
      ]);
      expect(rows(true)).toEqual([
        " [ OBJECTIVE ] Objective loaded · Add retry backoff",
        "               Orca objective loaded. Continue where it stands; loading does not authorize planning or execution.",
      ]);
      for (const [name, title] of [
        ["obj_plan", "Plan"],
        ["obj_update", "Update"],
        ["obj_start", "Start"],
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
      await h.begin("--base main Add retry backoff");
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
        await h.begin("--base main An idea");
        expect(loadedObjective(h.repo)).toBeDefined();
        h.sendMessage.mockClear();
        await h.start(reason);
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
  it("refuses unavailable pinned reviewers without substitution", async () => {
    const selected = options();
    selected.models["code-review"] = {
      harness: "pi",
      model: "missing/reviewer",
      thinking: "high",
    };
    const ctx = {
      modelRegistry: {
        getAvailable: () => [{ provider: "fake", id: "model" }],
        getApiKeyAndHeaders: async () => ({ ok: true }),
      },
    } as unknown as ExtensionContext;
    await expect(
      runtime.validateModels(ctx, { options: selected }),
    ).rejects.toThrow("Unavailable pinned code-review model");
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

  it("runs bare /obj as status with an objective loaded, the picker without one, and one line outside the TUI", async () => {
    const h = await harness(discussion);
    const notify = h.ctx.ui.notify as ReturnType<typeof vi.fn>;
    try {
      await h.begin("Add retry backoff");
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
        "Name the one to open: /obj open <slug>, one of add-retry-backoff.",
        "info",
      );
    } finally {
      await h.stop();
    }
  });
  it("creates, researches, discusses, reports and reopens an objective", async () => {
    const h = await harness(discussion);
    try {
      await h.begin("--base main Add retry backoff");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      const worktree = path.join(h.repo.root, "orca-add-retry-backoff");
      expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
        "feature/add-retry-backoff",
      );
      const [message, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(message.content).toMatch(/^# Orca conversation: objectives/);
      expect(message.details.summary).toBe(
        "Objective loaded · Add retry backoff",
      );
      expect(delivery).toEqual({ triggerTurn: false, deliverAs: "followUp" });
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
      const started = await h.call("obj_investigate", {
        objective: key,
        kind: "research",
        question: "Where do retries live?",
      });
      expect(data(started).status).toBe("started");
      await vi.waitFor(() =>
        expect(h.sendMessage.mock.calls.at(-1)?.[0].details.summary).toBe(
          "Investigation 1 completed",
        ),
      );
      const [{ content }] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(JSON.parse(content.slice(content.indexOf("\n\n{")))).toMatchObject(
        {
          number: 1,
          status: "completed",
          findings,
        },
      );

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
        expect.stringContaining("No objective in this conversation"),
        "info",
      );
      await expect(h.call("obj_update", { objective: key })).rejects.toThrow(
        "the user works on it in its own",
      );
      await h.obj("open", "nothing-here");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objective named nothing-here. Open /obj open to pick one.",
        "info",
      );
      // One whose records cannot all be read is refused before it is
      // selected: the session stays where it was.
      const decisionsFile = path.join(
        h.repo.storage,
        "objectives",
        key,
        "decisions.json",
      );
      const decisionsText = fs.readFileSync(decisionsFile, "utf8");
      selectObjective(h.repo, key);
      fs.writeFileSync(
        decisionsFile,
        JSON.stringify({ ...JSON.parse(decisionsText), version: 1 }),
      );
      await h.obj("open", "add-retry-backoff");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("decisions.json is a version 1 record"),
        "error",
      );
      expect(loadedObjective(h.repo)).toBe(key);
      fs.writeFileSync(decisionsFile, decisionsText);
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
  it("plans the loaded objective with obj_plan and /obj start, installing only an approved plan", async () => {
    const planning: StageRunner = async (request) =>
      (request.stage === "planner"
        ? draft()
        : request.stage === "plan-review"
          ? { findings: [] }
          : await discussion(request)) as never;
    const h = await harness(planning);
    try {
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective in this conversation"),
        "info",
      );
      await h.begin("Two files");
      const key = loadedObjective(h.repo);
      if (!key) throw new Error("No objective loaded");
      await h.call("obj_update", {
        objective: key,
        write: {
          outcome: "Deliver two independent files",
          requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
          constraints: [{ text: "Write nothing outside a.txt and b.txt" }],
          design: [{ title: "Endings", text: "LF, never CRLF" }],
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
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Plan 1 declined · kept as a proposal; the objective is planning",
        "warning",
      );
      const [declined, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(delivery.triggerTurn).toBe(false);
      expect(declined.details.request).toMatch(
        /^The user ran \/obj start\. They did not approve/,
      );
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
      // Collapsed, the approval still names the design point no phase
      // cites: the user is not asked to approve what they were not shown.
      expect(h.appendEntry).toHaveBeenCalledWith(
        "orca:document",
        expect.objectContaining({
          summary: expect.stringMatching(
            /\n## In the spec, in no phase\n- G1: Endings(\n|$)/,
          ),
        }),
      );

      h.ctx.ui.select = answer((_title, labels) =>
        labels.find((l) => l === "Save plan"),
      );
      const planned = await h.plan(key);
      // The model asked for it, so it speaks of it without being prompted.
      expect(planned.delivery.triggerTurn).toBe(true);
      expect(planned.message.details).toMatchObject({
        summary: "Plan 1 installed · 2 phases",
        request: expect.stringContaining("They approved the plan"),
      });
      expect(contextJson(planned.message).objective).toMatchObject({
        state: "ready",
        digest: expect.stringContaining("Phases: 0/2 done"),
      });
      // An installed plan says so in the chat, with its phases.
      expect(h.appendEntry).toHaveBeenCalledWith("obj:notice", {
        level: "success",
        text: "Plan 1 installed · 2 phases · Two files\nP1 Create a · P2 Create b",
      });
      expect(
        h.appendEntry.mock.calls.filter(
          ([type, value]) =>
            type === "obj:notice" &&
            String((value as { text: string }).text).startsWith("Plan 2"),
        ),
      ).toEqual([]);
      await expect(
        h.call("obj_plan", { objective: "20261106-120000-other" }),
      ).rejects.toThrow("not the one loaded");
    } finally {
      await h.stop();
    }
  });
  it("investigates beside the conversation, several at once, and brings each one's findings alone", async () => {
    const answers: (() => void)[] = [];
    const h = await harness((async (request: { stage: string }) => {
      if (!["research", "plan-review"].includes(request.stage))
        return discussion(request as never);
      if (!asking) return discussion(request as never);
      await new Promise<void>((resolve) => answers.push(resolve));
      return findings;
    }) as never);
    let asking = false;
    const behind = vi.spyOn(origin, "userBehind").mockReturnValue(false);
    try {
      await h.begin("Two files");
      const key = loadedObjective(h.repo) as string;
      asking = true;
      const ask = async (question: string, kind = "research") => {
        const n = answers.length;
        const said = await h.call("obj_investigate", {
          objective: key,
          kind,
          question,
        });
        await vi.waitFor(() => expect(answers).toHaveLength(n + 1));
        return data(said).status;
      };
      const status = () =>
        vi
          .mocked(h.ctx.ui.setStatus)
          .mock.calls.filter(([name]) => name === "investigations")
          .at(-1)?.[1];
      const last = () => h.sendMessage.mock.calls.at(-1) ?? [];
      const snapshots = () =>
        fs.readdirSync(h.repo.root).filter((n) => n.includes("-snapshot-"));
      await expect(
        h.call("obj_investigate", {
          objective: key,
          kind: "research",
          question: " ",
        }),
      ).rejects.toThrow("question is required");

      expect(await ask("Where?")).toBe("started");
      expect(await ask("Is it sound?", "audit")).toBe("started");
      expect(status()).toContain("2 investigations");
      const context = data(await h.call("obj_context", {}));
      expect(context.objective.investigating).toEqual([
        "Where?",
        "Is it sound?",
      ]);
      h.sendMessage.mockClear();
      // It waits for the turn in progress, in no queue the user may clear.
      let idle = false;
      Object.assign(h.ctx, { isIdle: () => idle });
      answers[1]();
      await vi.waitFor(() => expect(status()).toContain("1 investigation"));
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(h.sendMessage).not.toHaveBeenCalled();
      idle = true;
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
      expect(last()[0].details).toEqual({
        summary: "Audit 1 completed",
        request: "Is it sound?",
      });
      expect(last()[0].content).toContain(findings.explanation);
      // The conversation has the instructions already.
      expect(last()[0].content).not.toContain("# Orca conversation");
      expect(last()[1].triggerTurn).toBe(true);
      expect(status()).toContain("1 investigation");

      // Stopped by the user alone, and nothing of it is kept.
      const stop = () => h.call("obj_stop", { objective: key });
      await expect(stop()).rejects.toThrow("only the user stops");
      behind.mockReturnValue(true);
      expect(data(await stop())).toMatchObject({
        status: "stopped",
        what: "1 investigation",
      });
      answers[0]();
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(2));
      expect(last()[0].details.summary).toBe("Investigation stopped");
      expect(last()[1].triggerTurn).toBe(false);
      expect(status()).toBeUndefined();
      expect(objectiveStore.loadInvestigations(h.repo, key)).toHaveLength(1);
      expect(snapshots()).toEqual([]);
      await ask("And now?");
      await h.obj("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Stopping what is investigated…",
        "info",
      );
      answers[2]();
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(3));

      // One the session's end stops tells nobody, and leaves nothing.
      await ask("Too late?");
      const over = h.stop();
      answers[3]();
      await over;
      expect(h.sendMessage).toHaveBeenCalledTimes(3);
      expect(snapshots()).toEqual([]);
      expect(objectiveStore.loadInvestigations(h.repo, key)).toHaveLength(1);
    } finally {
      await h.stop();
    }
  });
  it("plans beside the conversation: it can be stopped, and a plan the discussion outran is not put to the user", async () => {
    let draftIt = () => {};
    let planned = 0;
    const h = await harness((async (request: { stage: string }) => {
      if (request.stage === "plan-review") return { findings: [] };
      if (request.stage !== "planner") return discussion(request as never);
      planned += 1;
      await new Promise<void>((resolve) => {
        draftIt = resolve;
      });
      return draft();
    }) as never);
    const behind = vi.spyOn(origin, "userBehind").mockReturnValue(false);
    const select = vi.fn(decline);
    h.ctx.ui.select = select;
    try {
      await h.begin("Two files");
      const key = loadedObjective(h.repo) as string;
      const write = (outcome: string) =>
        h.call("obj_update", { objective: key, write: { outcome } });
      const planning = async () => {
        const n = planned;
        const started = await h.call("obj_plan", { objective: key });
        expect(data(started).status).toBe("started");
        await vi.waitFor(() => expect(planned).toBe(n + 1));
      };
      const told = (request: RegExp) =>
        vi.waitFor(() => {
          const [message, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
          expect(message.details.request).toMatch(request);
          return delivery.triggerTurn;
        });
      await h.call("obj_update", {
        objective: key,
        write: {
          outcome: "Two files",
          requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
          constraints: [{ text: "Write nothing else" }],
        },
      });
      await h.call("obj_decide", {
        objective: key,
        question: "Which line ending?",
        state: "decided",
        decision: "LF",
      });

      // The call is over while the planner works, and the tools still answer.
      expect(await hookResult(h, "session_before_switch")).toBeUndefined();
      await planning();
      // Whatever would end the session says what goes with it.
      for (const event of ["session_before_switch", "session_before_fork"])
        expect(await hookResult(h, event)).toEqual({ cancel: true });
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "That would stop the planning of Two files. Wait until it is over, or stop it first with /obj stop.",
        "warning",
      );
      expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(
        "orca",
        expect.stringContaining("orca planning"),
      );
      await write("Two other files");
      await expect(h.call("obj_plan", { objective: key })).rejects.toThrow(
        "already running",
      );
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("is being planned"),
        "error",
      );
      draftIt();
      expect(await told(/changed while plan 1 was made/)).toBe(true);
      expect(select).not.toHaveBeenCalled();
      expect(loadPlan(h.repo, key)).toBeUndefined();
      expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith("orca", undefined);

      // Only the user stops it: by the tool in a turn of theirs, or the command.
      await planning();
      const stop = () => h.call("obj_stop", { objective: key });
      await expect(
        h.call("obj_stop", { objective: key, mode: "after" }),
      ).rejects.toThrow("now there is only the planning");
      await expect(stop()).rejects.toThrow("only the user stops the planning");
      behind.mockReturnValue(true);
      await expect(h.call("obj_start", { objective: key })).rejects.toThrow(
        "is being planned",
      );
      expect(data(await stop()).status).toBe("stopped");
      draftIt();
      expect(await told(/The planning was stopped/)).toBe(false);
      await planning();
      await h.obj("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Stopping the planning…",
        "info",
      );
      h.sendMessage.mockClear();
      draftIt();
      await told(/The planning was stopped/);
      // Nothing of a stopped pass is left to inspect.
      expect(
        fs.readdirSync(h.repo.root).filter((n) => n.includes("plan-snapshot")),
      ).toEqual([]);
      expect(select).not.toHaveBeenCalled();

      // Approved, its build may take minutes to begin: a stop ends that too.
      select.mockImplementation(
        answer((_title, labels) =>
          labels.find((l) => l === "Approve and build"),
        ),
      );
      const begin = vi
        .spyOn(
          LoopExecutor.prototype as unknown as {
            begin(...args: unknown[]): Promise<never>;
          },
          "begin",
        )
        .mockImplementation(
          (...args) =>
            new Promise((_, reject) =>
              (args[4] as AbortController).signal.addEventListener(
                "abort",
                () =>
                  reject(new Error("The build was stopped before it began")),
              ),
            ),
        );
      const starting = async () => {
        const n = begin.mock.calls.length;
        await planning();
        draftIt();
        await vi.waitFor(() => expect(begin).toHaveBeenCalledTimes(n + 1));
      };
      await starting();
      await expect(
        h.call("obj_stop", { objective: key, after: "P1" }),
      ).rejects.toThrow("only starting");
      behind.mockReturnValue(false);
      await expect(stop()).rejects.toThrow("cancels a build that is starting");
      await hookResult(h, "session_before_switch");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(
          /^That would stop the start of the build of Two files\./,
        ),
        "warning",
      );
      behind.mockReturnValue(true);
      expect(data(await stop())).toMatchObject({
        status: "stopped",
        what: "the build, before it began; an installed plan stays",
      });
      await told(/The plan is installed, but its build did not start/);
      expect(loadPlan(h.repo, key)).toBeDefined();
      await starting();
      await h.obj("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Stopping the build before it begins…",
        "info",
      );
      await vi.waitFor(async () =>
        expect(data(await h.call("obj_context", {})).objective.planning).toBe(
          false,
        ),
      );

      // So does one that still waits for the turn it was given in.
      const { waitForIdle } = h.ctx as unknown as { waitForIdle: Mock };
      const idle = Promise.withResolvers<void>();
      waitForIdle.mockImplementationOnce(() => idle.promise);
      const builds = begin.mock.calls.length;
      waitForIdle.mockClear();
      const asked = h.obj("start");
      // However long the start looks for its repository, the stop comes after.
      await h.obj("stop");
      expect(waitForIdle).toHaveBeenCalledOnce();
      // One asked for since is another, and waits for nothing of the first.
      const since = Promise.withResolvers<void>();
      waitForIdle.mockImplementationOnce(() => since.promise);
      const again = h.obj("start");
      await vi.waitFor(() => expect(waitForIdle).toHaveBeenCalledTimes(2));
      await h.obj("stop");
      since.resolve();
      await again;
      idle.resolve();
      await asked;
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Stopped before anything was started",
        "error",
      );
      expect(begin).toHaveBeenCalledTimes(builds);

      // The session's end ends one too, and leaves nothing of it.
      await planning();
      const over = h.stop();
      draftIt();
      await over;
      expect(
        fs.readdirSync(h.repo.root).filter((n) => n.includes("plan-snapshot")),
      ).toEqual([]);
      expect(fs.existsSync(objectiveStore.planningLock(h.repo, key))).toBe(
        false,
      );
    } finally {
      await h.stop();
    }
  });
  it("takes an objective forward with /obj start from wherever it stands, and builds no plan the user did not approve", async () => {
    let planned = 0;
    /** What a phase that was begun keeps when it is planned again. */
    let carried: Partial<Phase> = {};
    const h = await harness((async (request: { stage: string }) => {
      if (request.stage !== "planner")
        return request.stage === "plan-review"
          ? { findings: [] }
          : discussion(request as never);
      planned += 1;
      return draft([
        phase(1, { design: ["G1"], ...carried }),
        phase(2, carried),
      ]);
    }) as never);
    const said = () =>
      String(vi.mocked(h.ctx.ui.notify).mock.calls.at(-1)?.[0]);
    const choose = (label: string) => {
      h.ctx.ui.select = answer((_title, labels) =>
        labels.find((l) => l === label),
      );
    };
    /** Where it goes to build: these tests have no checks, so it stops there. */
    const builds = "Orca could not start the build: No .orca/checks.json";
    try {
      await h.begin("Two files");
      const key = loadedObjective(h.repo) as string;
      const write = (fields: object, revisions?: object) =>
        h.call("obj_update", {
          objective: key,
          write: fields,
          ...(revisions && { revisions }),
        });
      const decide = (fields: object) =>
        h.call("obj_decide", { objective: key, ...fields });
      const move = (id: string, state: object) =>
        objectiveStore.updatePhase(h.repo, key, id, state as never);
      // Nothing yet: what is missing, one after another.
      await h.obj("start");
      expect(said()).toMatch(
        /^Orca could not plan, and installed nothing: The objective has no outcome yet/,
      );
      await write({ outcome: "Deliver two independent files" });
      await h.obj("start");
      expect(said()).toContain("The objective has no requirements yet");
      await write({
        requirements: [{ text: "Deliver a.txt" }, { text: "Deliver b.txt" }],
        constraints: [{ text: "Write nothing else" }],
        design: [{ title: "Endings", text: "LF" }],
      });
      await decide({ question: "Which line ending?", state: "open" });
      await h.obj("start");
      expect(said()).toContain("Decision D1 is open");
      await decide({ id: "D1", state: "decided", decision: "LF" });
      // Words are about an installed plan.
      h.sendMessage.mockClear();
      for (const words of ["--until P1", "add a notes file"]) {
        await h.obj("start", words);
        expect(said()).toContain("No plan is installed: /obj start alone");
      }
      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(planned).toBe(0);

      choose("Later");
      await h.obj("start");
      expect(planned).toBe(1);
      expect(loadPlan(h.repo, key)).toBeUndefined();
      // The one that waits is shown again, not made again.
      choose("Save plan");
      await h.obj("start");
      expect(planned).toBe(1);
      expect(loadPlan(h.repo, key)?.proposal).toBe(1);
      await h.obj("start");
      expect(said()).toContain(builds);

      // What the user said while it waited for a turn is their last word.
      const meanwhile = async (act: () => Promise<unknown> | unknown) => {
        const before = planned;
        const { waitForIdle } = h.ctx as unknown as { waitForIdle: Mock };
        waitForIdle.mockImplementationOnce(act);
        await h.obj("start");
        expect(said()).toBe(
          "The plan changed meanwhile, so nothing was started. /obj start goes on with it as it is now.",
        );
        return planned - before;
      };
      // Another plan was saved, or one more proposed, and then put off as well.
      expect(
        await meanwhile(() =>
          objectiveStore.installPlan(
            h.repo,
            key,
            objectiveStore.saveProposal(
              h.repo,
              key,
              draft([phase(1, { design: ["G1"] }), phase(2)]),
            ).number,
          ),
        ),
      ).toBe(0);
      choose("Later");
      const pass = () => h.plan(key);
      expect(await meanwhile(pass)).toBe(1);
      const waiting = objectiveStore.pendingProposal(h.repo, key);
      expect(await meanwhile(pass)).toBe(0);
      expect(objectiveStore.pendingProposal(h.repo, key)).toBe(waiting);
      // Approved and installed, whatever then becomes of its build.
      choose("Approve and build");
      await h.obj("start");
      expect(said()).toMatch(
        /^The plan is installed, but its build did not start: No \.orca\/checks\.json/,
      );
      expect(loadPlan(h.repo, key)?.proposal).toBe(waiting);
      planned = 1;

      // Stale: planned again, and nothing is built of it until it is approved.
      const { revisions } = data(
        await h.call("obj_update", { objective: key, read: "objective" }),
      );
      await write(
        { design: [{ id: "G1", title: "Endings", text: "CRLF" }] },
        { design: revisions.design },
      );
      await h.obj("start", "--until P2");
      expect(said()).toMatch(
        /G1 changed under P1.*\/obj start plans it again$/,
      );
      expect(planned).toBe(1);
      choose("Later");
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringMatching(/^Planning again: G1 changed under P1/),
        "info",
      );
      expect(planned).toBe(2);
      expect(loadPlan(h.repo, key)?.proposal).toBe(waiting);
      choose("Save plan");
      await h.obj("start");
      expect(loadPlan(h.repo, key)?.proposal).toBe(4);

      // Blocked: refused until its decision is made, then planned again.
      await decide({ question: "Which name?", state: "open" });
      carried = { executor: { kind: "loop" } };
      for (const id of ["P1", "P2"]) {
        move(id, { state: "active", executor: { kind: "loop" } });
        move(id, { state: "blocked", blockedOn: "D2" });
      }
      await h.obj("start");
      expect(said()).toContain("Decide D2 in the discussion, then /obj start");
      expect(planned).toBe(2);
      await decide({ id: "D2", state: "decided", decision: "a" });
      await h.obj("start");
      expect(planned).toBe(3);
      expect(loadPlan(h.repo, key)?.proposal).toBe(5);

      // An interrupted phase goes on, and what is done has nothing to run.
      move("P1", { state: "active", executor: { kind: "loop" } });
      await h.obj("start");
      expect(said()).toContain(builds);
      expect(planned).toBe(3);
      const commit = git(h.repo.root, "rev-parse", "feature/two-files");
      move("P1", { state: "done", commit });
      move("P2", { state: "active", executor: { kind: "loop" } });
      move("P2", { state: "done", commit });
      await h.obj("start");
      // Final acceptance is still to come: that is a build too.
      expect(said()).toContain(builds);
      objectiveStore.archiveObjective(h.repo, key, {
        outcome: "set-aside",
        at: new Date().toISOString(),
      });
      await h.obj("start");
      expect(said()).toContain("is archived");
      expect(planned).toBe(3);
    } finally {
      await h.stop();
    }
  });
  it("builds the loaded objective with obj_start and /obj start, and says what /obj stop can stop", async () => {
    const building: StageScript = async (request) => {
      const context = contextOf(request) ?? {};
      const item = context.item as
        | { id: string; title: string; files: string[] }
        | undefined;
      switch (request.stage) {
        case "planner":
          return draft() as never;
        case "plan-review":
          return { findings: [] } as never;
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
            declines: [],
          } as never;
        case "code-review":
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
          return (await discussion(request as never)) as never;
      }
    };
    const h = await harness(building);
    vi.spyOn(origin, "userBehind").mockReturnValue(true);
    try {
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective in this conversation"),
        "info",
      );
      await h.begin("Two files");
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
      h.ctx.ui.select = answer((_title, labels) =>
        labels.find((l) => l === "Save plan"),
      );
      await h.plan(key);
      await expect(h.call("obj_start", { objective: key })).rejects.toThrow(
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
        "No build is running for this objective.",
        "info",
      );
      const stateOf = (id: string) =>
        loadPlan(h.repo, key)?.phases.find((p) => p.id === id)?.state;
      const started = data(
        await h.call("obj_start", { objective: key, until: "P1" }),
      );
      expect(started).toMatchObject({
        objective: key,
        status: "started",
        phases: ["P1"],
        adHoc: null,
      });
      // How to stop it, left unanswered, goes when the loop has ended.
      h.ctx.ui.select = (_title, _labels, opts) =>
        new Promise((resolve) =>
          opts?.signal?.addEventListener("abort", () => resolve(undefined)),
        );
      const [, unanswered] = await Promise.all([
        h.obj("stop"),
        h.call("obj_stop", { objective: key }),
      ]);
      expect(data(unanswered)).toMatchObject({ status: "not-running" });
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        "The build has ended already.",
        "info",
      );
      await vi.waitFor(
        () =>
          expect(h.sendMessage.mock.calls.at(-1)?.[0].details.summary).toBe(
            "Build stopped · 1 phase done",
          ),
        { timeout: 20000 },
      );
      expect(stateOf("P1")).toBe("done");
      expect(stateOf("P2")).toBe("pending");
      const [ended, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(delivery.triggerTurn).toBe(false);
      expect(ended.details.request).toBe(
        "The build stopped: Stopped after P1 (--until)",
      );
      expect(contextJson(ended).objective.state).toBe("ready");

      // A small change through the tool builds itself and stops: P2 waits.
      // Its end cannot be sent: the user is told, and nothing goes unhandled.
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      cleanups.push(() => {
        process.off("unhandledRejection", unhandled);
      });
      h.sendMessage.mockImplementationOnce(() => {
        throw new Error("session gone");
      });
      const small = data(
        await h.call("obj_start", {
          objective: key,
          phase: {
            title: "Add notes",
            goal: "notes.txt exists",
            design: [],
            acceptance: [
              { id: "N1", command: "true", args: [], timeout: 10000 },
            ],
          },
        }),
      );
      expect(small).toMatchObject({ phases: ["P3"], adHoc: "P3" });
      await vi.waitFor(
        () =>
          expect(h.sendMessage.mock.calls.at(-1)?.[0].details.request).toBe(
            "The build stopped: Stopped after P3 (--until)",
          ),
        { timeout: 20000 },
      );
      await vi.waitFor(() =>
        expect(h.ctx.ui.notify).toHaveBeenCalledWith(
          "The build stopped (Stopped after P3 (--until)) but the conversation could not be told: session gone. /obj status shows where it stands",
          "warning",
        ),
      );
      // Node reports an unhandled rejection after the microtasks drain.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(stateOf("P3")).toBe("done");
      expect(stateOf("P2")).toBe("pending");

      // Instructions go to the session, which writes the ad-hoc phase.
      await h.obj("start", "--until P3 add a notes file");
      const [adHoc, adHocDelivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(adHocDelivery.triggerTurn).toBe(true);
      expect(adHoc.details.request).toMatch(
        /^The user ran \/obj start --until P3 with instructions: "add a notes file"\. .*obj_start.*until P3/,
      );

      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Build started · P2",
        "info",
      );
      await vi.waitFor(() => expect(stateOf("P2")).toBe("done"), {
        timeout: 20000,
      });
      await vi.waitFor(
        () =>
          expect(h.sendMessage.mock.calls.at(-1)?.[0].details.request).toBe(
            "The build stopped: Every phase is done and final acceptance passed",
          ),
        { timeout: 20000 },
      );
      const stopped = data(await h.call("obj_stop", { objective: key }));
      expect(stopped).toMatchObject({ status: "not-running" });
      // All done, then landed too: nothing is planned and nothing built.
      for (const land of [false, true]) {
        if (land) git(h.bare.main, "merge", "--no-ff", "feature/two-files");
        await h.obj("start");
        expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
          "Orca could not start the build: Every phase is done; nothing to run",
          "error",
        );
      }
    } finally {
      await h.stop();
    }
  }, 60000);
  it("archives the loaded objective with /obj archive, restores it with --undo, and /obj open adds its worktree back", async () => {
    const h = await harness(discussion);
    try {
      await h.begin("--base main Park this");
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
        { signal: expect.any(AbortSignal) },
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
        "Orca cannot archive it: A build holds Park this; stop it first (/obj stop)",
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
      selectObjective(h.repo, key);
      await h.obj("open", "park-this");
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
  it("picks an objective to go into, and loads none into this conversation", async () => {
    const h = await harness(discussion);
    try {
      await h.obj("open");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No objectives. Use /obj new <idea> to start one.",
        "info",
      );
      await h.begin("First idea");
      const key = loadedObjective(h.repo) as string;
      clearSelection();
      h.ctx.ui.custom = approvalUI((component) =>
        setImmediate(() => component.handleInput?.("\r")),
      );
      const sent = h.sendMessage.mock.calls.length;
      await h.obj("open");
      // Without a terminal session of its own there is no going in.
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining(loadObjective(h.repo, key).worktree),
        "warning",
      );
      expect(loadedObjective(h.repo)).toBeUndefined();
      expect(h.sendMessage).toHaveBeenCalledTimes(sent);
    } finally {
      await h.stop();
    }
  });
  it("loads the objective whose worktree the session starts in, with its context for the next turn", async () => {
    const h = await harness(discussion);
    try {
      await h.begin("Switch target");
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
  it("keeps a hosted session on its objective, and says when it is not in its worktree", async () => {
    const h = await harness(discussion);
    try {
      await h.begin("Hosted thing");
      h.flag.objective = loadedObjective(h.repo);
      const setStatus = h.ctx.ui.setStatus as ReturnType<typeof vi.fn>;
      const announced = () =>
        setStatus.mock.calls.flatMap(([key, text]) =>
          key === "orca.pi/objective" && text ? [JSON.parse(text).state] : [],
        );
      // Pi asks both before /new, /resume, a switch and a fork.
      for (const event of ["session_before_switch", "session_before_fork"])
        expect(await hookResult(h, event)).toEqual({ cancel: true });
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("This session belongs to its objective"),
        "warning",
      );
      const shutdown = vi.fn();
      h.ctx.shutdown = shutdown;
      await h.start();
      expect(announced()).toEqual(["failed"]);
      expect(shutdown).toHaveBeenCalledOnce();
      expect(loadedObjective(h.repo)).toBeUndefined();
      h.ctx.cwd = path.join(h.repo.root, "orca-hosted-thing");
      await h.start();
      await vi.waitFor(() =>
        expect(announced().slice(1)).toEqual(["owned", "ready"]),
      );
      expect(loadedObjective(h.repo)).toBe(h.flag.objective);
    } finally {
      await h.stop();
    }
  });
});
