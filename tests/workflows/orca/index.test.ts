import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  MessageRenderer,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, type Mock, vi } from "vitest";
import { askedNow, sentWith, toTell } from "../../../src/core/answers/api.ts";
import wireAnswers from "../../../src/core/answers/index.ts";
import {
  acquireOwnership,
  currentExecutionScope,
} from "../../../src/core/execution/api.ts";
import { setStatusColor } from "../../../src/core/footer/api.ts";
import {
  type CommandDefinition,
  currentRoom,
  DISCUSS_NOTE,
} from "../../../src/core/modal/api.ts";
import {
  attachRoomHost,
  detachRoomHost,
  targetOf,
} from "../../../src/core/modal/room.ts";
import { setupFile } from "../../../src/core/provision/api.ts";
import { postDraft, settleDraft } from "../../../src/session/github/draft.ts";
import * as origin from "../../../src/session/origin/api.ts";
import wireOrigin from "../../../src/session/origin/index.ts";
import { Background } from "../../../src/session/spawn/background.ts";
import { refreshWorktrees } from "../../../src/session/worktrees/api.ts";
import { checksFile } from "../../../src/workflows/orca/checks.ts";
import { NO_OBJECTIVE } from "../../../src/workflows/orca/commands.ts";
import { stages } from "../../../src/workflows/orca/contracts.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import {
  type ActiveLoop,
  type LoopDeps,
  LoopExecutor,
} from "../../../src/workflows/orca/loop.ts";
import type { Phase } from "../../../src/workflows/orca/objective.ts";
import { hubPrompt } from "../../../src/workflows/orca/objective-child.ts";
import {
  ObjectiveOwner,
  ObjectiveUnavailable,
  sessionLock,
} from "../../../src/workflows/orca/objective-owner.ts";
import {
  installApproved,
  waitingPlan,
} from "../../../src/workflows/orca/objective-planning.ts";
import { SpikeRunner } from "../../../src/workflows/orca/objective-spike.ts";
import * as objectiveStore from "../../../src/workflows/orca/objective-store.ts";
import {
  loadObjective,
  loadPlan,
  loadSpikes,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  objectiveListing,
  objectiveStanding,
} from "../../../src/workflows/orca/objective-view.ts";
import * as planValidation from "../../../src/workflows/orca/plan-validation.ts";
import { refusals } from "../../../src/workflows/orca/refusals.ts";
import * as retiredChecks from "../../../src/workflows/orca/retired-checks.ts";
import * as runtime from "../../../src/workflows/orca/runtime.ts";
import {
  clearSelection,
  loadedObjective,
  selectObjective,
} from "../../../src/workflows/orca/selection.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import {
  indicatorColor,
  standingText,
} from "../../../src/workflows/orca/status.ts";
import { theme } from "../../core/conversation/fixture.ts";
import { commitFile, git } from "../../core/worktree/fixture.ts";
import { it } from "../../shard.ts";
import {
  approvalUI,
  contextOf,
  decline,
  fixture,
  options,
  type StageScript,
  scriptRunner,
} from "./fixture.ts";
import { draft, ordering, phase } from "./objective-fixture.ts";

// The builds here ask git hundreds of times: not through the gate.
// As it is, and heard: what the wiring registers with the footer is asserted.
vi.mock("../../../src/core/footer/api.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/core/footer/api.ts")>();
  return { ...actual, setStatusColor: vi.fn(actual.setStatusColor) };
});
vi.mock("../../../src/core/execution/api.ts", async (importOriginal) => {
  const { gitUngated } = await import("../../core/execution/ungated.ts");
  return gitUngated(await importOriginal());
});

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
    approaches: [],
  }) as never;
async function harness(agent: StageScript | StageRunner = research) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  // Health keeps what is about Orca under the home: never the machine's own.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orca-index-home-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<
    string,
    Parameters<ExtensionAPI["registerCommand"]>[1]
  >();
  /** What hears that a message reaches the model: who asked for what, and when. */
  const begun: ((event: unknown, ctx: ExtensionContext) => void)[] = [];
  /** What hears that the run is over: nobody is behind what comes next. */
  const over: (() => void)[] = [];
  wireOrigin({
    on: (name: string, handler: (event: unknown) => void) => {
      if (name === "message_start") begun.push(handler);
      if (name === "agent_settled") over.push(handler as () => void);
    },
  } as unknown as ExtensionAPI);
  /** Pi asks each of these in turn, until one takes the message. */
  const inputs: ((event: unknown, ctx: ExtensionContext) => unknown)[] = [];
  const hooks = new Map<
    string,
    (event: never, ctx: ExtensionContext) => Promise<void>
  >();
  /** The messages that reached the model, as the session has them. */
  const reached: { type: "message"; message: object }[] = [];
  f.ctx.sessionManager = {
    ...f.ctx.sessionManager,
    getLeafId: () => null,
    getBranch: () => reached,
    getSessionFile: () => undefined,
    getSessionId: () => "test-session",
    buildContextEntries: () =>
      appendEntry.mock.calls.map(([customType, data]) => ({
        type: "custom",
        customType,
        data,
      })),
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
    ) => {
      hooks.set(name, handler);
      if (name === "input") inputs.push(handler as never);
      if (name === "message_start") begun.push(handler as never);
    },
    sendMessage,
    sendUserMessage,
    registerFlag: vi.fn(),
    getFlag: () => flag.objective,
    getActiveTools: () => [...tools.keys()],
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerToolRenderer: vi.fn(),
    appendEntry,
  } as unknown as ExtensionAPI;
  /** Loads the extension, again too: what a next session begins with. */
  const rewire = () => {
    inputs.length = 0;
    begun.length = 1;
    wireAnswers(pi);
    wireOrca(pi, { agent: scriptRunner(agent), home });
  };
  rewire();
  const call = async (name: string, params: unknown, signal?: AbortSignal) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Missing tool ${name}`);
    return tool.execute(
      "test",
      params,
      signal,
      undefined,
      f.ctx as ExtensionToolContext,
    );
  };
  const command = (name: string, args = "") =>
    commands.get(name)?.handler(args, f.ctx as ExtensionCommandContext);
  /** `/orca <verb> <args>` through the registered handler. */
  const orca = (verb: string, args = "") =>
    command("orca", args === "" ? verb : `${verb} ${args}`);
  /** `/health <verb> <args>` through the registered handler. */
  const health = (verb: string, args = "") =>
    command("health", args === "" ? verb : `${verb} ${args}`);
  /** `/obj <verb> <args>` through the registered handler. */
  const obj = (verb: string, args = "") =>
    command("obj", args === "" ? verb : `${verb} ${args}`);
  /** `/obj new <args>`, then its objective loaded here, as in its worktree. */
  const begin = async (args: string) => {
    // No terminal, which would make it a hub with sessions to launch.
    if (!started) {
      const { mode } = f.ctx;
      Object.assign(f.ctx, { mode: "rpc" });
      await start();
      Object.assign(f.ctx, { mode });
    }
    const before = objectiveStore.objectiveKeys(f.repo);
    await obj("new", args);
    const key = objectiveStore
      .objectiveKeys(f.repo)
      .find((k) => !before.includes(k));
    if (key === undefined) throw new Error("No objective was created");
    selectObjective(f.repo, key);
    await obj("open", key);
    expect(loadedObjective(f.repo)).toBe(key);
    return key;
  };
  /** `obj_plan`, and what the conversation is told of the plan that waits then. */
  const plan = async (key: string, feedback?: string) => {
    const before = sendMessage.mock.calls.length;
    // What it is to change is theirs to say.
    const says = feedback !== undefined && !origin.userBehind();
    if (says) reaches({ role: "user", content: feedback });
    const started = data(
      await call("obj_plan", { objective: key, ...(feedback && { feedback }) }),
    );
    if (says) settle();
    // One that waits already is only shown, and the call's result says so.
    if (started.status === "shown again") return { shown: started };
    expect(started).toMatchObject({ objective: key, status: "started" });
    await vi.waitFor(() =>
      expect(sendMessage.mock.calls.length).toBeGreaterThan(before),
    );
    const [message, delivery] = sendMessage.mock.calls.at(-1) ?? [];
    expect(message.content).toMatch(
      /^\[Orca\] The planning is over\. Plan \d+ is in the chat now/,
    );
    return { message, delivery };
  };
  /** What a client over RPC sends arrives: queued, it reaches no model yet. */
  const queue = async (text: string, source = "rpc") => {
    for (const input of inputs)
      expect(await input({ type: "input", source, text }, f.ctx)).toBeFalsy();
  };
  /** The same for one that reaches the model at once: the user is behind what it does next. */
  const send = async (text: string, source = "rpc") => {
    await queue(text, source);
    reaches({ role: "user", content: text });
  };
  /** `message`, written now, reaches the model. */
  const reaches = (message: object) => {
    const written = { timestamp: Date.now(), ...message };
    reached.push({ type: "message", message: written });
    for (const hears of begun) hears({ message: written }, f.ctx);
  };
  /**
   * The user says `words` with what the chat shows before them, and the model
   * calls `obj_start` for it: the approval of a plan that waits.
   */
  const go = async (key: string, words = "go", params: object = {}) => {
    await send(words);
    return data(await call("obj_start", { objective: key, ...params }));
  };
  /** The model's reply is over: the next turn is nobody's until a message says so. */
  const settle = () => over[0]();
  // As in a new session, whatever message the test before this one ended with.
  settle();
  /** Where an approval comes to in a repository without checks: installed, and its build refused. */
  const installs = async (key: string, words?: string) => {
    await expect(go(key, words)).rejects.toThrow(
      /^Plan \d+ is installed, but its build did not start: This repository has no checks yet, and a build needs them: \/health setup works them out\. Once that is settled, \/obj start builds it\.$/,
    );
    settle();
  };
  /** The notices in the chat. */
  const notices = () =>
    appendEntry.mock.calls
      .filter(([type]) => type === "obj:notice")
      .map(([, value]) => (value as { text: string }).text);
  /** The plans posted in the chat, by the question they end with. */
  const posted = () =>
    appendEntry.mock.calls
      .filter(([type]) => type === "orca:document")
      .map(([, value]) => value as { question?: string; summary: string })
      .filter(({ question }) => question !== undefined);
  let started = false;
  const start = (reason = "startup") => {
    started = true;
    return hooks.get("session_start")?.(
      { type: "session_start", reason } as never,
      f.ctx,
    );
  };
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
    queue,
    send,
    reaches,
    go,
    settle,
    installs,
    notices,
    posted,
    rewire,
    command,
    orca,
    health,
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

/** The `/name` command as the modal registry holds it. */
function modalCommand(name: string): CommandDefinition {
  const registry = (
    globalThis as Record<
      symbol,
      { commands: Map<string, CommandDefinition> } | undefined
    >
  )[REGISTRY_KEY];
  const command = registry?.commands.get(name);
  if (command === undefined) throw new Error(`/${name} is not registered`);
  return command;
}

import {
  fileSignal,
  healthDir,
  readMarks,
  writeEntry,
} from "../../../src/workflows/orca/health-store.ts";

describe("Orca commands and conversation tools", () => {
  const verbs = {
    obj: [
      "new",
      "open",
      "close",
      "start",
      "stop",
      "status",
      "spike",
      "archive",
      "help",
    ],
    orca: ["init", "config", "help"],
    health: ["status", "setup", "fix", "done", "dismiss", "reopen", "help"],
  };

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
      ).toEqual(["init", "config", null]);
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
          `Unknown verb "${verb}". Verbs: ${verbs.orca.join(", ")}`,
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
          `Unknown verb "${verb}". Verbs: ${verbs.obj.join(", ")}`,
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
      expect((await completeObj(""))?.map((item) => item.value)).toEqual(
        verbs.obj,
      );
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
      expect((await complete(""))?.map((item) => item.value)).toEqual(
        verbs.orca,
      );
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
  it("registers the objective tools and checks the commands and tools in the shipped prompts", async () => {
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
        "health_answer",
        "health_fix",
        "health_look",
        "health_mark",
        "health_signal",
        "obj_archive",
        "obj_context",
        "obj_decide",
        "obj_interview",
        "obj_investigate",
        "obj_plan",
        "obj_research",
        "obj_settle",
        "obj_spike",
        "obj_start",
        "obj_stop",
        "obj_update",
        "orca_config",
      ]);
      const prompt = (file: string) =>
        fs
          .readFileSync(
            new URL(`../../../src/workflows/orca/${file}.md`, import.meta.url),
            "utf8",
          )
          .replace(/\s+/g, " ");
      const conversation = prompt("conversation");
      const interview = prompt("interview");
      // The hub's own test checks its tools against a live Pi session.
      for (const text of [conversation, interview, prompt("hub")]) {
        for (const [, command, verb] of text.matchAll(
          /[/:](obj|orca|health) (\w+)/g,
        ))
          expect(verbs[command as keyof typeof verbs], command).toContain(verb);
      }
      for (const text of [conversation, interview]) {
        const named = new Set(
          [...text.matchAll(/\b(?:obj|orca|hub|health)_[a-z_]+\b/g)].map(
            ([name]) => name,
          ),
        );
        expect(named.size).toBeGreaterThan(0);
        for (const name of named) expect(names).toContain(name);
      }
      const actions = conversation.split("## Actions")[1]?.split("## ")[0];
      for (const action of [
        "obj_investigate",
        "obj_spike",
        "obj_interview",
        "obj_start",
        "obj_plan",
      ])
        expect(actions).toContain(action);

      // Decisions left to the model that schema validation cannot enforce.
      expect(conversation).toContain("you never give one for them");
      expect(conversation).toContain("Each variant is judged on its own");
      expect(conversation).toContain("what they approved becomes requirements");
      expect(conversation).toContain(
        "what they rejected becomes a decided decision",
      );
      expect(conversation).toContain("Ask for no second confirmation");
      expect(conversation).toContain(
        "that is no approval. Answer it, call no tool that builds",
      );
      expect(conversation).toContain(
        "“Plan it” alone approves nothing".replace(/[“”]/g, '"'),
      );
    } finally {
      await h.stop();
    }
  });
  it("hands /orca and /obj their commands' verb tables, help included, and dispatches through the session", async () => {
    const h = await harness();
    try {
      await h.start();
      for (const name of ["orca", "obj"])
        expect(modalCommand(name).verbs?.()?.leadingArgument).toBeUndefined();
      expect(modalCommand("orca").verbs?.()?.names).toEqual(verbs.orca);
      expect(modalCommand("obj").verbs?.()?.names).toEqual(verbs.obj);
      modalCommand("obj").execute(
        "status",
        h.ctx,
        targetOf(undefined, () => {}),
      );
      expect(modalCommand("health").verbs?.()?.names).toEqual(verbs.health);
      modalCommand("health").execute(
        "status",
        h.ctx,
        targetOf(undefined, () => {}),
      );
      // Both are called, with the key that gave them: neither goes through Pi's queue.
      expect(h.sendUserMessage).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(h.ctx.ui.notify).toHaveBeenCalledWith(NO_OBJECTIVE, "info"),
      );
      await vi.waitFor(() =>
        expect(h.appendEntry).toHaveBeenCalledWith(
          "health:notice",
          expect.objectContaining({
            closed: expect.stringMatching(/^Builds cannot start: /),
          }),
        ),
      );
    } finally {
      await h.stop();
    }
  });
  it("ends the marks of a health item in the order they were asked for", async () => {
    const h = await harness();
    try {
      const dir = healthDir(h.repo.storage);
      const entry = writeEntry(
        dir,
        fileSignal(dir, { from: { kind: "orca" }, what: "lint failed" }),
        {
          about: "project",
          title: "The lint check reads a stale cache",
          cause: "The lint check reads a stale cache",
          improvement: "Clear it",
          evidence: [],
          orca: "0.1.1",
          repository: h.repo.root,
        },
      );
      // The first asks git longer than the second: it still ends first.
      const run = h.exec.getMockImplementation() as ExtensionAPI["exec"];
      h.exec.mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => setImmediate(resolve));
        return run(...args);
      });
      const asked = [
        h.health("dismiss", entry.id),
        h.health("reopen", entry.id),
        h.health("done", entry.id),
        h.health("reopen", entry.id),
        h.health("dismiss", entry.id),
      ];
      await Promise.all(asked);
      expect(readMarks(dir).get(entry.id)?.decided?.state).toBe("dismissed");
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
          [...stages, "setup", "spike", "health"].flatMap((stage) => [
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
      for (const row of [...stages, "setup", "spike", "health"])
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
      const key = await h.begin("--base main Add retry backoff");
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
      const key = await h.begin("--base main Add retry backoff");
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
        faked: [],
      });
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalled());
      const [message, options] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(message.details.summary).toBe("S1 yes · Streams?");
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
  it("has a spike wait for the user's judgement, holds the plan meanwhile, and ends it only with their words", async () => {
    const found = {
      verdict: "yes",
      answer: "The mock reads well",
      tried: [],
      learned: [],
      limits: [],
      faked: ["the list is hardcoded"],
      look: "open mock.html",
    };
    const agent = vi.fn<StageRunner>(async (request) =>
      request.stage === "spike" ? (found as never) : research(request),
    );
    const h = await harness(agent as StageRunner);
    const behind = vi.spyOn(origin, "userBehind").mockReturnValue(false);
    const last = () => vi.mocked(h.ctx.ui.notify).mock.calls.at(-1)?.[0];
    try {
      const key = await h.begin("--base main Add retry backoff");
      const spike = (args: object) =>
        h.call("obj_spike", { objective: key, ...args });
      // Which of the four it is has to be plain.
      for (const [args, refusal] of [
        [{}, "A new spike needs its `question`"],
        [{ feedback: "Bluer" }, "name it in `spike`"],
        [{ judgement: "Fine" }, "name it in `spike`"],
        [{ spike: "S1", question: "Other?" }, "keeps its question"],
        [{ spike: "S1", judge: true, feedback: "Bluer" }, "keeps its question"],
        [{ spike: "S1" }, "not none"],
        [
          { spike: "S1", feedback: "Bluer", judgement: "Fine" },
          "not more than one",
        ],
        [{ spike: "S1", feedback: "Bluer", stop: true }, "not more than one"],
        [{ stop: true }, "name it in `spike`"],
        [{ spike: "S1", judgement: "Fine", minutes: 5 }, "ends the spike"],
        [{ spike: "S1", stop: true, model: "openai/a" }, "ends the spike"],
        [{ spike: "S1", feedback: "Bluer" }, "The objective has no spike S1"],
      ] as const)
        await expect(spike(args)).rejects.toThrow(refusal);
      expect(loadSpikes(h.repo, key)).toEqual([]);
      h.sendMessage.mockClear();
      expect(
        data(await spike({ question: "Reads well?", judge: true })),
      ).toMatchObject({
        status: "started",
        spike: "S1",
        next: expect.stringContaining("waits"),
      });
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalled());
      const [message, options] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(message.details.summary).toBe("S1 waits for you · Reads well?");
      expect(message.content).toContain(
        "Spike S1 waits for your judgement (yes: The mock reads well)",
      );
      expect(message.content).toContain("never give one for them");
      expect(message.content).toContain("Spikes: S1 waits for you");
      expect(options).toMatchObject({ triggerTurn: true });
      const [waiting] = loadSpikes(h.repo, key);
      expect(waiting).toMatchObject({ state: "waiting", judge: true });
      expect(message.content).toContain(waiting.worktree);
      expect(data(await h.call("obj_context", {})).objective).toMatchObject({
        spikes: [
          {
            id: "S1",
            state: "waiting",
            look: "open mock.html",
            worktree: waiting.worktree,
          },
        ],
      });
      // It is no work that runs: nothing here would be stopped with the session.
      expect(
        await h.commands.get("obj")?.getArgumentCompletions?.("spike stop "),
      ).toMatchObject([{ label: "S1" }]);
      // No plan while it waits, by the tool or by the user's own command.
      await h.call("obj_update", {
        objective: key,
        write: {
          outcome: "Retry with backoff",
          requirements: [{ text: "Back off" }],
        },
      });
      await expect(h.call("obj_plan", { objective: key })).rejects.toThrow(
        /Spike S1 waits for the user's judgement.*with `endSpikes`/,
      );
      await h.obj("start");
      await vi.waitFor(() =>
        expect(last()).toContain("Spike S1 waits for the user's judgement"),
      );
      // The model never judges for them.
      await expect(
        spike({ spike: "S1", judgement: "Looks fine to me" }),
      ).rejects.toThrow("only the user judges a spike");
      expect(loadSpikes(h.repo, key)[0]).toMatchObject({ state: "waiting" });
      // Their feedback has it go on, in any turn.
      expect(
        data(await spike({ spike: "S1", feedback: "Bluer", minutes: 7 })),
      ).toMatchObject({ status: "continued", spike: "S1", minutes: 7 });
      await vi.waitFor(() =>
        expect(loadSpikes(h.repo, key)[0]).toMatchObject({
          state: "waiting",
          turns: 2,
          feedback: ["Bluer"],
        }),
      );
      behind.mockReturnValue(true);
      const ended = data(
        await spike({ spike: "S1", judgement: "The blue one. Skip the rest." }),
      );
      expect(ended).toMatchObject({
        status: "ended",
        spike: "S1",
        judgement: "The blue one. Skip the rest.",
      });
      const [judged] = loadSpikes(h.repo, key);
      expect(judged).toMatchObject({
        state: "done",
        judgement: "The blue one. Skip the rest.",
      });
      expect(judged.worktree).toBeUndefined();
      expect(
        fs.readdirSync(h.repo.root).filter((name) => name.includes("spike")),
      ).toEqual([]);
      // One the user ends by their command has no judgement.
      await spike({ question: "And the other?", judge: true });
      await vi.waitFor(() =>
        expect(h.sendMessage.mock.calls.at(-1)?.[0].details.summary).toBe(
          "S2 waits for you · And the other?",
        ),
      );
      h.sendMessage.mockClear();
      await h.obj("spike", "stop S2");
      expect(last()).toBe("Spike S2 ended without a judgement");
      expect(loadSpikes(h.repo, key)[1]).toMatchObject({ state: "done" });
      expect(loadSpikes(h.repo, key)[1].judgement).toBeUndefined();
      expect(h.sendMessage.mock.calls[0][0].details).toEqual({
        summary: "S2 ended",
      });
      expect(h.sendMessage.mock.calls[0][0].content).toContain(
        "without judging it",
      );
      expect(h.sendMessage.mock.calls[0][1]).toMatchObject({
        triggerTurn: false,
      });
    } finally {
      await h.stop();
    }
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
      const key = await h.begin("--base main Add retry backoff");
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
        faked: [],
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
  });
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
          faked: [],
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
      const key = await h.begin("--base main Add retry backoff");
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
        summary: "S1 stopped",
      });
      expect(message.content).toContain("its question is still open");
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
        "S3 yes · Done?",
      );
      expect(states()).toEqual(["abandoned", "running", "done"]);
      // Another objective's spike is not the loaded one's to stop, nor the
      // loaded one's for the footer to name.
      const footer = () =>
        vi
          .mocked(h.ctx.ui.setStatus)
          .mock.calls.findLast(([name]) => name === "spikes")?.[1];
      expect(footer()).toBe("⠋ orca spike S2");
      await h.begin("--base main Another idea");
      expect(footer()).toBeUndefined();
      expect(await offered("stop ")).toEqual([]);
      await h.obj("spike", "stop S2");
      expect(last()).toBe("The loaded objective has no spike S2.");
      // An end that cannot be recorded: the conversation still learns that
      // no findings come.
      const other = loadedObjective(h.repo) as string;
      await h.call("obj_spike", { objective: other, question: "Lost?" });
      expect(footer()).toBe("⠋ orca spike S1");
      await vi.waitFor(() => expect(spiking).toBe(4));
      vi.spyOn(objectiveStore, "endSpike").mockImplementation(() => {
        throw new Error("records busy");
      });
      h.sendMessage.mockClear();
      await h.obj("spike", "stop S1");
      expect(h.sendMessage.mock.calls[0][0].content).toContain(
        "Its end could not be fully recorded",
      );
      vi.mocked(objectiveStore.endSpike).mockRestore();
      // Still on record as running, and nobody runs it: the stop settles
      // it, as its turn had ended.
      await h.obj("spike", "stop S1");
      expect(last()).toBe(
        "Spike S1 has ended already (abandoned: Stopped by the user).",
      );
    } finally {
      drained();
      await h.stop();
    }
  });
  it("hands the model a spec interview with obj_interview", async () => {
    const h = await harness();
    try {
      const key = await h.begin("--base main Add retry backoff");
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
      const key = await h.begin("A new idea");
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
  it("speaks for the objective in the chat: Obj on its context lines, tool rows and notices, Orca on the repository's", async () => {
    const h = await harness();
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
      const line = " Obj      Loaded · Add retry backoff";
      expect(rows(false)).toEqual([line]);
      // What the model was asked is not the user's to read, opened either.
      expect(rows(true)).toEqual([line]);
      for (const [name, title] of [
        ["obj_plan", "Plan"],
        ["obj_update", "Update"],
        ["obj_start", "Start"],
      ])
        expect(
          h.tools
            .get(name)
            ?.renderCall?.({ write: {} } as never, theme, {
              state: {},
              args: { write: {} },
              outputPad: 1,
              isPartial: true,
            } as never)
            .render(80)
            .map((line) => line.trimEnd()),
        ).toEqual([` Obj    … ${title}`]);
      // Notices: the objective's type is Obj's, the repository's
      // (and every entry an older session wrote) Orca's.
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
      expect(entry("obj:notice", notice)).toMatch(/^ Obj {2}/);
      expect(entry("orca:notice", notice)).toMatch(/^ Orca {2}/);
      // What sets the repository up and fixes it speaks as health.
      expect(entry("health:notice", notice)).toMatch(/^ Health {2}/);
      expect(
        entry("orca:document", {
          title: "Plan",
          summary: "Body",
          source: "objective",
        }),
      ).toMatch(/^ Obj {2}/);
      expect(
        entry("orca:document", {
          title: "Install worktree provisioning",
          summary: "Body",
        }),
      ).toMatch(/^ Orca {2}/);
    } finally {
      await h.stop();
    }
  });
  /** A setup agent whose script and check prove at once. */
  const proposes: StageRunner = async (request) => {
    if (request.stage !== "setup") throw new Error(request.stage);
    return {
      outcome: "derived",
      candidate: "echo installing\n",
      check: "test -f README.md",
      sources: ["README.md"],
      checks: [
        {
          id: "readme",
          run: "test -f README.md",
          timeout: 30,
          gate: "phase",
        },
      ],
      checkSources: ["README.md"],
      report: {
        whatItDoes: "Nothing much.",
        excluded: "",
        warmCost: "",
        concurrency: "",
        secretsExpected: "",
        openQuestions: "",
        checks: "",
      },
    } as never;
  };
  it("has the model look at health freely, and fix or mark an item only when the user asked", async () => {
    const h = await harness(proposes);
    const behind = vi.spyOn(origin, "userBehind").mockReturnValue(false);
    const text = (result: { content: unknown }) =>
      (result.content as { text: string }[])[0]?.text ?? "";
    try {
      await h.start();
      const dir = healthDir(h.repo.storage);
      const entry = writeEntry(
        dir,
        fileSignal(dir, { from: { kind: "orca" }, what: "lint failed" }),
        {
          about: "environment",
          title: "The lint check reads a stale cache",
          cause: "The lint check reads a stale cache",
          improvement: "Clear it",
          evidence: [],
          orca: "0.1.1",
          repository: h.repo.root,
        },
      );
      const chat = () => h.appendEntry.mock.calls.length;
      const before = chat();
      // A look is the model's own, in any turn, and leaves the chat as it was.
      const all = text(await h.call("health_look", {}));
      expect(all).toContain("Builds cannot start");
      expect(all).toContain(`/health fix ${entry.id}`);
      const one = text(await h.call("health_look", { id: entry.id }));
      expect(one).toContain(`${entry.id} · open · about this machine`);
      expect(one).toContain("Suggested change: Clear it.");
      expect(one).toContain(`Its fix: /health fix ${entry.id} shows it.`);
      // Every id is in the answer, also of what the report only counts.
      expect(all).toContain(
        `  ${entry.id} · open · The lint check reads a stale cache`,
      );
      expect(all).toContain(
        "  checks · open, and keeps builds from starting · ",
      );
      // A name that is not in the list is an answer, and no failed row.
      expect(text(await h.call("health_look", { id: "H-none" }))).toContain(
        "nothing in the list is called H-none",
      );
      expect(chat()).toBe(before);
      expect(h.ctx.ui.notify).not.toHaveBeenCalled();

      // What acts does so for the user's word alone.
      const done = () => h.call("health_mark", { mark: "done", id: entry.id });
      const setUp = () => h.call("health_fix", { id: "setup" });
      await expect(done()).rejects.toThrow(refusals.healthNotAsked.model);
      await expect(setUp()).rejects.toThrow(refusals.healthNotAsked.model);
      expect(readMarks(dir).get(entry.id)?.decided).toBeUndefined();
      expect(h.posted()).toEqual([]);

      behind.mockReturnValue(true);
      // What a fix asks shows in the hub alone: an objective's session runs none.
      h.flag.objective = "20260102-100000-two-files";
      await expect(setUp()).rejects.toThrow(refusals.healthInHub.model);
      h.flag.objective = undefined;
      const marked = await done();
      expect(marked.details).toMatchObject({
        summary: `Marked done: ${entry.id}. It comes back if the same problem is seen again.`,
      });
      expect(readMarks(dir).get(entry.id)?.decided?.state).toBe("done");
      // What is settled is offered only its way back.
      const settled = text(await h.call("health_look", { id: entry.id }));
      expect(settled).toContain(`${entry.id} · marked done · `);
      expect(settled).toContain(`To open it again: /health reopen ${entry.id}`);
      expect(settled).not.toContain("/health done");
      // A fix installs nothing: what it proposes waits for the user's reply.
      const fixed = text(await setUp());
      expect(h.posted()).toMatchObject([
        { title: "Install this setup script and these checks?" },
      ]);
      expect(fixed).toContain(
        "Put before the user in the chat, where their reply answers it: Install this setup script and these checks?",
      );
      expect(fs.existsSync(setupFile(h.bare.root))).toBe(false);

      // An entry about the project is fixed by an objective, which the hub's
      // own tool makes: this one hands its idea on and moves the user nowhere.
      const project = writeEntry(
        dir,
        fileSignal(dir, { from: { kind: "orca" }, what: "tests are slow" }),
        {
          about: "project",
          title: "The tests start a server each",
          cause: "The tests start a server each",
          improvement: "Share one",
          evidence: [],
          orca: "0.1.1",
          repository: h.repo.root,
        },
      );
      const objectives = () =>
        fs.readdirSync(h.repo.root).filter((name) => name.startsWith("orca-"));
      const before2 = objectives();
      const handed = text(await h.call("health_fix", { id: project.id }));
      expect(JSON.parse(handed).result).toMatch(
        /^Nothing was started: an objective fixes this report\.\nYou make it: call hub_new with an idea that begins with what is to be fixed, in a line of your own, and then has the data below as it is, which a validator wrote\. The report stays open until the user marks it\.\n\{"title":"Fix: The tests start a server each",/,
      );
      expect(objectives()).toEqual(before2);
      expect(readMarks(dir).get(project.id)?.decided).toBeUndefined();
      expect(currentRoom()).toBeUndefined();

      // A mark that waits behind another begins nothing once its run was stopped.
      const stopped = new AbortController();
      const first = h.health("reopen", entry.id);
      const late = h.call(
        "health_mark",
        { mark: "dismiss", id: entry.id },
        stopped.signal,
      );
      stopped.abort(new Error("stopped"));
      await expect(late).rejects.toThrow("stopped");
      await first;
      await h.health("status");
      expect(readMarks(dir).get(entry.id)?.decided).toBeUndefined();
    } finally {
      await h.stop();
    }
  });
  it("runs a fix for the model outside the hub as the command does", async () => {
    const h = await harness(proposes);
    vi.spyOn(origin, "userBehind").mockReturnValue(true);
    // No terminal: this session hosts no objective.
    Object.assign(h.ctx, { mode: "rpc" });
    try {
      await h.start();
      await h.call("health_fix", { id: "init" });
      expect(h.posted()).toMatchObject([
        { title: "Install this setup script and these checks?" },
      ]);
    } finally {
      await h.stop();
    }
  });
  it("reads the settings freely, and changes them only on the user's word", async () => {
    const h = await harness();
    const file = path.join(h.repo.root, ".orca", "configs", "orca.json");
    const stored = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const config = async (params: object) =>
      data(await h.call("orca_config", params));
    const behind = vi.spyOn(origin, "userBehind").mockReturnValue(false);
    try {
      await h.start();
      expect(await config({})).toMatchObject({
        stages: { research: { harness: "pi", model: "fake/model" } },
        checksAtOnce: 1,
        defaultWorktree: null,
      });
      expect(await config({ stage: "research" })).toMatchObject({
        stages: { research: { model: "fake/model" } },
        offered: { models: expect.arrayContaining(["inherit", "fake/other"]) },
      });
      const changes = {
        stage: "research",
        model: "fake/other",
        thinking: "high",
        checksAtOnce: 2,
        defaultWorktree: "feature",
      };
      for (const one of [
        changes,
        { checksAtOnce: 2 },
        { defaultWorktree: "feature" },
      ])
        await expect(config(one)).rejects.toThrow(
          refusals.configNotAsked.model,
        );
      expect(fs.existsSync(file)).toBe(false);

      behind.mockReturnValue(true);
      expect(await config(changes)).toMatchObject({
        saved: [
          "research runs on pi · fake/other · high",
          "checks at once: 2",
          "Default worktree: feature",
        ],
        checksAtOnce: 2,
        defaultWorktree: "feature",
      });
      expect(stored()).toEqual({
        "research.model": "fake/other",
        "research.thinking": "high",
        "checks.atOnce": "2",
      });
      // A level alone, which the command line has no words for.
      await config({ stage: "research", thinking: "low" });
      expect(stored()["research.thinking"]).toBe("low");
      // Back to the default row's, which is said of each value.
      expect(await config({ stage: "research" })).toMatchObject({
        stages: { research: { own: ["model", "thinking"] } },
        offered: { harnesses: expect.arrayContaining(["inherit", "pi"]) },
      });
      await config({ stage: "research", harness: "claude" });
      expect(stored()["research.harness"]).toBe("claude");
      const again = await config({
        stage: "research",
        harness: "inherit",
        model: "inherit",
        thinking: "inherit",
      });
      expect(again.stages.research).toMatchObject({ harness: "pi", own: [] });
      await expect(
        config({ stage: "default", harness: "inherit" }),
      ).rejects.toThrow("it is what the others inherit from");
      // Nothing is saved where the rest cannot be.
      await expect(
        config({ checksAtOnce: 3, defaultWorktree: "nope" }),
      ).rejects.toThrow(
        /^Nothing was saved: unknown worktree "nope"; there is .*feature/,
      );
      // All of it or none, and what there is instead.
      await expect(
        config({ stage: "research", model: "fake/othr", checksAtOnce: 3 }),
      ).rejects.toThrow(
        /unknown model "fake\/othr" on pi.*\nNothing was saved\.\nOffered there: .*fake\/other/,
      );
      await expect(config({ model: "fake/other" })).rejects.toThrow(
        "`stage` is missing",
      );
      await expect(
        config({ stage: "research", checksAtOnce: 3 }),
      ).rejects.toThrow("`stage` needs a harness, a model or a thinking level");
      expect(stored()["checks.atOnce"]).toBe("2");
    } finally {
      await h.stop();
    }
  });
  it("installs what the doctor proposed only for a reply that was sent with the proposal in the chat, in a later session too", async () => {
    const h = await harness(proposes);
    Object.assign(h.ctx, { mode: "rpc" });
    try {
      await h.start();
      // What the user wrote before the proposal came answers nothing of it.
      await h.queue("yes, install both");
      await h.health("setup");
      const [asked] = h.posted();
      expect(asked).toMatchObject({
        source: "health",
        title: "Install this setup script and these checks?",
      });
      expect(askedNow()).toBe(asked.question);
      // The model hears of it with the next message, and by no turn.
      expect(toTell()).toEqual([expect.stringContaining("health_answer")]);
      const installed = () => [
        fs.existsSync(setupFile(h.bare.root)),
        fs.existsSync(checksFile(h.bare.root)),
      ];
      const install = () => h.call("health_answer", { reply: "install-both" });
      // The model's own idea installs nothing.
      await expect(install()).rejects.toThrow(refusals.doctorNotAsked.model);
      h.reaches({ role: "user", content: "yes, install both" });
      await expect(install()).rejects.toThrow(refusals.doctorUnseen.model);
      h.settle();
      expect(installed()).toEqual([false, false]);

      // A new session asks again from the record, without posting it twice.
      await h.stop();
      h.rewire();
      await h.start();
      expect(h.posted()).toHaveLength(1);
      expect(askedNow()).toBe(asked.question);
      await h.send("install only the checks");
      const result = await h.call("health_answer", { reply: "install-checks" });
      expect(result.details).toMatchObject({
        summary: "Installed",
        told: true,
      });
      expect(installed()).toEqual([false, true]);
      expect(askedNow()).toBeUndefined();
      // The same message installs nothing more.
      await expect(install()).rejects.toThrow(
        refusals.doctorNothingWaits.model,
      );
    } finally {
      await h.stop();
    }
  });

  it("names in a tool's row the models of the agents it ran, and none for the session's own work", async () => {
    const h = await harness();
    try {
      await h.orca("config", "research fake/other");
      const key = await h.begin("--base main Add retry backoff");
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
      // A write spawns nothing: the session's model did its work, and goes unnamed.
      const updated = await call("obj_update", {
        objective: key,
        write: { title: "Backoff" },
      });
      expect(updated?.details).toEqual({ summary: "Spec · title changed" });
      // The row reads what the result's renderer stored in its state.
      const titled = (name: string, args: unknown, result: unknown) => {
        const tool = h.tools.get(name);
        const context = {
          state: {},
          args,
          outputPad: 1,
          isPartial: false,
          isError: false,
          expanded: false,
        } as never;
        const parts = [
          tool?.renderCall?.(args as never, theme, context),
          tool?.renderResult?.(
            result as never,
            { expanded: false, isPartial: false },
            theme,
            context,
          ),
        ];
        return parts.flatMap((part) => part?.render(80) ?? []);
      };
      expect(titled("obj_update", { write: {} }, updated)).toEqual([
        " Obj      Spec · title changed",
      ]);
      expect(titled("obj_research", {}, researched)).toEqual([
        " Obj      Research · 1 finding · other",
      ]);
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
      // It can become Orca's place, on the user's word, and one can be cloned
      // where there is nothing yet.
      expect(h.tools.delete("git_worktree")).toBe(true);
      h.ctx.cwd = os.tmpdir();
      await h.start();
      expect(h.tools.delete("git_worktree")).toBe(true);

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
  const planner: StageRunner = async (request) =>
    (request.stage === "planner"
      ? draft()
      : request.stage === "plan-review"
        ? { findings: [] }
        : await discussion(request)) as never;

  /** A spec ready for the scripted planner, written through the conversation tools. */
  const twoFiles = async (
    h: Pick<Awaited<ReturnType<typeof harness>>, "begin" | "call">,
    title = "Two files",
  ) => {
    const key = await h.begin(title);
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
    return key;
  };
  /** The context JSON a context message carries after its instructions. */
  const contextJson = (message: { content: string }) =>
    JSON.parse(message.content.split("## Conversation context\n\n")[1]);

  it("opens the objectives view for a bare /obj, says the status where there is no terminal, and keeps the picker for /obj open", async () => {
    const h = await harness(discussion);
    const notify = h.ctx.ui.notify as ReturnType<typeof vi.fn>;
    const editor = {
      insert() {},
      requestRender() {},
      atRest: () => true,
      covered: () => false,
      busy: () => undefined,
      reload() {},
      quit() {},
      open: vi.fn((_name: string) => true),
    };
    attachRoomHost(editor);
    try {
      await h.begin("Add retry backoff");
      // In a terminal: the view, with an objective loaded or without.
      let said = notify.mock.calls.length;
      await h.command("obj");
      expect(editor.open.mock.calls).toEqual([["obj"]]);
      expect(notify).toHaveBeenCalledTimes(said);
      editor.open.mockReturnValue(false);
      await h.command("obj");
      expect(notify).toHaveBeenLastCalledWith(
        "The objectives view cannot open over what is on screen now. /obj status says where this one is.",
        "warning",
      );
      // The status has its verb, and so has the picker.
      await h.command("obj", "status");
      expect(notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/^Add retry backoff · discussing\n/),
        "info",
      );
      clearSelection();
      const custom = vi.fn(async () => ({ kind: "cancelled" }));
      h.ctx.ui.custom = custom as never;
      said = notify.mock.calls.length;
      await h.command("obj", "open");
      expect(custom).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledTimes(said);
      expect(loadedObjective(h.repo)).toBeUndefined();
      // Without a terminal no view opens: it says the status.
      editor.open.mockClear();
      Object.assign(h.ctx, { mode: "print" });
      await h.command("obj");
      expect(notify).toHaveBeenLastCalledWith(NO_OBJECTIVE, "info");
      expect([editor.open.mock.calls, custom.mock.calls.length]).toEqual([
        [],
        1,
      ]);
      await h.command("obj", "open");
      expect(notify).toHaveBeenLastCalledWith(
        "Name the one to open: /obj open <slug>, one of add-retry-backoff.",
        "info",
      );
    } finally {
      detachRoomHost(editor);
      await h.stop();
    }
  });
  it("creates, researches, discusses, reports and reopens an objective", async () => {
    const h = await harness(discussion);
    try {
      const key = await h.begin("--base main Add retry backoff");
      const worktree = path.join(h.repo.root, "orca-add-retry-backoff");
      expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
        "feature/add-retry-backoff",
      );
      const [message, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(message.content).toMatch(/^# Orca conversation: objectives/);
      expect(message.details.summary).toBe("Loaded · Add retry backoff");
      expect(delivery).toEqual({ triggerTurn: false, deliverAs: "followUp" });
      expect(contextJson(message).objective).toMatchObject({
        key,
        state: "discussing",
        research: null,
      });
      expect(h.appendEntry).toHaveBeenCalledWith(
        "obj:notice",
        expect.objectContaining({
          text: "Created · Add retry backoff\nfeature/add-retry-backoff · worktree orca-add-retry-backoff",
        }),
      );

      const researched = data(await h.call("obj_research", { objective: key }));
      expect(researched).toMatchObject({
        objective: key,
        restored: false,
        research: { status: "completed" },
        provisioning: { worktree: null },
      });
      expect(researched.provisioning.readiness).toMatch(/^! Worktree setup:/);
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
      expect(written.digest).toContain("Scope: 1 requirement (R1), ");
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
          "Investigation 1 completed · Where do retries live?",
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
        "The hub_* tools reach it from the hub",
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
      expect(opened.details.summary).toBe("Loaded · Add retry backoff");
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
  it("plans the loaded objective with obj_plan and /obj start, installing only a plan the user ordered built", async () => {
    const h = await harness(planner);
    try {
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("No objective in this conversation"),
        "info",
      );
      const key = await h.begin("Two files");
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

      // The input stays theirs: nothing is asked in a pick.
      const select = vi.fn(decline);
      h.ctx.ui.select = select;
      // Sent before there is a plan, and still in Pi's queue.
      await h.queue("go");
      await h.obj("start");
      // The plan says it all: no notice, and no turn of the model's.
      const [told, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      // At once: held for the next message it would come after their answer.
      expect(delivery).toEqual({ triggerTurn: false });
      expect(told.content).toMatch(
        /^\[Orca\] The user ran \/obj start\. Plan 1 is in the chat now and waits/,
      );
      expect(h.posted()).toEqual([
        expect.objectContaining({
          title: "Plan 1 · 2 phases · build it?",
          source: "objective",
          // Its phases, and nothing of the review or the uncited points.
          summary: "P1 Create a\nP2 Create b",
          // Those are in the whole document.
          details: expect.stringMatching(
            /^# Proposed plan 1\n[\s\S]*\n## In the spec, in no phase\n[\s\S]*- G1: Endings\n[\s\S]*## Review\n[\s\S]*\n\nBuild it, or tell me what to change\.\n$/,
          ),
        }),
      ]);
      const context = data(await h.call("obj_context", {}));
      expect(context.objective).toMatchObject({
        state: "planning",
        proposal: 1,
        asked: { title: "Build plan 1?" },
      });
      expect(standingText(objectiveStanding(h.repo, key))).toContain(
        "needs you: Build plan 1?",
      );

      // Nothing approves it but the user's own order. Not a turn that is
      // nobody's:
      const refused = (why: string) =>
        expect(h.call("obj_start", { objective: key })).rejects.toThrow(why);
      await refused("this turn did not come from them");
      // nor what was sent from Discuss mode, which orders nothing.
      await h.send(`go\n\n${DISCUSS_NOTE}`);
      await refused("was sent from Discuss mode");
      h.settle();
      expect(loadPlan(h.repo, key)).toBeUndefined();
      expect(
        objectiveStore.journalEvents(h.repo, key).map(({ type }) => type),
      ).not.toContain("plan-answered");

      // Asked for again as it is, it is shown again; the model hears that it is
      // no other, and that nothing was planned.
      const messages = h.sendMessage.mock.calls.length;
      expect((await h.plan(key)).shown).toMatchObject({
        status: "shown again",
        next: expect.stringMatching(/^Plan 1 is in the chat now and waits/),
      });
      expect(h.sendMessage.mock.calls).toHaveLength(messages);
      expect(h.posted()).toHaveLength(2);
      expect(h.posted()[1]).toEqual(h.posted()[0]);
      // Their word, in a message like any: the model starts the build for it.
      await h.installs(key, "looks good, build it");
      // No build started, so nothing in the chat says that one did.
      expect(h.notices().join("\n")).not.toContain("Building plan");
      // The approval is on record in their words, once.
      expect(
        objectiveStore
          .journalEvents(h.repo, key)
          .filter(({ type }) => type === "plan-answered")
          .map(({ data }) => data),
      ).toEqual([
        {
          question: h.posted()[0].question,
          words: "looks good, build it",
          message: expect.any(String),
          at: expect.any(Number),
        },
      ]);
      expect(data(await h.call("obj_context", {})).objective).toMatchObject({
        state: "ready",
        asked: null,
        digest: expect.stringContaining("Phases: 0/2 done"),
      });
      expect(select).not.toHaveBeenCalled();

      // With what to change, another one is made, and asked about on its own.
      await h.plan(key, "One phase is enough");
      const third = h.posted().at(-1);
      expect(third?.summary).toMatch(/^P1 /);
      expect(third?.question).not.toBe(h.posted()[0].question);
      expect(data(await h.call("obj_context", {})).objective.asked).toEqual({
        id: third?.question,
        title: "Build plan 2?",
      });
      expect(loadPlan(h.repo, key)?.proposal).toBe(1);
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
      const key = await h.begin("Two files");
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
        summary: "Audit 1 completed · Is it sound?",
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
      expect(last()[0].details.summary).toMatch(/^Investigation stopped · /);
      expect(last()[1].triggerTurn).toBe(false);
      await vi.waitFor(() => expect(status()).toBeUndefined());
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
  it("says in the footer and as the standing what runs beside the conversation, until each is over", async () => {
    /** The agents that work, by stage: each answers when it is told to. */
    const working: Record<string, (() => void)[]> = { research: [], spike: [] };
    const h = await harness((async (request: { stage: string }) => {
      const { stage } = request;
      await new Promise<void>((resolve) => working[stage]?.push(resolve));
      return stage === "spike"
        ? {
            ...{ verdict: "yes", answer: "It streams", tried: [] },
            ...{ learned: [], limits: [], faked: [] },
          }
        : discussion(request as never);
    }) as never);
    const said = (name: string) =>
      vi
        .mocked(h.ctx.ui.setStatus)
        .mock.calls.flatMap(([key, text]) => (key === name ? [text] : []));
    const beside = () =>
      (
        JSON.parse(said("orca.pi/beside").findLast(Boolean) ?? "[]") as object[]
      ).map((one) => ({ ...one, id: undefined }));
    try {
      const key = await h.begin("Two files");
      const does = () => objectiveStanding(h.repo, key).word;
      const state = async () =>
        (await objectiveListing(h.pi, h.repo, { moved: true })).objectives[0]
          ?.state;
      expect([does(), await state()]).toEqual([
        "this conversation",
        "discussing",
      ]);
      expect(said("research")).toEqual([undefined]);
      // Each draws in the color of what runs, as the footer was told.
      for (const name of ["research", "spikes"])
        expect(setStatusColor).toHaveBeenCalledWith(name, indicatorColor);

      // A research that is cut off is named no longer, and records nothing.
      const cut = new AbortController();
      const aborted = h.call("obj_research", { objective: key }, cut.signal);
      await vi.waitFor(() => expect(working.research).toHaveLength(1));
      expect(said("research").at(-1)).toBe("⠋ orca researching");
      cut.abort();
      working.research[0]?.();
      await expect(aborted).rejects.toThrow();
      expect(said("research").at(-1)).toBeUndefined();
      expect(objectiveStore.loadResearch(h.repo, key)).toBeUndefined();

      // The research holds its turn, and is named while it does.
      const researched = h.call("obj_research", { objective: key });
      await vi.waitFor(() => expect(working.research).toHaveLength(2));
      expect(said("research").at(-1)).toBe("⠋ orca researching");
      expect([does(), await state()]).toEqual(["researching", "researching"]);
      working.research[1]?.();
      await researched;
      expect(said("research").at(-1)).toBeUndefined();
      expect([does(), await state()]).toEqual([
        "this conversation",
        "discussing",
      ]);
      // What was recorded is not researched again.
      await h.call("obj_research", { objective: key });
      expect(said("research")).toHaveLength(5);

      // A spike goes on after the call that started it returned.
      const spike = (question: string) =>
        h.call("obj_spike", { objective: key, question });
      await spike("Streams?");
      expect(said("spikes").at(-1)).toBe("⠋ orca spike S1");
      expect(does()).toBe("spike S1 runs");
      // Its agent is at work before the next begins: the first to answer is S1's.
      await vi.waitFor(() => expect(working.spike).toHaveLength(1));
      await spike("And big?");
      expect(said("spikes").at(-1)).toBe("⠋ orca 2 spikes");
      expect(does()).toBe("2 spikes run");
      await vi.waitFor(() => expect(working.spike).toHaveLength(2));
      working.spike[0]?.();
      await vi.waitFor(() =>
        expect(said("spikes").at(-1)).toBe("⠋ orca spike S2"),
      );
      expect(does()).toBe("spike S2 runs");
      working.spike[1]?.();
      await vi.waitFor(() => expect(said("spikes").at(-1)).toBeUndefined());
      expect([does(), await state()]).toEqual([
        "this conversation",
        "discussing",
      ]);
      // Both answered: neither was left behind by an answer that did not read.
      expect(loadSpikes(h.repo, key).map((s) => s.state)).toEqual([
        "done",
        "done",
      ]);
      // And the conversation has both reports: none of them still runs
      // beside it when the next thing begins.
      await vi.waitFor(() =>
        expect(
          h.sendMessage.mock.calls.flatMap(([message]) =>
            /^S\d yes /.test(message.details?.summary ?? "")
              ? [message.details.summary]
              : [],
          ),
        ).toEqual(["S1 yes · Streams?", "S2 yes · And big?"]),
      );

      // An investigation has no lock: the session says that it is one, to
      // its own surfaces and to the hub of a hosted one.
      h.flag.objective = key;
      await h.call("obj_investigate", {
        objective: key,
        kind: "research",
        question: "Where?",
      });
      await vi.waitFor(() => expect(working.research).toHaveLength(3));
      expect([does(), await state()]).toEqual(["investigating", "discussing"]);
      expect(beside()).toEqual([
        { what: "an investigation", kind: "investigation" },
      ]);
      working.research[2]?.();
      await vi.waitFor(() => expect(does()).toBe("this conversation"));

      // So does an agent the model started: the session's end stops it too.
      const agent = Promise.withResolvers<{ text: string; details: object }>();
      new Background({ on: () => {} } as never).add(h.ctx, {
        ...{ id: "abc123", title: "Look it up", runs: "a model", cwd: "/r" },
        ...{ startedAt: 0, end: () => {}, outcome: agent.promise },
        cut: () => ({ text: "", details: {} }),
      });
      await hookResult(h, "agent_settled");
      expect(beside()).toEqual([{ what: "the agent on Look it up" }]);
      h.flag.objective = undefined;

      // What a session's end cut off is said by none after it: a reload
      // begins with an empty footer.
      await spike("Too late?");
      expect(said("spikes").at(-1)).toBe("⠋ orca spike S3");
      await h.stop();
      expect(said("spikes").at(-1)).toBe("⠋ orca spike S3");
      Object.assign(h.ctx, { mode: "rpc" });
      await h.start("reload");
      for (const name of ["research", "spikes", "investigations"])
        expect(said(name).at(-1)).toBeUndefined();
    } finally {
      // Whatever an assertion left at work answers, so that the end waits for none.
      for (const answer of Object.values(working).flat()) answer();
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
      const key = await twoFiles(h);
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
          expect(message.content).toMatch(request);
          return delivery.triggerTurn;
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
      expect(h.posted()).toEqual([]);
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
        const plans = h.posted().length;
        await planning();
        draftIt();
        await vi.waitFor(() => expect(h.posted()).toHaveLength(plans + 1));
        const going = h.go(key).then(
          () => "started",
          (error) => String(error),
        );
        await vi.waitFor(() => expect(begin).toHaveBeenCalledTimes(n + 1));
        return () => going;
      };
      const first = await starting();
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
      expect(await first()).toContain(
        "is installed, but its build did not start",
      );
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
    /** Where it goes to build: these tests have no checks, so it stops there. */
    const builds =
      "Orca could not start the build: This repository has no checks yet";
    try {
      const key = await h.begin("Two files");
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

      await h.obj("start");
      expect(planned).toBe(1);
      expect(loadPlan(h.repo, key)).toBeUndefined();
      // The command again approves the plan that waits, and goes to build.
      const typed = (args = "") => h.obj("start", args);
      const approved =
        /^Plan \d+ is installed, but its build did not start: This repository has no checks yet, and a build needs them: \/health setup works them out\. Once that is settled, \/obj start builds it\.$/;
      await typed();
      expect(said()).toMatch(approved);
      expect(planned).toBe(1);
      expect(loadPlan(h.repo, key)?.proposal).toBe(1);
      expect(
        objectiveStore
          .journalEvents(h.repo, key)
          .findLast(({ type }) => type === "plan-answered")?.data,
      ).toMatchObject({ words: "/obj start" });
      await h.obj("start");
      expect(said()).toContain(builds);

      // What the user said while it waited for a turn is their last word.
      const meanwhile = async (
        act: () => Promise<unknown> | unknown,
        args = "",
      ) => {
        const before = planned;
        const { waitForIdle } = h.ctx as unknown as { waitForIdle: Mock };
        waitForIdle.mockImplementationOnce(act);
        await h.obj("start", args);
        return planned - before;
      };
      expect(
        await meanwhile(() => {
          objectiveStore.journal(h.repo, key, "plan-answered", {
            question: "q",
            option: 2,
            words: "2",
          });
          objectiveStore.installPlan(
            h.repo,
            key,
            objectiveStore.saveProposal(
              h.repo,
              key,
              draft([phase(1, { design: ["G1"] }), phase(2)]),
            ).number,
          );
        }),
      ).toBe(0);
      expect(said()).toBe(
        "Nothing was started: you had approved a plan with that already, or after it. Say it again to go ahead with what there is now.",
      );
      // One that only came after they gave the command waits for their answer:
      // it is shown again, and nothing goes on past it.
      const pass = () => h.plan(key);
      expect(await meanwhile(pass)).toBe(1);
      const waiting = objectiveStore.pendingProposal(h.repo, key);
      expect(waiting).toBeDefined();
      expect(loadPlan(h.repo, key)?.proposal).not.toBe(waiting);
      expect(
        await meanwhile(() => h.plan(key, "Other names"), "--until P1"),
      ).toBe(1);
      expect(said()).toContain("a newer plan came into the chat since you");
      const later = objectiveStore.pendingProposal(h.repo, key);
      expect(later).toBe((waiting ?? 0) + 1);
      // None is approved up to a phase it does not have.
      const answered = objectiveStore
        .journalEvents(h.repo, key)
        .filter(({ type }) => type === "plan-answered").length;
      await typed("--until P9");
      expect(said()).toBe(
        `Nothing was approved, plan ${later} still waits: No phase P9 in the plan`,
      );
      // The executor's own rule, asked before anything is recorded.
      expect(
        objectiveStore
          .journalEvents(h.repo, key)
          .filter(({ type }) => type === "plan-answered"),
      ).toHaveLength(answered);
      expect(loadPlan(h.repo, key)?.proposal).not.toBe(later);
      // Approved and installed, whatever then becomes of its build.
      await typed("--until P1");
      expect(said()).toMatch(approved);
      expect(loadPlan(h.repo, key)?.proposal).toBe(later);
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
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringMatching(/^Planning again: G1 changed under P1/),
        "info",
      );
      expect(planned).toBe(2);
      expect(loadPlan(h.repo, key)?.proposal).toBe(later);
      await h.installs(key);
      expect(loadPlan(h.repo, key)?.proposal).toBe(5);

      // Blocked, all of it: refused until its decision is made, then planned
      // again where that changed what it is built to.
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
      const now = data(
        await h.call("obj_update", { objective: key, read: "objective" }),
      );
      await write(
        { design: [{ id: "G1", title: "Endings", text: "CRLF, named a" }] },
        { design: now.revisions.design },
      );
      await h.obj("start");
      expect(planned).toBe(3);
      await h.installs(key);
      expect(loadPlan(h.repo, key)?.proposal).toBe(6);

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
  it("has a plan wait over the end of its session, for an approval in the next one, and says when it is out of date", async () => {
    const h = await harness(planner);
    const footer = () =>
      vi
        .mocked(h.ctx.ui.setStatus)
        .mock.calls.findLast(([name]) => name === "question")?.[1];
    try {
      const key = await h.begin("Two files");
      // In its worktree, where the session loads it.
      h.ctx.cwd = loadObjective(h.repo, key).worktree;
      await h.start();
      const write = (fields: object) =>
        objectiveStore.updateObjective(h.repo, key, fields);
      write({
        outcome: "Two files",
        requirements: [
          { id: "R1", text: "Deliver a.txt" },
          { id: "R2", text: "Deliver b.txt" },
        ],
        constraints: [{ id: "C1", text: "Write nothing else" }],
      });
      await h.call("obj_decide", {
        objective: key,
        question: "Which line ending?",
        state: "decided",
        decision: "LF",
      });
      await h.plan(key);
      expect(footer()).toContain("needs you");
      const [{ question }] = h.posted();
      expect(askedNow()).toBe(question);
      await h.stop();
      expect(askedNow()).toBeUndefined();

      // The next one, in a terminal: what its chat shows is not posted again.
      h.rewire();
      await h.start("resume");
      expect(h.posted()).toHaveLength(1);
      expect(footer()).toContain("needs you");
      expect(askedNow()).toBe(question);
      // A conversation that does not show it, a new one, gets it.
      await h.stop();
      h.appendEntry.mockClear();
      h.rewire();
      await h.start("new");
      expect(h.posted()).toEqual([expect.objectContaining({ question })]);

      // The objective is another by now: their word is recorded, and the
      // model hears that it installed nothing.
      write({ outcome: "Two other files" });
      await expect(h.go(key)).rejects.toThrow(
        /^Nothing was installed or built: .*Call obj_plan now, without `build`/,
      );
      expect(
        objectiveStore
          .journalEvents(h.repo, key)
          .map(({ type }) => type)
          .slice(-2),
      ).toEqual(["plan-answered", "plan-outdated"]);
      expect(loadPlan(h.repo, key)).toBeUndefined();
      expect(footer()).toBeUndefined();
      expect(askedNow()).toBeUndefined();
      // Nothing waits: there is no plan to build, and none to approve.
      await expect(h.go(key)).rejects.toThrow("No plan is installed");
    } finally {
      await h.stop();
    }
  });
  it("keeps a plan waiting while a build of another session runs, and records no approval", async () => {
    const h = await harness(planner);
    try {
      const key = await twoFiles(h);
      await h.plan(key);
      const build = acquireOwnership(objectiveStore.executorLock(h.repo, key));
      try {
        await expect(h.go(key)).rejects.toThrow("A build is running");
      } finally {
        build.release();
      }
      expect(
        objectiveStore.journalEvents(h.repo, key).map(({ type }) => type),
      ).not.toContain("plan-answered");
      // It waits as before, for the next word of theirs.
      await h.installs(key);
    } finally {
      await h.stop();
    }
  });
  /** A session of an objective in its worktree, whose plan waits in the chat. */
  /** Has every build begin, and do nothing. */
  const starts = () =>
    vi
      .spyOn(LoopExecutor.prototype, "start")
      .mockImplementation(async (_ctx, _repo, _key, options) => {
        options?.begun?.();
        return { phases: ["P1", "P2"] } as never;
      });
  const waiting = async () => {
    const h = await harness(planner);
    vi.spyOn(origin, "userBehind").mockReturnValue(true);
    const key = await twoFiles(h);
    await h.plan(key);
    h.ctx.cwd = loadObjective(h.repo, key).worktree;
    /** Has the installation of the plan wait for the branch's tip until it is let go. */
    const holdGit = () => {
      const held = Promise.withResolvers<void>();
      const run = h.exec.getMockImplementation() as ExtensionAPI["exec"];
      h.exec.mockImplementation(async (...args) => {
        if (args[1].some((arg) => arg.includes("refs/heads/")))
          await held.promise;
        return run(...args);
      });
      return () => {
        h.exec.mockImplementation(run);
        held.resolve();
      };
    };
    /**
     * Their approval of the plan that waits as the records get it, from where
     * no call of this session can come: over the lookup of another, which all
     * wait for in turn.
     */
    const approved = async () => {
      const waits = waitingPlan(h.repo, key);
      if (!waits) throw new Error("No plan waits");
      const order = ordering(h.repo, key);
      return (await installApproved(h.pi, h.repo, key, waits.question, order))
        .status;
    };
    const event = (name: string) => h.hooks.get(name)?.({} as never, h.ctx);
    return {
      ...h,
      key,
      holdGit,
      approved,
      event,
      /**
       * The user's word and the model's `obj_start` for it, as far as it is
       * taken. Returns what comes of it once git is let go.
       */
      approving: async (words?: string) => {
        const going = h.go(key, words).then(
          () => "started",
          (error) => String(error),
        );
        await vi.waitFor(async () =>
          expect(await event("session_before_switch")).toEqual({
            cancel: true,
          }),
        );
        // Not the promise itself, which this would wait for.
        return () => going;
      },
      types: () =>
        objectiveStore.journalEvents(h.repo, key).map(({ type }) => type),
      told: () =>
        h.sendMessage.mock.calls.map(([message]) => String(message.content)),
    };
  };
  it("asks again once /tree or a compaction took the plan out of the chat, and only then", async () => {
    const h = await waiting();
    try {
      const [{ question }] = h.posted();
      for (const event of ["session_tree", "session_compact"]) {
        const before = h.posted().length;
        await h.event(event);
        expect(h.posted()).toHaveLength(before);
        // It goes from the conversation, and is in what comes after it.
        const { buildContextEntries } = h.ctx.sessionManager;
        const left = h.appendEntry.mock.calls.length;
        h.ctx.sessionManager.buildContextEntries = () =>
          buildContextEntries().slice(left);
        await h.event(event);
        h.ctx.sessionManager.buildContextEntries = buildContextEntries;
        expect(h.posted()).toHaveLength(before + 1);
        expect(h.posted().at(-1)?.question).toBe(question);
      }
      // What waits cannot be read while the chat changes: nothing says that
      // it still shows the plan, so no word counts as its approval,
      const read = vi
        .spyOn(objectiveStore, "loadProposal")
        .mockImplementation(() => {
          throw new Error("Unreadable");
        });
      await h.event("session_tree");
      read.mockRestore();
      expect(askedNow()).toBeUndefined();
      // and it asks again as soon as it can be: the chat still has it.
      const asked = h.posted().length;
      await h.event("session_tree");
      expect(h.posted()).toHaveLength(asked);
      expect(askedNow()).toBe(question);
      // Without the objective's lease it is another session's to ask about
      // and to write: the question stays withdrawn, and nothing is recorded.
      const lease = sessionLock(h.repo, h.key);
      const kept = `${lease}.kept`;
      fs.renameSync(lease, kept);
      const written = h.types().length;
      await h.event("session_tree");
      expect(askedNow()).toBeUndefined();
      expect(h.posted()).toHaveLength(asked);
      expect(h.types()).toHaveLength(written);
      fs.renameSync(kept, lease);
      await h.event("session_compact");
      expect(askedNow()).toBe(question);
      await h.installs(h.key);
      // Nothing waits any more.
      const before = h.posted().length;
      await h.event("session_tree");
      expect(h.posted()).toHaveLength(before);
    } finally {
      await h.stop();
    }
  });
  /** An objective ready to be planned, by a planner that waits until it is let go. */
  const planned = async (review: object = { findings: [] }) => {
    const drafts: (() => void)[] = [];
    const prompts: string[] = [];
    let plan: () => unknown = () => draft();
    const h = await harness((async (request: {
      stage: string;
      prompt: string;
    }) => {
      if (request.stage === "plan-review") return review;
      if (request.stage !== "planner") return discussion(request as never);
      prompts.push(request.prompt);
      const signal = currentExecutionScope()?.signal;
      await new Promise<void>((resolve, reject) => {
        drafts.push(resolve);
        // Else the end of the session waits for it, and hides what failed.
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
      return plan();
    }) as never);
    const key = await twoFiles(h);
    h.ctx.cwd = loadObjective(h.repo, key).worktree;
    const events = () => objectiveStore.journalEvents(h.repo, key);
    return {
      ...h,
      key,
      events,
      types: () => events().map(({ type }) => type),
      /** What the planner was asked, in order. */
      prompts: () => prompts,
      plans: (made: () => unknown) => {
        plan = made;
      },
      /** Has the planner that works now answer. */
      drafted: async () => {
        await vi.waitFor(() => expect(drafts).toHaveLength(1));
        drafts.splice(0)[0]();
      },
      told: () =>
        h.sendMessage.mock.calls.map(([message]) => String(message.content)),
      closed: (begins: string) =>
        h.appendEntry.mock.calls
          .map(([, value]) => value as { text?: string; closed?: string })
          .find(({ text }) => text?.startsWith(begins))?.closed,
      documents: () =>
        h.appendEntry.mock.calls
          .filter(([type]) => type === "orca:document")
          .map(([, value]) => value as { title: string; question?: string }),
      plan: async (params: object = {}) =>
        data(await h.call("obj_plan", { objective: key, ...params })),
      /** The harness's own, which begins a session. */
      begins: h.start,
      start: async (params: object = {}) =>
        data(await h.call("obj_start", { objective: key, ...params })),
    };
  };
  it("builds a plan as soon as it is ready when the user ordered both at once, and says so in their words", async () => {
    const h = await planned({
      findings: [
        {
          id: "F1",
          severity: "high",
          location: "P2",
          rationale: "P2 has no rollback",
          evidence: "It cannot be undone",
        },
      ],
    });
    // A revision that breaks the rules, twice, leaves the finding as it is.
    let made = 0;
    const refused = { ...draft([phase(1), phase(1)]), answers: [] };
    h.plans(() => (++made === 1 ? draft() : refused));
    const start = starts();
    try {
      // Nobody's turn, or one of a mode that only discusses, approves nothing.
      await expect(h.plan({ build: true })).rejects.toThrow(
        "this turn did not come from them",
      );
      await h.send(`plan it and build it\n\n${DISCUSS_NOTE}`);
      await expect(h.plan({ build: true })).rejects.toThrow("Discuss mode");
      await expect(h.plan({ until: "P1" })).rejects.toThrow(
        "pass it with `build`",
      );
      expect(h.types()).not.toContain("approved-ahead");

      await h.send("plan it and build it up to P1");
      expect(await h.plan({ build: true, until: "P1" })).toMatchObject({
        status: "started",
        next: expect.stringContaining("installed and built at once"),
      });
      // The reply is over: nobody is behind what comes.
      h.settle();
      for (const _ of [1, 2, 3]) await h.drafted();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(start.mock.calls[0][3]).toMatchObject({ until: "P1" });
      // The plan is there to read, and asks nothing.
      expect(h.documents()).toEqual([
        expect.objectContaining({
          title: expect.stringMatching(
            /^Plan 1 · 2 phases · ! the review found 1 problem/,
          ),
        }),
      ]);
      expect(h.posted()).toEqual([]);
      expect(askedNow()).toBeUndefined();
      const [said] = h.notices().slice(-1);
      expect(said.split("\n")[0]).toBe(
        "Building plan 1 · 2 phases · as you said before it was ready: “plan it and build it up to P1”",
      );
      expect(said).toContain("1 serious finding of its review stands open");
      expect(said).toContain("P2 has no rollback");
      expect(
        h.events().find(({ type }) => type === "plan-answered")?.data,
      ).toMatchObject({ words: "plan it and build it up to P1" });
      // It held for that plan, and for no other.
      expect(objectiveStore.approvedAhead(h.repo, h.key)).toBeUndefined();
      await vi.waitFor(() =>
        expect(h.told().at(-1)).toContain("on the approval the user gave"),
      );
      expect(h.closed("Building plan 1")).toContain(
        "\n! 1 serious finding of its review stands open",
      );
      // What it was is still there to ask for once the plan is installed.
      expect(
        data(await h.call("obj_context", {})).objective.review,
      ).toMatchObject({ proposal: 1, findings: [{ severity: "high" }] });
      await h.send("one phase is enough");
      let again = 0;
      h.plans(() => (again++ === 0 ? draft() : { ...draft(), answers: [] }));
      await h.plan({ feedback: "one phase" });
      await h.drafted();
      await h.drafted();
      await vi.waitFor(() => expect(h.posted()).toHaveLength(1));
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      await h.stop();
    }
  });
  it("records an approval while the plan is made, keeps it over a pass that fails or is out of date, and gives it up when they take it back", async () => {
    const h = await planned();
    const start = starts();
    const ahead = () => objectiveStore.approvedAhead(h.repo, h.key);
    const words = "when the plan is ready continue, you have my approval";
    try {
      await h.send("plan it");
      await h.plan();
      expect(ahead()).toBeUndefined();
      await h.send(words);
      expect(await h.start()).toMatchObject({ status: "approved in advance" });
      expect(ahead()).toMatchObject({ words });
      // What stands is said wherever the objective is.
      expect(data(await h.call("obj_context", {})).objective.digest).toContain(
        `Approved in advance, on their word “${words}”: the next plan is built as soon as it is ready`,
      );
      // An ad hoc phase is no word about the plan.
      await expect(
        h.start({
          phase: { title: "a", goal: "b", acceptance: [], design: [] },
        }),
      ).rejects.toThrow("is being planned");
      // The discussion outran it: planned again without asking.
      await h.call("obj_update", {
        objective: h.key,
        write: { outcome: "Two other files" },
      });
      h.settle();
      await h.drafted();
      await vi.waitFor(() =>
        expect(h.told().at(-1)).toContain("call obj_plan again now"),
      );
      expect(h.sendMessage.mock.calls.at(-1)?.[1].triggerTurn).toBe(true);
      expect(ahead()).toMatchObject({ words });
      // So does a plan that breaks the rules, twice.
      h.plans(() => draft([]));
      await h.plan();
      await h.drafted();
      await h.drafted();
      await vi.waitFor(() =>
        expect(h.told().at(-1)).toContain("No plan validated"),
      );
      expect(h.told().at(-1)).toContain("still stands");
      expect(ahead()).toMatchObject({ words });

      // They take it back alone, and the planning goes on.
      h.plans(() => draft());
      await h.plan();
      await expect(
        h.call("obj_stop", { objective: h.key, approval: true }),
      ).rejects.toThrow("this turn did not come from them");
      await h.send("show me the plan first");
      const back = await h.call("obj_stop", {
        objective: h.key,
        approval: true,
      });
      expect(data(back).status).toBe("taken back");
      expect(ahead()).toBeUndefined();
      await h.drafted();
      await vi.waitFor(() => expect(h.posted()).toHaveLength(1));
      expect(start).not.toHaveBeenCalled();

      // Or by stopping what it was for.
      await h.plan({ feedback: "other names" });
      await h.start();
      expect(ahead()).toMatchObject({ words: "show me the plan first" });
      await h.obj("stop");
      expect(ahead()).toBeUndefined();
      await vi.waitFor(() =>
        expect(h.told().at(-1)).toContain("The planning was stopped"),
      );
      expect(start).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("keeps an approval in advance when the session ends in the planning, which nothing then begins again", async () => {
    const h = await planned();
    const start = starts();
    const words = "plan it and build it";
    await h.send(words);
    await h.plan({ build: true });
    await vi.waitFor(() => expect(h.types()).toContain("approved-ahead"));
    await h.stop();
    expect(objectiveStore.approvedAhead(h.repo, h.key)).toMatchObject({
      words,
    });
    h.rewire();
    await h.begins("resume");
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(start).not.toHaveBeenCalled();
      // The next plan that is asked for, whoever asks, is the one it holds for.
      await h.send("plan it");
      await h.plan();
      await h.drafted();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(h.notices().at(-1)).toContain(`“${words}”`);
    } finally {
      await h.stop();
    }
  });
  it("puts a plan that could not be built on their word before them, and keeps the word", async () => {
    const h = await planned();
    const start = starts();
    try {
      await h.send("plan it and build it up to P9");
      await h.plan({ build: true, until: "P9" });
      await h.drafted();
      await vi.waitFor(() =>
        expect(h.told().at(-1)).toContain("No phase P9 in the plan"),
      );
      expect(h.told().at(-1)).toContain("approval in advance still stands");
      expect(start).not.toHaveBeenCalled();
      expect(h.types()).not.toContain("plan-answered");
      expect(askedNow()).toBe(h.posted().at(-1)?.question);
      await h.send("up to P1 then");
      expect(await h.start({ until: "P1" })).toMatchObject({ approved: 1 });
      expect(objectiveStore.approvedAhead(h.repo, h.key)).toBeUndefined();
    } finally {
      await h.stop();
    }
  });
  it("builds no plan that was made without what they want changed, by an approval with it or from before", async () => {
    const h = await planned();
    const start = starts();
    try {
      await h.send("plan it");
      await h.plan();
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(1));
      await h.send("use other names, then build it");
      const again = h.plan({ feedback: "other names", build: true });
      // The pass that ran comes to its plan all the same: it is no longer wanted.
      await h.drafted();
      expect(await again).toMatchObject({ status: "started" });
      expect(start).not.toHaveBeenCalled();
      expect(h.types()).not.toContain("plan-answered");
      expect(h.told().join("\n")).not.toContain("The planning was stopped");
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(2));
      // An approval that stands holds for no pass their feedback comes into.
      await h.send("and one file each");
      const once = h.plan({ feedback: "one file each" });
      await h.drafted();
      await once;
      expect(start).not.toHaveBeenCalled();
      await h.drafted();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      // The plan that is built was asked for with all of it.
      const last = h.prompts().at(-1);
      expect(last).toContain("other names");
      expect(last).toContain("one file each");
      expect(h.types().filter((type) => type === "plan-answered")).toHaveLength(
        1,
      );
    } finally {
      await h.stop();
    }
  });
  it("keeps the phase they said to stop after, whatever else the model calls for the same message", async () => {
    const h = await planned();
    const start = starts();
    try {
      await h.send("plan and build up to P1");
      await h.plan({ build: true, until: "P1" });
      expect(await h.start()).toMatchObject({
        status: "approved in advance",
        until: "P1",
      });
      await h.drafted();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(start.mock.calls[0][3]).toMatchObject({ until: "P1" });
    } finally {
      await h.stop();
    }
  });
  it("keeps what they want changed over a planning that is refused, and builds the plan it is about no more", async () => {
    const h = await spiked();
    const start = starts();
    try {
      h.waits();
      objectiveStore.judgeSpike(h.repo, h.key, "S1", "Fine", () => {});
      await h.send("plan it");
      await h.plan();
      await h.drafted();
      await vi.waitFor(() => expect(h.posted()).toHaveLength(1));
      objectiveStore.startSpike(h.repo, h.key, {
        question: "Fast?",
        minutes: 5,
        commit: "a".repeat(40),
        judge: true,
      });
      await h.send("split the second phase and then build it");
      await expect(
        h.plan({ feedback: "split the second phase", build: true }),
      ).rejects.toThrow("Spike S2 is the user's to judge");
      expect(waitingPlan(h.repo, h.key)).toBeUndefined();
      objectiveStore.endSpike(h.repo, h.key, "S2", {
        state: "abandoned",
        error: "Stopped",
      });
      h.settle();
      await h.plan();
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(2));
      expect(h.prompts().at(-1)).toContain("split the second phase");
      await h.drafted();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(loadPlan(h.repo, h.key)?.proposal).toBe(2);
    } finally {
      await h.stop();
    }
  });
  it("changes no plan, and gives up none that is made, by the model's own idea", async () => {
    const h = await planned();
    try {
      await h.send("plan it and build it");
      await h.plan({ build: true });
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(1));
      h.settle();
      await expect(h.plan({ feedback: "my own idea" })).rejects.toThrow(
        refusals.feedbackNotAsked.model,
      );
      expect(h.types()).not.toContain("proposal-feedback");
      expect(h.prompts()).toHaveLength(1);
      await h.drafted();
    } finally {
      await h.stop();
    }
  });
  it.each(["the model's tool", "the hub", "the command"])(
    "takes a stop by %s also while their approval is carried out",
    async (what) => {
      const h = await planned();
      const start = starts();
      const held = Promise.withResolvers<void>();
      const run = h.exec.getMockImplementation() as ExtensionAPI["exec"];
      try {
        await h.send("plan it and build it");
        await h.plan({ build: true });
        await vi.waitFor(() => expect(h.prompts()).toHaveLength(1));
        // Held in the installation, which is all that asks for the branch then.
        let asked = 0;
        const hold = () =>
          h.exec.mockImplementation(async (...args) => {
            if (
              h.types().includes("plan-presented") &&
              args[1].some((arg) => arg.includes("refs/heads/"))
            ) {
              asked++;
              await held.promise;
            }
            return run(...args);
          });
        hold();
        await h.drafted();
        await vi.waitFor(() => expect(asked).toBeGreaterThan(0));
        await h.send("wait, show me the plan first");
        if (what === "the command") await h.obj("stop");
        else if (what === "the model's tool")
          expect(
            data(
              await h.call("obj_stop", { objective: h.key, approval: true }),
            ),
          ).toMatchObject({ status: "taken back" });
        else {
          h.flag.objective = h.key;
          const status = h.ctx.ui.setStatus as ReturnType<typeof vi.fn>;
          await h
            .queue(hubPrompt("1", { asked: { halt: { approval: true } } }))
            .catch(() => {});
          const said = status.mock.calls.map(([, text]) => String(text));
          expect(said.join("\n")).toContain("taken back");
          h.flag.objective = undefined;
        }
        held.resolve();
        await vi.waitFor(() => expect(h.posted()).toHaveLength(1));
        expect(h.types()).not.toContain("plan-answered");
        expect(start).not.toHaveBeenCalled();
        expect(loadPlan(h.repo, h.key)).toBeUndefined();
      } finally {
        held.resolve();
        await h.stop();
      }
    },
  );
  it("stops the planning also where the records cannot say that its approval is taken back", async () => {
    const h = await planned();
    const start = starts();
    const file = path.join(
      objectiveStore.objectiveDir(h.repo, h.key),
      "journal.jsonl",
    );
    try {
      await h.send("plan it and build it");
      await h.plan({ build: true });
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(1));
      fs.chmodSync(file, 0o444);
      await h.obj("stop", "now");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("An approval in advance may still stand"),
        "error",
      );
      fs.chmodSync(file, 0o644);
      await h.drafted();
      await vi.waitFor(() =>
        expect(h.told().at(-1)).toContain("The planning was stopped"),
      );
      expect(start).not.toHaveBeenCalled();
    } finally {
      fs.chmodSync(file, 0o644);
      await h.stop();
    }
  });
  it("approves one plan with one message, by whatever way the model asks", async () => {
    const h = await planned();
    const start = starts();
    start.mockRejectedValueOnce(new Error("no checks are configured"));
    try {
      await h.send("plan it");
      await h.plan();
      await h.drafted();
      await vi.waitFor(() => expect(h.posted()).toHaveLength(1));
      await h.send("build plan one");
      await expect(h.start()).rejects.toThrow("is installed, but its build");
      await expect(h.plan({ build: true })).rejects.toThrow(
        "approved a plan already",
      );
      expect(h.types()).not.toContain("approved-ahead");
      // Their next word is another one.
      await h.send("plan again and build that");
      await h.plan({ build: true });
      await h.drafted();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    } finally {
      await h.stop();
    }
  });
  it.each(["a plan that waits", "a plan to come"])(
    "keeps the phase they named for %s over every retry by that message, and no later one",
    async (what) => {
      const h = await planned();
      const start = starts();
      const fails = () =>
        start.mockRejectedValueOnce(new Error("notes.txt blocks it"));
      const last = () => start.mock.calls.at(-1)?.[3];
      try {
        await h.send("plan it");
        fails();
        if (what === "a plan that waits") {
          await h.plan();
          await h.drafted();
          await vi.waitFor(() => expect(h.posted()).toHaveLength(1));
          await h.send("build up to P1, move the file if you must");
          await expect(h.start({ until: "P1" })).rejects.toThrow(
            "notes.txt blocks it",
          );
        } else {
          await h.plan({ build: true, until: "P1" });
          await h.drafted();
          await vi.waitFor(() =>
            expect(h.told().at(-1)).toContain("notes.txt blocks it"),
          );
        }
        expect(
          h.events().find(({ type }) => type === "plan-answered")?.data,
        ).toMatchObject({ until: "P1" });
        fails();
        await expect(h.start()).rejects.toThrow("notes.txt blocks it");
        expect(last()).toMatchObject({ resume: true, until: "P1" });
        // The hub's start by the same message is held to it as well.
        const order = {
          message: origin.userMessage() ?? "",
          at: objectiveStore.journalPosition(h.repo, h.key),
        };
        h.flag.objective = h.key;
        fails();
        await h
          .queue(hubPrompt("1", { asked: { start: order } }))
          .catch(() => {});
        h.flag.objective = undefined;
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3));
        expect(last()).toMatchObject({ resume: true, until: "P1" });
        await h.send("all of it");
        await h.start();
        expect(last()).toMatchObject({ resume: true });
        expect(last()).not.toHaveProperty("until");
      } finally {
        await h.stop();
      }
    },
  );
  /** What the hub asks for with `start`, by the message the model acts on or another one. */
  const hubStarts = async (
    h: Awaited<ReturnType<typeof planned>>,
    start: object,
  ) => {
    h.flag.objective = h.key;
    const status = h.ctx.ui.setStatus as ReturnType<typeof vi.fn>;
    const order = {
      message: origin.userMessage() ?? "",
      at: objectiveStore.journalPosition(h.repo, h.key),
      ...start,
    };
    await h.queue(hubPrompt("1", { asked: { start: order } })).catch(() => {});
    h.flag.objective = undefined;
    return status.mock.calls.map(([, text]) => String(text)).join("\n");
  };
  /** One whose plan is installed, by a message from before, and whose builds begin and do nothing. */
  const ready = async (phases = [phase(1), phase(2), phase(3)]) => {
    const h = await planned();
    h.plans(() => draft(phases));
    const start = starts();
    await h.send("plan it and build it");
    await h.plan({ build: true });
    await h.drafted();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    h.settle();
    start.mockClear();
    return { ...h, begun: start };
  };
  it("records what the hub's order approved before it waits for its turn, and says so only then", async () => {
    const h = await planned();
    const start = starts();
    const idle = Promise.withResolvers<void>();
    try {
      // An answer of the model's own is under way there.
      let free = false;
      Object.assign(h.ctx, { isIdle: () => free });
      let stood: unknown;
      const status = h.ctx.ui.setStatus as ReturnType<typeof vi.fn>;
      status.mockImplementation((_key, text) => {
        if (String(text).includes('"planning"'))
          stood ??= objectiveStore.approvedAhead(h.repo, h.key) ?? "none";
      });
      await h.send("plan and build it up to P1");
      const asked = hubStarts(h, { words: "build it up to P1", until: "P1" });
      await vi.waitFor(() => expect(stood).toBeDefined());
      expect(stood).toMatchObject({ limits: ["P1"] });
      // A session that ends here has it on record.
      expect(h.prompts()).toEqual([]);
      free = true;
      await h.drafted();
      await asked;
      expect(start.mock.calls[0]?.[3]).toMatchObject({ until: "P1" });
    } finally {
      idle.resolve();
      await h.stop();
    }
  });
  it("builds nothing of a plan the user wants changed before there is the new one", async () => {
    const h = await ready();
    try {
      await h.send("P2 is to make z.txt");
      await h.plan({ feedback: "P2 makes z.txt" });
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(2));
      // Its session ends while the planner works, and another begins.
      await h.obj("stop");
      await h.drafted();
      h.settle();
      await h.send("go on up to P2");
      await expect(h.start({ until: "P2" })).rejects.toThrow(
        /The change that was wanted in the plan is not planned yet\. Call obj_plan now/,
      );
      expect(h.begun).not.toHaveBeenCalled();
      const old = loadPlan(h.repo, h.key)?.proposal;
      // The hub's start, which plans by itself, does that first.
      const asked = hubStarts(h, { words: "go on up to P2" });
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(3));
      expect(h.prompts().at(-1)).toContain("P2 makes z.txt");
      await h.drafted();
      await asked;
      await vi.waitFor(() => expect(h.begun).toHaveBeenCalledOnce());
      expect(loadPlan(h.repo, h.key)?.proposal).toBeGreaterThan(Number(old));
      // The phase that message named holds for the new plan.
      expect(h.begun.mock.calls[0]?.[3]).toMatchObject({ until: "P2" });
      expect(objectiveStore.loadRecords(h.repo, h.key)).not.toHaveProperty(
        "wanted",
      );
    } finally {
      await h.stop();
    }
  });
  it("keeps the phase they named for every build of an installed plan by that message, whatever kept the first from starting", async () => {
    const h = await ready();
    try {
      for (const first of [
        () => h.start({ until: "P2" }),
        () => hubStarts(h, { until: "P2" }),
      ]) {
        await h.send("go on up to P2, move notes.txt if you must");
        h.begun.mockRejectedValueOnce(new Error("notes.txt blocks it"));
        expect(await first().then(String, (error) => String(error))).toContain(
          "notes.txt blocks it",
        );
        await h.start();
        expect(h.begun.mock.calls.at(-1)?.[3]).toMatchObject({ until: "P2" });
        await hubStarts(h, {});
        expect(h.begun.mock.calls.at(-1)?.[3]).toMatchObject({ until: "P2" });
      }
      await h.send("all of it");
      await h.start();
      expect(h.begun.mock.calls.at(-1)?.[3]).not.toHaveProperty("until");
    } finally {
      await h.stop();
    }
  });
  it("stops at whichever phase of two orders the plan comes to first, whatever their numbers", async () => {
    const h = await ready();
    try {
      await h.send("P3 before P2");
      await h.plan({ feedback: "P3 before P2" });
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(2));
      const at = objectiveStore.journalPosition(h.repo, h.key);
      h.plans(() => draft([phase(1), phase(3), phase(2)]));
      // Both were sent before either was recorded.
      await h.send("only up to P3");
      await hubStarts(h, {
        message: "m-hub",
        at,
        words: "build it up to P2",
        until: "P2",
      });
      expect(await h.start({ until: "P3" })).toMatchObject({
        until: "P2 or P3, whichever comes first in the plan",
      });
      await h.drafted();
      await vi.waitFor(() => expect(h.begun).toHaveBeenCalledOnce());
      expect(loadPlan(h.repo, h.key)?.phases.map(({ id }) => id)).toEqual([
        "P1",
        "P3",
        "P2",
      ]);
      expect(h.begun.mock.calls[0]?.[3]).toMatchObject({ until: "P3" });
    } finally {
      await h.stop();
    }
  });
  it("holds an objective that was made after the message to all that happened to it since", async () => {
    const h = await planned();
    try {
      await h.send("make another one, plan it and build it");
      const later = await twoFiles(h, "Made since");
      objectiveStore.withdrawAhead(h.repo, later);
      await expect(
        h.call("obj_plan", { objective: later, build: true }),
      ).rejects.toThrow("took their approval back");
      // They say it again, of the one there is.
      await h.send("do build it");
      expect(
        data(await h.call("obj_plan", { objective: later, build: true })),
      ).toMatchObject({ status: "started" });
    } finally {
      await h.stop();
    }
  });
  it("takes back nothing of an objective that another session owns", async () => {
    const h = await planned();
    try {
      await h.send("plan it");
      await h.plan();
      objectiveStore.approveAhead(h.repo, h.key, {
        words: "go",
        message: "m1",
        at: objectiveStore.journalPosition(h.repo, h.key),
      });
      const before = h.types();
      const claim = vi
        .spyOn(ObjectiveOwner.prototype, "claim")
        .mockImplementation(() => {
          throw new ObjectiveUnavailable("is open in another Pi session");
        });
      await h.send("show it to me first");
      await expect(
        h.call("obj_stop", { objective: h.key, approval: true }),
      ).rejects.toThrow("is open in another Pi session");
      expect(h.types()).toEqual(before);
      // What runs here is stopped all the same, and the rest is said.
      const stopped = data(await h.call("obj_stop", { objective: h.key }));
      expect(stopped.what).toMatch(
        /^the planning; .*is open in another Pi session$/,
      );
      expect(h.types()).not.toContain("ahead-withdrawn");
      claim.mockRestore();
      expect(objectiveStore.approvedAhead(h.repo, h.key)).toMatchObject({
        words: "go",
      });
    } finally {
      await h.stop();
    }
  });
  it("makes a new plan for /obj start when the one that waits is out of date, and has that wait", async () => {
    const h = await planned();
    const start = starts();
    try {
      await h.send("plan it");
      await h.plan();
      await h.drafted();
      await vi.waitFor(() => expect(h.posted()).toHaveLength(1));
      h.settle();
      objectiveStore.updateObjective(h.repo, h.key, { outcome: "Two others" });
      sentWith("/obj start", askedNow());
      const command = h.obj("start");
      await h.drafted();
      await command;
      expect(h.types()).toContain("plan-outdated");
      expect(h.posted()).toHaveLength(2);
      expect(waitingPlan(h.repo, h.key)?.proposal).toBe(2);
      expect(start).not.toHaveBeenCalled();
      expect(loadPlan(h.repo, h.key)).toBeUndefined();
      // The model is told what makes one where their word came by it.
      objectiveStore.updateObjective(h.repo, h.key, { outcome: "Two more" });
      await h.send("build it");
      await expect(h.start()).rejects.toThrow("Call obj_plan now");
    } finally {
      await h.stop();
    }
  });
  /** One that is planned with a spike that waits for the user's judgement. */
  const spiked = async () => {
    const h = await planned();
    objectiveStore.startSpike(h.repo, h.key, {
      question: "Reads well?",
      minutes: 5,
      commit: "a".repeat(40),
      judge: true,
    });
    const waits = (scratch?: "kept") =>
      objectiveStore.endSpike(
        h.repo,
        h.key,
        "S1",
        {
          state: "waiting",
          verdict: "yes",
          answer: "The mock reads well",
          tried: [],
          learned: [],
          limits: [],
          faked: [],
        },
        scratch,
      );
    const spike = () => loadSpikes(h.repo, h.key)[0];
    return { ...h, waits, spike };
  };
  it("stops on the user's word, and with the session, while it ends the spikes a plan is to go without", async () => {
    for (const how of ["stop", "tool", "quit"] as const) {
      const h = await spiked();
      h.waits();
      const start = starts();
      const held = Promise.withResolvers<void>();
      const end = SpikeRunner.prototype.end;
      const ends = vi
        .spyOn(SpikeRunner.prototype, "end")
        .mockImplementation(async function (this: SpikeRunner, ...args) {
          await held.promise;
          return end.apply(this, args);
        });
      try {
        await h.send("forget the spike, plan it and build it");
        const plan = h.plan({ endSpikes: true, build: true }).then(
          ({ status }) => status,
          (error) => String(error),
        );
        await vi.waitFor(() => expect(ends).toHaveBeenCalled());
        let over: Promise<unknown> | undefined;
        if (how === "stop") {
          await h.obj("stop", "now");
          expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
            "Stopping the planning…",
            "info",
          );
        } else if (how === "tool")
          expect(
            data(await h.call("obj_stop", { objective: h.key })).status,
          ).toBe("stopped");
        else over = h.stop();
        held.resolve();
        expect(await plan).toMatch(/stopped|session/i);
        await over;
        expect(h.prompts()).toEqual([]);
        expect(start).not.toHaveBeenCalled();
        const stands = objectiveStore.approvedAhead(h.repo, h.key);
        // The session's end alone takes nothing back.
        if (how === "quit") expect(stands).toBeDefined();
        else expect(stands).toBeUndefined();
      } finally {
        held.resolve();
        if (how !== "quit") await h.stop();
        ends.mockRestore();
        start.mockRestore();
      }
    }
  });
  it("plans nothing while a spike could not be ended, or may still write", async () => {
    const h = await spiked();
    h.waits();
    const ends = vi.spyOn(SpikeRunner.prototype, "end");
    try {
      await h.send("forget the spike and plan it");
      ends.mockRejectedValueOnce(new Error("records are locked"));
      await expect(h.plan({ endSpikes: true })).rejects.toThrow(
        /records are locked/,
      );
      // Whatever it said, it is still theirs to judge.
      ends.mockResolvedValueOnce({
        spike: h.spike(),
        outcome: { stopped: true },
      });
      await expect(h.plan({ endSpikes: true })).rejects.toThrow(
        /Spike S1 could not be ended/,
      );
      expect(h.spike().state).toBe("waiting");
      ends.mockImplementationOnce(async (_run, _key, id) => {
        objectiveStore.judgeSpike(h.repo, h.key, id, undefined, () => {});
        const file = path.join(
          objectiveStore.objectiveDir(h.repo, h.key),
          "spikes",
          `${id}.json`,
        );
        const record = {
          ...h.spike(),
          worktree: "/gone/spike",
          undrained: "pid 7 does not end",
          unsaved: "its processes could not be ended",
        };
        fs.writeFileSync(file, JSON.stringify(record));
        return { spike: h.spike(), outcome: { stopped: true } } as never;
      });
      await expect(h.plan({ endSpikes: true })).rejects.toThrow(
        /Spike S1 is stopped, but some of its processes still run/,
      );
      expect(h.prompts()).toEqual([]);
      expect(h.types()).not.toContain("plan-presented");
    } finally {
      await h.stop();
    }
  });
  it("ends the spikes and plans anew when they say so while it plans already", async () => {
    const h = await planned();
    const start = starts();
    try {
      await h.send("plan it");
      await h.plan();
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(1));
      objectiveStore.startSpike(h.repo, h.key, {
        question: "Reads well?",
        minutes: 5,
        commit: "a".repeat(40),
        judge: true,
      });
      objectiveStore.endSpike(h.repo, h.key, "S1", {
        state: "waiting",
        verdict: "yes",
        answer: "The mock reads well",
        tried: [],
        learned: [],
        limits: [],
        faked: [],
      });
      await h.send("forget the spike, and build the plan once it is ready");
      const plan = h.plan({ endSpikes: true, build: true });
      await h.drafted();
      expect(await plan).toMatchObject({
        status: "started",
        spikesEnded: [expect.stringContaining("S1")],
      });
      expect(loadSpikes(h.repo, h.key)[0]).toMatchObject({
        state: "done",
        forPlan: true,
      });
      await h.drafted();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(h.prompts().at(-1)).toContain("The mock reads well");
    } finally {
      await h.stop();
    }
  });
  it.each([
    ["builds a plan that was made on it", true],
    ["builds none from before it", false],
  ])(
    "keeps an approval in advance over a restart, and %s",
    async (_what, before) => {
      const h = await waiting();
      const start = starts();
      const [{ question }] = h.posted();
      await h.stop();
      const journal = objectiveStore.journalEvents(h.repo, h.key);
      const presented = journal.findLast(
        ({ type }) => type === "plan-presented",
      )?.data;
      objectiveStore.approveAhead(
        h.repo,
        h.key,
        ordering(h.repo, h.key, "go when ready"),
      );
      // Cut off between the plan and what their word does with it.
      if (before)
        objectiveStore.journal(h.repo, h.key, "plan-presented", {
          ...(presented as object),
          question: "made since",
        } as never);
      h.rewire();
      await h.start("resume");
      try {
        if (before) {
          await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
          expect(h.notices().at(-1)).toContain("“go when ready”");
          expect(loadPlan(h.repo, h.key)?.proposal).toBe(1);
        } else {
          await new Promise((resolve) => setImmediate(resolve));
          expect(askedNow()).toBe(question);
          expect(start).not.toHaveBeenCalled();
          expect(objectiveStore.approvedAhead(h.repo, h.key)).toMatchObject({
            words: "go when ready",
          });
        }
      } finally {
        await h.stop();
      }
    },
  );
  it("ends a spike on the user's word, and plans without their judgement of it when they say so", async () => {
    const prompts: string[] = [];
    let spiking = 0;
    const h = await harness((async (request: {
      stage: string;
      prompt: string;
    }) => {
      if (request.stage === "plan-review") return { findings: [] };
      if (request.stage === "planner") {
        prompts.push(request.prompt);
        return draft();
      }
      if (request.stage !== "spike") return discussion(request as never);
      spiking += 1;
      if (spiking !== 2) return new Promise<never>(() => {});
      return {
        verdict: "yes",
        answer: "The mock reads well",
        tried: [],
        learned: [],
        limits: [],
        faked: [],
      };
    }) as never);
    try {
      const key = await twoFiles(h);
      const spike = (args: object) =>
        h.call("obj_spike", { objective: key, ...args });
      const spikes = () => loadSpikes(h.repo, key);
      await spike({ question: "Streams?" });
      await vi.waitFor(() => expect(spiking).toBe(1));
      await expect(spike({ spike: "S1", stop: true })).rejects.toThrow(
        "only the user has a spike ended",
      );
      expect(spikes()[0].state).toBe("running");
      await h.send("stop that spike");
      expect(data(await spike({ spike: "S1", stop: true }))).toMatchObject({
        status: "ended",
        told: expect.stringContaining("its question is still open"),
      });
      expect(spikes()[0]).toMatchObject({
        state: "abandoned",
        error: "Stopped by the user",
      });
      await expect(spike({ spike: "S1", stop: true })).rejects.toThrow(
        "has ended already",
      );
      // One that waits for them, and one whose turn runs.
      await spike({ question: "Reads well?", judge: true });
      await vi.waitFor(() => expect(spikes()[1].state).toBe("waiting"));
      await spike({ question: "Feels right?", judge: true });
      await vi.waitFor(() => expect(spiking).toBe(3));
      h.settle();
      const plan = (args: object = {}) =>
        h.call("obj_plan", { objective: key, ...args });
      await expect(plan()).rejects.toThrow("call this again with `endSpikes`");
      await expect(plan({ endSpikes: true })).rejects.toThrow(
        "only the user has a spike ended",
      );
      await h.send("forget the spikes and plan");
      expect(data(await plan({ endSpikes: true }))).toMatchObject({
        status: "started",
        spikesEnded: [
          expect.stringContaining("ended spike S2 without judging it"),
          expect.stringContaining("stopped spike S3"),
        ],
      });
      await vi.waitFor(() => expect(h.posted()).toHaveLength(1));
      expect(spikes().map(({ state, forPlan }) => [state, forPlan])).toEqual([
        ["abandoned", undefined],
        ["done", true],
        ["abandoned", true],
      ]);
      // The planner reads what they left, though nothing cites it.
      expect(prompts[0]).toContain("The mock reads well");
      expect(prompts[0]).not.toContain("Streams?");
      // And the plan is one that was made for that: it is built on their word.
      const start = starts();
      await h.go(key);
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      await h.stop();
    }
  });
  it("runs a spike and an investigation on what the user named for it, and refuses what is not offered", async () => {
    const ran: [string, unknown, unknown][] = [];
    const h = await harness((async (request: {
      stage: string;
      options: { harness?: string; model?: string };
    }) => {
      const { harness, model } = request.options;
      ran.push([request.stage, harness, model]);
      if (request.stage !== "spike") return findings;
      return {
        verdict: "yes",
        answer: "It does",
        tried: [],
        learned: [],
        limits: [],
        faked: [],
      };
    }) as never);
    try {
      const key = await twoFiles(h);
      const spike = (args: object) =>
        h.call("obj_spike", { objective: key, ...args });
      ran.length = 0;
      await expect(
        spike({ question: "Fast?", harness: "claude", model: "no-such" }),
      ).rejects.toThrow("No agent was started: ");
      expect(loadSpikes(h.repo, key)).toEqual([]);
      const named = {
        harness: "claude",
        model: "claude-sonnet-5-6",
        thinking: "low",
      };
      const started = await spike({ question: "Fast?", judge: true, ...named });
      expect((started.details as { summary: string }).summary).toMatch(
        /claude-sonnet-5-6.*low thinking/,
      );
      const waits = () =>
        vi.waitFor(() =>
          expect(loadSpikes(h.repo, key)[0].state).toBe("waiting"),
        );
      await waits();
      expect(loadSpikes(h.repo, key)[0].runs).toEqual(named);
      // A later turn goes on as the first, unless they name another.
      await spike({ spike: "S1", feedback: "Bluer" });
      await waits();
      await spike({
        spike: "S1",
        feedback: "Redder",
        model: "claude-opus-5-6",
      });
      await waits();
      // What they change alone is changed, and nothing else of it.
      await spike({ spike: "S1", feedback: "Greener", thinking: "high" });
      await waits();
      expect(loadSpikes(h.repo, key)[0].runs).toEqual({
        ...named,
        model: "claude-opus-5-6",
        thinking: "high",
      });
      expect(ran.map(([, , model]) => model)).toEqual([
        "claude-sonnet-5-6",
        "claude-sonnet-5-6",
        "claude-opus-5-6",
        "claude-opus-5-6",
      ]);
      expect(ran.map(([, harness]) => harness)).toEqual(
        Array(4).fill("claude"),
      );
      await h.call("obj_investigate", {
        objective: key,
        kind: "audit",
        question: "Is it sound?",
        ...named,
      });
      await vi.waitFor(() =>
        expect(objectiveStore.loadInvestigations(h.repo, key)).toMatchObject([
          { runs: named },
        ]),
      );
      expect(ran.at(-1)).toEqual([
        "plan-review",
        "claude",
        "claude-sonnet-5-6",
      ]);
    } finally {
      await h.stop();
    }
  });
  it("says that a build did not start, and why, when its phase cannot go on from the branch as it is", async () => {
    const h = await waiting();
    try {
      await h.installs(h.key);
      const checks = path.join(h.repo.root, ".orca", "checks.json");
      fs.mkdirSync(path.dirname(checks), { recursive: true });
      fs.writeFileSync(
        checks,
        JSON.stringify({
          provenance: { derivedAt: "now", sources: {} },
          checks: [{ id: "lint", run: "true", timeout: 60, gate: "phase" }],
        }),
      );
      h.reaches({ role: "user" });
      // Its implementer fails, which leaves P1 active.
      await h.call("obj_start", { objective: h.key });
      await vi.waitFor(() => expect(h.types()).toContain("executor-stopped"));
      expect(loadPlan(h.repo, h.key)?.phases[0].state).toBe("active");
      commitFile(h.ctx.cwd, "t.txt", "t\n");
      const before = h.types();
      const why = "P1 cannot resume: feature/two-files is no longer on";
      h.reaches({ role: "user" });
      await expect(h.call("obj_start", { objective: h.key })).rejects.toThrow(
        why,
      );
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(
          new RegExp(`^Orca could not start the build: .*${why}`),
        ),
        "error",
      );
      expect(h.types()).toEqual(before);
    } finally {
      await h.stop();
    }
  });
  /** The same, with a build that begins and can be `over`. */
  const building = async (loaded?: Awaited<ReturnType<typeof waiting>>) => {
    const h = loaded ?? (await waiting());
    let deps = {} as LoopDeps;
    let executor: LoopExecutor | undefined;
    vi.spyOn(LoopExecutor.prototype, "start").mockImplementationOnce(
      async function (this: LoopExecutor) {
        executor = this;
        deps = (this as unknown as { deps: LoopDeps }).deps;
        throw new Error("Only looked at");
      },
    );
    const phase = {
      title: "Small",
      goal: "Small",
      acceptance: ["test -f a.txt"],
    };
    await expect(
      h.call("obj_start", { objective: h.key, phase }),
    ).rejects.toThrow("Only looked at");
    return {
      ...h,
      /** It runs from here on, for `/obj stop` and the like. */
      begins: (loop: Partial<ActiveLoop> = {}) => {
        const loops = executor as LoopExecutor;
        loops.active.set(h.key, {
          asked: new AbortController(),
          accepting: () => false,
          ...loop,
        } as never);
        deps.onStarting?.();
        return () => loops.active.delete(h.key);
      },
      over: () =>
        deps.onEnd?.(h.ctx, h.repo, h.key, {
          reason: "Done",
          done: [],
          ended: { says: "Finished", level: "success" },
        } as never),
    };
  };
  it("moves where a build that runs stops on the user's word alone, by the tool, the hub and the command", async () => {
    const h = await building();
    objectiveStore.installPlan(h.repo, h.key, 1);
    h.settle();
    let until: string | undefined = "P1";
    const limit = vi.fn((phase?: string) => {
      until = phase;
    });
    const ends = h.begins({
      key: h.key,
      phases: ["P1", "P2"],
      until: () => until,
      limit,
      stopping: () => undefined,
    });
    const start = async (params: object = {}) =>
      data(await h.call("obj_start", { objective: h.key, ...params }));
    try {
      vi.mocked(origin.userBehind).mockReturnValue(false);
      await expect(start({ until: "P2" })).rejects.toThrow(
        refusals.notAsked.model,
      );
      vi.mocked(origin.userBehind).mockReturnValue(true);
      expect(limit).not.toHaveBeenCalled();
      await h.send("go on through P2");
      expect(await start({ until: "P2" })).toMatchObject({ until: "P2" });
      expect(until).toBe("P2");
      // Of the same message the model lifts nothing.
      await expect(start()).rejects.toThrow("is already running");
      expect(until).toBe("P2");
      await h.send("no, only P1");
      expect(await start({ until: "P1" })).toMatchObject({ until: "P1" });
      const early = objectiveStore.journalPosition(h.repo, h.key) - 1;
      await h.send("all of it");
      expect(await start()).toMatchObject({ until: "the end of the plan" });
      expect(until).toBeUndefined();
      await expect(start()).rejects.toThrow("is already running");
      await h.obj("start", "--until P1");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The build goes on · it stops after P1",
        "info",
      );
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The build goes on · to the end of the plan",
        "info",
      );
      h.flag.objective = h.key;
      const hub = (order: object) =>
        h
          .queue(hubPrompt("1", { asked: { start: order as never } }))
          .catch(() => {});
      await hub({
        message: "m-hub",
        at: objectiveStore.journalPosition(h.repo, h.key),
        until: "P2",
      });
      expect(until).toBe("P2");
      // One that met another order holds within that one's phase.
      await hub({ message: "m-late", at: early, until: "P2" });
      expect(until).toBe("P1");
      h.flag.objective = undefined;
    } finally {
      h.flag.objective = undefined;
      ends();
      await h.stop();
    }
  });
  it("asks nothing about a plan that waits while a build runs, and again once it is over", async () => {
    const h = await building();
    try {
      const [plan] = h.posted();
      expect(askedNow()).toBe(plan.question);
      const ends = h.begins();
      expect(askedNow()).toBeUndefined();
      // Nor does what else puts it in the chat, and no word approves it.
      await h.obj("open", h.key);
      expect(askedNow()).toBeUndefined();
      await expect(h.go(h.key)).rejects.toThrow("is already running");
      expect(h.types()).not.toContain("plan-answered");
      const before = h.posted().length;
      ends();
      h.over();
      expect(h.posted().slice(before)).toEqual([plan]);
      expect(askedNow()).toBe(plan.question);
      // One that waits already is not shown twice.
      h.over();
      expect(h.posted()).toHaveLength(before + 1);
    } finally {
      await h.stop();
    }
  });
  it("says in the shortened context which decisions are Orca's own", async () => {
    const h = await building();
    try {
      const own = { by: "default" as const, behavior: true, instead: ["CRLF"] };
      objectiveStore.saveDecision(h.repo, h.key, {
        question: "Which encoding? ".repeat(1000),
        state: "decided",
        source: "P1 (implementer question)",
        options: [],
        decision: "UTF-8",
        own,
      });
      h.sendMessage.mockClear();
      h.over();
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalled());
      const { objective } = contextJson(h.sendMessage.mock.calls[0][0]);
      expect(objective.detail).toContain("Partial context");
      expect(objective.decisions.map((d: { own?: unknown }) => d.own)).toEqual([
        undefined,
        { by: "default", behavior: true },
      ]);
    } finally {
      await h.stop();
    }
  });
  it("tells the hub that a plan waits no more as a build begins, and again once it is over", async () => {
    const h = await building();
    try {
      h.flag.objective = h.key;
      const [plan] = h.posted();
      const announced = () =>
        vi
          .mocked(h.ctx.ui.setStatus)
          .mock.calls.flatMap(([key, text]) =>
            key === "orca.pi/waits" && text ? [JSON.parse(text)] : [],
          )
          .at(-1);
      const ends = h.begins();
      expect(announced()).toEqual([]);
      ends();
      h.over();
      expect(announced()).toMatchObject([{ id: plan.question }]);
      // The draft of a pull request waits beside it, until it is settled.
      const pi = {
        appendEntry: h.appendEntry,
        sendMessage: () => {},
      } as unknown as ExtensionAPI;
      const draft = postDraft(pi, {
        cwd: h.ctx.cwd,
        repo: "o/r",
        branch: "feature/two-files",
        base: "main",
        head: "c".repeat(40),
        commits: 2,
        ready: false,
        title: "feat: two files",
        body: "why",
      });
      expect(announced()).toEqual([
        expect.objectContaining({ id: plan.question }),
        { id: draft.id, title: "Open the pull request for feature/two-files?" },
      ]);
      settleDraft(pi, draft.id, "Dropped", "quiet");
      expect(announced()).toMatchObject([{ id: plan.question }]);
    } finally {
      h.flag.objective = undefined;
      await h.stop();
    }
  });
  it("counts an approval as work of the session until all it leads to has begun, beside which nothing else starts", async () => {
    const h = await waiting();
    const release = h.holdGit();
    try {
      const going = await h.approving();
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("the start of the build of Two files"),
        "warning",
      );
      const taken = "the user's approval of its plan: wait for it to end";
      for (const [name, params] of Object.entries({
        obj_plan: { feedback: "Other names" },
        obj_start: {},
        obj_update: { write: { title: "Other" } },
        obj_investigate: { question: "Which?" },
        obj_spike: { question: "Which?" },
      }))
        await expect(
          h.call(name, { objective: h.key, ...params }),
          name,
        ).rejects.toThrow(taken);
      expect(
        data(
          await h.call("obj_update", { objective: h.key, read: "objective" }),
        ),
      ).toBeDefined();
      release();
      expect(await going()).toContain("its build did not start");
      // One approval: it is on record once.
      expect(h.types().filter((type) => type === "plan-answered")).toEqual([
        "plan-answered",
      ]);
    } finally {
      release();
      await h.stop();
    }
  });
  it("ends its session only once an approval came to what it leads to, and the next one asks nothing", async () => {
    const h = await waiting();
    const release = h.holdGit();
    let over = false;
    const going = await h.approving();
    const stopped = Promise.resolve(h.stop()).then(() => {
      over = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(over).toBe(false);
    release();
    await stopped;
    expect(await going()).toContain(
      "Plan 1 is installed, but its build did not",
    );
    // What kept the build from starting is told to whoever asked, and no
    // row says that it is built.
    expect(h.notices().join("\n")).not.toContain("Building plan");
    expect(loadPlan(h.repo, h.key)?.proposal).toBe(1);
    h.rewire();
    await h.start("reload");
    try {
      expect(askedNow()).toBeUndefined();
    } finally {
      await h.stop();
    }
  });
  it("stops a build after the phase it works on, or with now at its next checkpoint, and asks nothing", async () => {
    const h = await building();
    try {
      const stop = vi.fn();
      const select = vi.fn();
      h.ctx.ui.select = select;
      const ends = h.begins({ current: () => "P2", stop });
      await h.obj("stop");
      expect(stop.mock.calls).toEqual([["after", "P2"]]);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The build stops once P2 is committed.\n/obj stop now stops it at the next checkpoint instead: P2 then stays active, and /obj start resumes it.",
        "info",
      );
      await h.obj("stop", "now");
      expect(stop.mock.calls.at(-1)).toEqual(["now"]);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The build stops at its next checkpoint. P2 stays active, and /obj start resumes it.",
        "info",
      );
      await h.obj("stop", "later");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/^stop: takes at most now\n/),
        "error",
      );
      expect(stop).toHaveBeenCalledTimes(2);
      expect(select).not.toHaveBeenCalled();
      ends();
      // Between two phases there is none to commit or to keep active.
      const between = h.begins({ current: () => undefined, stop });
      await h.obj("stop");
      expect(stop.mock.calls.at(-1)).toEqual(["after", undefined]);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The build stops before its next phase begins. /obj start goes on with that one.",
        "info",
      );
      await h.obj("stop", "now");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The build stops now, between two phases. /obj start goes on with the next one.",
        "info",
      );
      between();
      // Final acceptance runs to its end unless the stop is now.
      const final = h.begins({
        current: () => undefined,
        accepting: () => true,
        stop,
      });
      await h.obj("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The build stops once final acceptance has run to its end: what it finds is recorded, and a fix phase it adds waits for /obj start.\n/obj stop now ends it at once instead: no verdict is recorded then, and /obj start goes on after the checks that had finished.",
        "info",
      );
      await h.obj("stop", "now");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "The build stops now, in the middle of final acceptance: no verdict is recorded, and /obj start goes on after the checks that had finished.",
        "info",
      );
      final();
    } finally {
      await h.stop();
    }
  });
  it("approves nothing when /obj stop comes over the approval, builds nothing when it comes after, and tells the model of a build by /obj start only once it runs", async () => {
    const h = await waiting();
    const start = vi.spyOn(LoopExecutor.prototype, "start");
    const release = h.holdGit();
    try {
      const going = await h.approving();
      await h.obj("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Stopping the build before it begins…",
        "info",
      );
      release();
      expect(await going()).toContain("the user took their approval back");
      expect(loadPlan(h.repo, h.key)).toBeUndefined();
      expect(h.types()).not.toContain("plan-answered");
      // It waits as before. Once their word installed it, a stop keeps the build.
      const executor = LoopExecutor.prototype as unknown as {
        begin(): Promise<never>;
      };
      const begin = vi
        .spyOn(executor, "begin")
        .mockImplementationOnce(async () => {
          await h.obj("stop");
          throw new Error("cut off");
        });
      h.settle();
      await expect(h.go(h.key)).rejects.toThrow(
        "Plan 1 is installed, but its build did not start: The build was stopped before it began",
      );
      begin.mockRestore();
      expect(loadPlan(h.repo, h.key)?.proposal).toBe(1);
      expect(h.types()).not.toContain("executor-started");
      expect(h.told().join("\n")).not.toContain("its build runs");

      // The next one they approve by the command, which the model hears of
      // once its build runs.
      h.settle();
      await h.plan(h.key, "Other names");
      const starts = Promise.withResolvers<never>();
      const calls = start.mock.calls.length;
      start.mockImplementationOnce(async (_ctx, _repo, _key, options) => {
        const loop = await starts.promise;
        options?.begun?.();
        return loop;
      });
      const before = h.told().length;
      sentWith("/obj start", askedNow());
      const command = h.obj("start");
      await vi.waitFor(() => expect(start.mock.calls.length).toBe(calls + 1));
      // Nothing says that it is built before its build has started.
      expect(h.told()).toHaveLength(before);
      expect(h.notices().join("\n")).not.toContain("Building plan");
      starts.resolve({ phases: ["P1"] } as never);
      await command;
      expect(h.notices().at(-1)).toMatch(/^Building plan 2 · /);
      expect(h.told().slice(before)).toEqual([
        "[Orca] The user approved plan 2 with /obj start: it is installed, and its build runs.",
      ]);
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Build started · P1",
        "info",
      );
    } finally {
      release();
      await h.stop();
    }
  });
  it("starts nothing by a word from before the user approved the plan, whatever they write after it", async () => {
    const h = await waiting();
    try {
      const changed = refusals.wordUsed.model;
      const start = () => h.call("obj_start", { objective: h.key });
      // A turn of theirs, over which they approve the plan by the command.
      await h.send("why two phases?");
      sentWith("/obj start", askedNow());
      await h.obj("start");
      expect(loadPlan(h.repo, h.key)?.proposal).toBe(1);
      await expect(start()).rejects.toThrow(changed);
      // Queued behind that turn, or the hub's: neither is behind this call.
      await h.queue("and the docs?");
      h.reaches({ role: "custom", customType: "orca:hub", details: {} });
      await expect(start()).rejects.toThrow(changed);
      // They ask for it now, of the plan there is.
      h.reaches({ role: "user" });
      await expect(start()).rejects.toThrow("/health setup");
    } finally {
      await h.stop();
    }
  });
  it("starts nothing by the instructions of a command from before the user approved the plan", async () => {
    const h = await waiting();
    try {
      await h.installs(h.key);
      await h.plan(h.key, "Other names");
      /** What the command has the model do, once that has its turn. */
      const given = async (meanwhile?: () => Promise<unknown>) => {
        const run = h.exec.getMockImplementation() as ExtensionAPI["exec"];
        if (meanwhile)
          h.exec.mockImplementationOnce(async (...args) => {
            await meanwhile();
            return run(...args);
          });
        await h.obj("start", "add notes");
        const message = h.sendMessage.mock.calls.at(-1)?.[0];
        return () => {
          h.reaches({ role: "custom", ...message });
          return h.call("obj_start", { objective: h.key });
        };
      };
      const queued = await given();
      await h.installs(h.key);
      await expect(queued()).rejects.toThrow(refusals.wordUsed.model);
      // Approved before the command had even found the repository.
      await h.plan(h.key, "Still other names");
      const late = await given(h.approved);
      await expect(late()).rejects.toThrow(refusals.wordUsed.model);
      const after = await given();
      await expect(after()).rejects.toThrow("/health setup");
    } finally {
      await h.stop();
    }
  });
  it.each([
    ["obj_start", "installed"],
    ["/obj start", "installed"],
    ["obj_start", "outdated"],
    ["/obj start", "outdated"],
  ])(
    "starts nothing by %s when the plan is approved, and %s, while the repository is looked up",
    async (what, comes) => {
      const h = await waiting();
      if (comes === "outdated") {
        await h.installs(h.key);
        await h.plan(h.key, "Other names");
        await h.call("obj_update", {
          objective: h.key,
          write: { title: "Two more files" },
        });
      }
      h.reaches({ role: "user" });
      // The lookup of the call that comes next, which outlasts the approval.
      const held = Promise.withResolvers<void>();
      const run = h.exec.getMockImplementation() as ExtensionAPI["exec"];
      let looking = false;
      h.exec.mockImplementationOnce(async (...args) => {
        looking = true;
        await held.promise;
        return run(...args);
      });
      try {
        const started =
          what === "obj_start"
            ? h.call("obj_start", { objective: h.key }).then(
                () => "started",
                (error) => String(error),
              )
            : Promise.resolve(h.obj("start")).then(() =>
                String(vi.mocked(h.ctx.ui.notify).mock.calls.at(-1)?.[0]),
              );
        await vi.waitFor(() => expect(looking).toBe(true));
        expect(await h.approved()).toBe(comes);
        held.resolve();
        expect(await started).toMatch(/ing (was )?started: /);
        expect(h.types()).not.toContain("executor-started");
      } finally {
        held.resolve();
        await h.stop();
      }
    },
  );
  it("refuses to go on from an ad hoc phase into the installed plan while a newer one waits", async () => {
    const h = await waiting();
    try {
      await h.installs(h.key);
      await h.plan(h.key, "Other names");
      h.reaches({ role: "user" });
      const phase = {
        title: "Add notes",
        goal: "notes.txt exists",
        design: [],
        acceptance: [{ id: "N1", command: "true", args: [], timeout: 10000 }],
      };
      const start = (params: object) =>
        h.call("obj_start", { objective: h.key, ...params });
      await expect(start({ until: "P2", phase })).rejects.toThrow(
        "a newer plan waits",
      );
      // Alone it builds itself, and approves nothing.
      await expect(start({ phase })).rejects.toThrow("/health setup");
      expect(h.types().filter((type) => type === "plan-answered")).toHaveLength(
        1,
      );
      expect(loadPlan(h.repo, h.key)?.proposal).toBe(1);
    } finally {
      await h.stop();
    }
  });
  it("asks again about a plan that /tree took out of the chat while the planning looked at it", async () => {
    const h = await waiting();
    const release = h.holdGit();
    const { buildContextEntries } = h.ctx.sessionManager;
    try {
      const lookedUp = h.exec.mock.calls.length;
      const starting = h.call("obj_plan", { objective: h.key });
      await vi.waitFor(() =>
        expect(
          h.exec.mock.calls
            .slice(lookedUp)
            .some(([, args]) =>
              args.some((arg) => arg.includes("refs/heads/")),
            ),
        ).toBe(true),
      );
      const left = h.appendEntry.mock.calls.length;
      h.ctx.sessionManager.buildContextEntries = () =>
        buildContextEntries().slice(left);
      await h.event("session_tree");
      expect(askedNow()).toBeUndefined();
      release();
      await starting;
      expect(h.types()).not.toContain("plan-answered");
      expect(h.posted()).toHaveLength(2);
      expect(askedNow()).toBe(h.posted()[0].question);
    } finally {
      release();
      h.ctx.sessionManager.buildContextEntries = buildContextEntries;
      await h.stop();
    }
  });
  it("says an approved plan in one row once its build has started, which has the phases once it is opened", async () => {
    const h = await waiting();
    const start = vi
      .spyOn(LoopExecutor.prototype, "start")
      .mockImplementationOnce(async (_ctx, _repo, _key, options) => {
        options?.begun?.();
        return { phases: ["P1", "P2"] } as never;
      });
    try {
      await h.go(h.key);
      expect(start).toHaveBeenCalledTimes(1);
      expect(
        h.appendEntry.mock.calls.findLast(([type]) => type === "obj:notice"),
      ).toEqual([
        "obj:notice",
        {
          level: "info",
          text: "Building plan 1 · 2 phases\nTwo files\nP1 Create a\nP2 Create b",
        },
      ]);
    } finally {
      await h.stop();
    }
  });
  it.each([
    ["still fits them", "true"],
    ["does not fit them any more", "false"],
  ])(
    "says in a line which checks changed since the plan was made that is approved, which %s",
    async (what, run) => {
      const h = await waiting();
      const start = vi
        .spyOn(LoopExecutor.prototype, "start")
        .mockResolvedValueOnce({ phases: ["P1", "P2"] } as never);
      const ids = ["lint", "types", "units", "docs"];
      const file = checksFile(h.repo.root);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          provenance: { derivedAt: "now", sources: {} },
          checks: ids.map((id) => ({
            ...{ id, run: "true", timeout: 60, gate: "phase" },
          })),
        }),
      );
      const refused = { ok: false, refusals: [] } as never;
      const validated = vi.spyOn(planValidation, "validatePlan");
      if (run === "false") validated.mockReturnValueOnce(refused);
      try {
        if (run === "false") {
          await expect(h.go(h.key)).rejects.toThrow(
            /^Nothing was installed or built: that plan does not fit the repository's checks any more, which changed since it was made \(lint, types, units and 1 more are new\)\. A new one is needed/,
          );
          expect(start).not.toHaveBeenCalled();
        } else await h.go(h.key);
        const row = `The repository's checks changed since plan 1 was made, which ${what}: lint, types, units`;
        expect(h.appendEntry).toHaveBeenCalledWith("obj:notice", {
          level: run === "true" ? "info" : "warning",
          text: `${row}, docs are new`,
          closed: `${row} and 1 more are new`,
        });
        expect(JSON.stringify(h.sendMessage.mock.calls)).toContain(
          `[Orca] ${row}, docs are new`,
        );
      } finally {
        validated.mockRestore();
        start.mockRestore();
        await h.stop();
      }
    },
  );
  it("records an approval before the plan is refused or cannot be written, and says which", async () => {
    const h = await waiting();
    const install = vi.spyOn(planValidation, "validatePlan");
    try {
      const refusal = { code: "x", message: "P1 may not go" };
      install.mockReturnValueOnce({ ok: false, refusals: [refusal] } as never);
      await expect(h.go(h.key, "build it")).rejects.toThrow(
        /^The plan was not installed: Proposal 1 no longer/,
      );
      expect(
        objectiveStore
          .journalEvents(h.repo, h.key)
          .slice(-2)
          .map(({ type, data }) => [type, (data as { words?: string }).words]),
      ).toEqual([
        ["plan-answered", "build it"],
        ["proposal-feedback", undefined],
      ]);
      expect(askedNow()).toBeUndefined();
      h.settle();

      // Recorded, and nothing came of it: it still waits.
      await h.plan(h.key);
      install.mockImplementationOnce(() => {
        throw new Error("No space left");
      });
      const before = h.posted().length;
      await expect(h.go(h.key)).rejects.toThrow(
        "The plan was not installed: No space left",
      );
      // It is before them as it was, and the model has what went wrong.
      expect(h.posted()).toHaveLength(before);
      expect(askedNow()).toBe(h.posted().at(-1)?.question);
      install.mockRestore();
      expect(loadPlan(h.repo, h.key)).toBeUndefined();
      // Once that is put right the same order still stands: nobody has to give
      // it again for the very plan it was about.
      await expect(h.call("obj_start", { objective: h.key })).rejects.toThrow(
        "is installed, but its build did not start",
      );
      expect(loadPlan(h.repo, h.key)?.proposal).toBe(2);
    } finally {
      install.mockRestore();
      await h.stop();
    }
  });
  it("asks nothing about a plan that is not the one shown, though it is put back", async () => {
    const h = await waiting();
    await h.stop();
    const file = path.join(
      objectiveStore.objectiveDir(h.repo, h.key),
      "plan",
      "proposed-1.json",
    );
    const before = fs.readFileSync(file, "utf8");
    const proposal = JSON.parse(before);
    proposal.plan.risks = ["Slipped in"];
    fs.writeFileSync(file, JSON.stringify(proposal));
    h.appendEntry.mockClear();
    h.rewire();
    await h.start("new");
    try {
      expect(h.posted()).toEqual([]);
      expect(h.notices().at(-1)).toContain("not the one you were shown");
      fs.writeFileSync(file, before);
      await expect(h.go(h.key)).rejects.toThrow("No plan is installed");
      expect(h.types().at(-1)).toBe("plan-outdated");
    } finally {
      await h.stop();
    }
  });
  it("asks again, and does nothing by itself, after an answer that was cut off before anything was installed, a numbered one too", async () => {
    const h = await waiting();
    const [{ question }] = h.posted();
    await h.stop();
    objectiveStore.journal(h.repo, h.key, "plan-answered", {
      question: question as string,
      // As one was recorded when a number answered a plan.
      option: 1,
      words: "1",
    });
    h.rewire();
    await h.start("resume");
    try {
      expect(h.notices().at(-1)).toContain("cut off before anything");
      // Below that, though the chat has it further up.
      expect(h.posted().map((one) => one.question)).toEqual([
        question,
        question,
      ]);
      expect(askedNow()).toBe(question);
      expect(loadPlan(h.repo, h.key)).toBeUndefined();
      // Told once: /tree and a compaction ask again without a word.
      const told = h.notices().length;
      for (const event of ["session_tree", "session_compact", "session_tree"])
        await h.event(event);
      expect(h.notices()).toHaveLength(told);
      expect(h.posted()).toHaveLength(2);
      expect(askedNow()).toBe(question);
      await h.installs(h.key);
    } finally {
      await h.stop();
    }
  });
  it("puts a plan that waits from before in the chat again, as it is asked about now", async () => {
    const h = await waiting();
    const [{ question }] = h.posted();
    await h.stop();
    // What the chat has is the entry of an Orca that took a number.
    const entry = h.appendEntry.mock.calls.find(
      ([type]) => type === "orca:document",
    )?.[1] as { title: string; summary: string };
    entry.title = "Plan for Two files";
    entry.summary +=
      "\n\n**Build plan 1?** Write `1` build it, `2` just save it, or write what to change.\n";
    h.rewire();
    await h.start("resume");
    try {
      expect(h.posted().map((one) => one.question)).toEqual([
        question,
        question,
      ]);
      expect(h.posted()[1]).toMatchObject({
        title: "Plan 1 · 2 phases · build it?",
        summary: "P1 Create a\nP2 Create b",
      });
      // So it is where /tree leaves only what the chat had before.
      const { buildContextEntries } = h.ctx.sessionManager;
      h.ctx.sessionManager.buildContextEntries = () =>
        buildContextEntries().filter(
          (one) => (one as { data?: unknown }).data === entry,
        );
      await h.event("session_tree");
      h.ctx.sessionManager.buildContextEntries = buildContextEntries;
      expect(h.posted()).toHaveLength(3);
      expect(h.posted()[2]).toEqual(h.posted()[1]);
      // Their word approves it, as any that waits.
      await h.installs(h.key);
      expect(loadPlan(h.repo, h.key)?.proposal).toBe(1);
    } finally {
      await h.stop();
    }
  });
  it("builds a plan on the user's order though nothing says that they saw it, and says which it was", async () => {
    const h = await waiting();
    await h.stop();
    h.flag.objective = h.key;
    h.rewire();
    await h.start("resume");
    try {
      expect(askedNow()).toBeUndefined();
      starts();
      await h.send("build the plan");
      const { details, ...result } = await h.call("obj_start", {
        objective: h.key,
      });
      expect(data(result as never)).toMatchObject({
        approved: 1,
        unseen: true,
        next: expect.stringContaining("say in a line which plan is built"),
      });
      expect(details).toEqual(
        expect.not.objectContaining({ told: expect.anything() }),
      );
      expect((details as { summary: string }).summary).toMatch(
        /^Plan 1 approved · it may not have been on your screen · Build started/,
      );
      expect(
        objectiveStore
          .journalEvents(h.repo, h.key)
          .find(({ type }) => type === "plan-answered")?.data,
      ).toMatchObject({ words: "build the plan" });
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
            coverage: ["R1", "R2", "C1"].map((id) => ({
              briefId: id,
              met: true,
              evidence: id,
              by: "reading",
            })),
            differences: [],
            conflicts: [],
            history: [],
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
      const key = await h.begin("Two files");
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
      const checks = path.join(h.repo.root, ".orca", "checks.json");
      fs.mkdirSync(path.dirname(checks), { recursive: true });
      fs.writeFileSync(
        checks,
        JSON.stringify({
          provenance: { derivedAt: "now", sources: {} },
          checks: [{ id: "lint", run: "true", timeout: 60, gate: "phase" }],
        }),
      );
      await h.plan(key);
      await h.obj("stop");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "No build is running for this objective.",
        "info",
      );
      const stateOf = (id: string) =>
        loadPlan(h.repo, key)?.phases.find((p) => p.id === id)?.state;
      // Their word for the plan that waits, as far as they said: it is
      // approved, installed and built up to there.
      const started = await h.go(key, "build up to P1", { until: "P1" });
      expect(started).toMatchObject({
        objective: key,
        status: "started",
        approved: 1,
        phases: ["P1"],
        adHoc: null,
      });
      expect(
        objectiveStore
          .journalEvents(h.repo, key)
          .flatMap(({ type, data }) =>
            type === "plan-answered" ? [(data as { words: string }).words] : [],
          ),
      ).toEqual(["build up to P1"]);

      await vi.waitFor(() =>
        expect(h.sendMessage.mock.calls.at(-1)?.[0].details.summary).toBe(
          "Build · Finished P1, as asked",
        ),
      );
      expect(stateOf("P1")).toBe("done");
      expect(stateOf("P2")).toBe("pending");
      const [ended, delivery] = h.sendMessage.mock.calls.at(-1) ?? [];
      expect(delivery.triggerTurn).toBe(false);
      expect(contextJson(ended).request).toBe(
        "The build ended: Finished P1, as asked. Stopped after P1 (--until)",
      );
      // The build's own notice said it in the chat: this one is the model's alone.
      expect(ended.display).toBe(false);
      expect(ended.content).toContain("The build ended: Finished P1");
      expect(
        h.appendEntry.mock.calls
          .map(([, data]) => (data as { text?: string }).text)
          .join("\n"),
      ).toContain("Finished P1, as asked");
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
      h.reaches({ role: "user" });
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
      await vi.waitFor(() =>
        expect(contextJson(h.sendMessage.mock.calls.at(-1)?.[0]).request).toBe(
          "The build ended: Finished P3, as asked. Stopped after P3 (--until)",
        ),
      );
      await vi.waitFor(() =>
        expect(h.ctx.ui.notify).toHaveBeenCalledWith(
          "The build ended (Finished P3, as asked) but the conversation could not be told: session gone. /obj status shows where it stands",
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
      expect(contextJson(adHoc).request).toMatch(
        /^The user ran \/obj start --until P3 with instructions: "add a notes file"\. .*obj_start.*until P3/,
      );

      // The chat does not take this build's last notice: then the context
      // message is the line that says how it ended.
      const append = h.appendEntry.getMockImplementation();
      h.appendEntry.mockImplementation((type, data) => {
        if ((data as { text?: string })?.text?.startsWith("Finished"))
          throw new Error("no chat");
        return append?.(type, data);
      });
      await h.obj("start");
      expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
        "Build started · P2",
        "info",
      );
      await vi.waitFor(() => expect(stateOf("P2")).toBe("done"));
      await vi.waitFor(() =>
        expect(contextJson(h.sendMessage.mock.calls.at(-1)?.[0]).request).toBe(
          "The build ended: Finished. Every phase is done and final acceptance passed",
        ),
      );
      expect(h.sendMessage.mock.calls.at(-1)?.[0].display).toBe(true);
      h.appendEntry.mockImplementation(append ?? (() => {}));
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
  });
  it("archives the loaded objective with /obj archive, restores it with --undo, and /obj open adds its worktree back", async () => {
    const h = await harness(discussion);
    try {
      const key = await h.begin("--base main Park this");
      const worktree = path.join(h.repo.root, "orca-park-this");
      fs.writeFileSync(path.join(worktree, "draft.txt"), "draft\n");
      // It asks nothing.
      const confirm = vi.fn(async () => false);
      h.ctx.ui.confirm = confirm;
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
        "Not archived: A build of Park this runs. /obj open park-this goes to it, and /obj stop there stops the build",
        "warning",
      );
      lock.release();
      await h.obj("archive");
      expect(confirm).not.toHaveBeenCalled();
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
          text: expect.stringMatching(
            /^Set Park this aside: it has not landed\.\nIts uncommitted changes were committed as "wip: Park this" \([0-9a-f]{7}\)\.\nRemoved the worktree orca-park-this and the branch feature\/park-this\.\nIts commits are kept at refs\/orca\/archive\/park-this\. \/obj archive --undo park-this brings it back\.$/,
          ),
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
  it("says in a row of its own which checks went from the repository's list with an archive, or did not", async () => {
    const h = await harness(discussion);
    const retire = vi.spyOn(retiredChecks, "retireChecks");
    const listed = vi
      .spyOn(retiredChecks, "stillListed")
      .mockReturnValue({ ids: [] });
    try {
      await h.begin("--base main Park this");
      const ids = ["lint", "types", "units", "docs"];
      retire.mockResolvedValueOnce({ ids, copy: "/kept/checks.json" });
      await h.obj("archive");
      const took = (named: string) =>
        `Took ${named} off the repository's list of checks: the plan of Park this ended them, and its work is in the trunk`;
      expect(h.appendEntry).toHaveBeenLastCalledWith("obj:notice", {
        level: "info",
        text: `${took("lint, types, units, docs")}\nThe list from before is kept in /kept/checks.json`,
        closed: took("lint, types, units and 1 more"),
      });
      await h.begin("--base main Park that");
      retire.mockResolvedValueOnce({ ids: ["lint"], kept: "it is a link" });
      await h.obj("archive");
      const text =
        "The plan of Park that ended lint, but the repository's list of checks was left as it is: it is a link. /health setup makes the list again";
      expect(h.appendEntry).toHaveBeenLastCalledWith("obj:notice", {
        ...{ level: "warning", text, closed: text },
      });
      await h.begin("--base main Park all");
      listed.mockReturnValueOnce({ ids });
      await h.obj("archive");
      const stay = (named: string) =>
        `${named} stay on the repository's list of checks: the plan of Park all ended them, but that work was not found in the trunk. If it landed, as by a squash, /health setup makes the list again`;
      expect(h.appendEntry).toHaveBeenLastCalledWith("obj:notice", {
        level: "info",
        text: stay("lint, types, units, docs"),
        closed: stay("lint, types, units and 1 more"),
      });
    } finally {
      retire.mockRestore();
      listed.mockRestore();
      await h.stop();
    }
  });
  it("reads where another objective stands, by its name, and keeps its own loaded", async () => {
    const h = await harness(discussion);
    try {
      const other = await h.begin("First idea");
      const key = await h.begin("Second idea");
      const context = await h.call("obj_context", { objective: "first-idea" });
      expect(data(context)).toMatchObject({
        objective: other,
        status: expect.stringContaining("First idea"),
      });
      expect(loadedObjective(h.repo)).toBe(key);
      await expect(
        h.call("obj_context", { objective: "no-such" }),
      ).rejects.toThrow("no-such");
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
      const key = await h.begin("First idea");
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
      // Taken now: the hub has one of its own, which these hooks keep in its place.
      const begins = h.hooks.get("before_agent_start") as (
        event: never,
        ctx: ExtensionContext,
      ) => Promise<unknown>;
      const key = await h.begin("Switch target");
      const calls = h.sendMessage.mock.calls.length;
      await h.start();
      expect(loadedObjective(h.repo)).toBeUndefined();
      expect(h.sendMessage.mock.calls.length).toBe(calls);
      h.ctx.cwd = path.join(h.repo.root, "orca-switch-target");
      await h.start("resume");
      expect(loadedObjective(h.repo)).toBe(key);
      // Made as the first run begins, by what is so then, and once.
      expect(h.sendMessage.mock.calls.length).toBe(calls);
      await h.call("obj_update", {
        objective: key,
        write: { outcome: "Settled since" },
      });
      const { message } = (await begins({} as never, h.ctx)) as {
        message: { content: string; details: { summary: string } };
      };
      expect(message.details.summary).toBe("Loaded · Switch target");
      expect(contextJson(message).objective.key).toBe(key);
      expect(message.content).toContain("Settled since");
      // Until it is in the conversation: a run may fail before that.
      expect(await begins({} as never, h.ctx)).toBeDefined();
      h.reaches({ role: "custom", customType: "orca:context", ...message });
      expect(await begins({} as never, h.ctx)).toBeUndefined();
    } finally {
      await h.stop();
    }
  });
  it("keeps a hosted session on its objective, and says when it is not in its worktree", async () => {
    const h = await harness(discussion);
    try {
      h.flag.objective = await h.begin("Hosted thing");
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
