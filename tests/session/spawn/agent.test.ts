import * as fs from "node:fs";
import { validateToolArguments } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  initTheme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { spawnedAgent } from "../../../src/agents/spawned.ts";
import {
  listRecordings,
  type SubagentHandle,
  type SubagentResult,
} from "../../../src/core/subagents/api.ts";
import {
  logRoot,
  type RowChoice,
  refreshLogRoot,
} from "../../../src/session/agents/api.ts";
import {
  ANSWER_LIMIT,
  dataNote,
  FAILURE_LIMIT,
  PROMPT_LIMIT,
  type SpawnDeps,
  type SpawnDetails,
  spawnTool,
  TIME_LIMIT_MS,
} from "../../../src/session/spawn/agent.ts";
import { plain } from "../../core/conversation/fixture.ts";
import { spawnScripted } from "../../core/subagents/fixtures/children.ts";
import {
  type ConventionalRepo,
  createConventionalRepo,
  exec,
} from "../../core/worktree/fixture.ts";

// One repository for the file: only its log root is used, and one test records there.
let repo: ConventionalRepo;
beforeAll(async () => {
  initTheme("dark");
  repo = createConventionalRepo();
  await refreshLogRoot(exec, repo.root);
});
afterAll(() => repo.cleanup());
afterEach(() => vi.useRealTimers());

/** A session there, on a model of pi's, with its log root as a start leaves it. */
function session(): ExtensionContext {
  return {
    cwd: repo.root,
    model: { provider: "openai", id: "gpt" },
    thinkingLevel: "high",
    sessionManager: { getSessionId: () => "pi-1" },
    modelRegistry: (() => {
      const models = [
        { provider: "openai", id: "gpt", reasoning: true },
        { provider: "google", id: "gemini", reasoning: true },
        // One that does not think.
        { provider: "openai", id: "plain" },
      ];
      return { getAvailable: () => models, getAll: () => models };
    })(),
  } as unknown as ExtensionContext;
}

type Spawned = Parameters<SpawnDeps["spawn"]>;

/** Agents that answer when the test says so, and count their kills. */
function agents() {
  const spawned: Spawned[] = [];
  const settled: PromiseWithResolvers<SubagentResult>[] = [];
  const kills: number[] = [];
  const spawn: SpawnDeps["spawn"] = (...args) => {
    const index = spawned.push(args) - 1;
    const one = Promise.withResolvers<SubagentResult>();
    settled.push(one);
    kills.push(0);
    const handle: SubagentHandle = {
      id: `a${index + 1}`,
      sessionFile: `/logs/a${index + 1}.jsonl`,
      wait: () => one.promise,
      kill: () => {
        kills[index] = (kills[index] ?? 0) + 1;
        one.resolve({
          status: "aborted",
          output: "",
          exitCode: null,
          abortReason: "owner",
        });
      },
    };
    return handle;
  };
  const answer = (output: string, index = 0) =>
    settled[index]?.resolve({ status: "completed", output, exitCode: 0 });
  const fail = (result: Partial<SubagentResult>, index = 0) =>
    settled[index]?.resolve({
      status: "failed",
      output: "",
      exitCode: 1,
      ...result,
    } as SubagentResult);
  return { spawn, spawned, kills, answer, fail };
}

const follow: SpawnDeps["follow"] = () => () => {};

type Tool = ReturnType<typeof spawnTool>["tool"];
type Params = Parameters<Tool["execute"]>[1];

function made(deps: Partial<SpawnDeps>) {
  const { tool, calls } = spawnTool(exec as unknown as ExtensionAPI, {
    follow,
    ...deps,
  });
  const call = (
    params: Params = {
      title: "A look",
      prompt: "Read src/a.ts and say what it exports.",
    },
    signal?: AbortSignal,
    ctx = session(),
  ) => {
    const updates: SpawnDetails[] = [];
    const result = tool.execute(
      "call-1",
      params,
      signal,
      (update) => updates.push(update.details),
      ctx as Parameters<Tool["execute"]>[4],
    );
    return { result, updates };
  };
  return { tool, calls, call };
}

/** What a call that gave no answer told the model, and its row. */
async function failed(result: ReturnType<Tool["execute"]>) {
  const output = await result;
  expect(output.isError).toBe(true);
  const [part] = output.content;
  return {
    text: part?.type === "text" ? part.text : "",
    details: output.details,
  };
}

/** `params` as Pi hands them to `execute`: through its own check of the schema. */
function validated(tool: Tool, params: Record<string, unknown>): Params {
  return validateToolArguments(
    tool as never,
    {
      type: "toolCall",
      id: "call-1",
      name: tool.name,
      arguments: params,
    } as never,
  ) as Params;
}

const RUNS = "openai/gpt, high thinking";

/** The rows of a call that ended with `output`, as Pi's chat draws them. */
function rowsOf(tool: object, output: object, expanded = false): string[] {
  const component = new ToolExecutionComponent(
    "spawn_agent",
    "c1",
    { title: "A look", prompt: "A task" },
    {},
    tool as never,
    { requestRender: () => {} } as never,
    "/r",
  );
  component.setExpanded(expanded);
  component.updateResult({ isError: false, ...output } as never);
  const [blank, ...rows] = plain(component.render(200));
  expect(blank).toBe("");
  return rows.map((row) => row.trimEnd());
}

describe("spawn_agent", () => {
  it("starts one agent that only reads, in the session's directory, on the default row, and returns its answer as data", async () => {
    const all = agents();
    const { result, updates } = made({ spawn: all.spawn }).call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    const [parent, definition, opts] = all.spawned[0] as Spawned;
    expect(definition).toBe(spawnedAgent);
    expect(parent).toMatchObject({ cwd: repo.root, sessionId: "pi-1" });
    // The default row of a repository that stores none: pi, on the session's.
    expect(opts).toEqual({
      prompt: "The task:\n\nRead src/a.ts and say what it exports.",
      harness: "pi",
      model: "openai/gpt",
      provider: "openai",
      thinking: "high",
      tools: ["read", "grep", "find", "ls"],
      exact: true,
      reportsFailure: true,
      unowned: true,
    });
    // The row hears what runs before the agent says anything.
    expect(updates).toEqual([{ runs: RUNS }]);

    all.answer("\nIt exports `a`.\n");
    const output = await result;
    expect(output.isError).toBeUndefined();
    expect(output.content).toEqual([
      { type: "text", text: `${dataNote(RUNS)}\n\nIt exports \`a\`.` },
    ]);
    expect(output.details).toEqual({ runs: RUNS, answer: "It exports `a`." });
  });

  it("runs on the model, harness and thinking level the call names", async () => {
    const all = agents();
    const { result } = made({ spawn: all.spawn }).call({
      title: "A look",
      prompt: "A task",
      model: "claude-opus-5-6",
      thinking: "low",
    });
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    const opts = all.spawned[0]?.[2];
    expect(opts).toMatchObject({
      harness: "claude",
      model: "claude-opus-5-6",
      thinking: "low",
      exact: true,
    });
    expect(opts).not.toHaveProperty("provider");
    all.answer("Done.");
    expect((await result).details?.runs).toBe(
      "claude-opus-5-6 on Claude Code, low thinking",
    );
  });

  it("follows the default row for what the call leaves out", async () => {
    const all = agents();
    const base: RowChoice = {
      harness: "claude",
      model: "claude-sonnet-5-6",
      thinking: "minimal",
    };
    const { result } = made({
      spawn: all.spawn,
      base: async () => base,
    }).call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    expect(all.spawned[0]?.[2]).toMatchObject({
      harness: "claude",
      model: "claude-sonnet-5-6",
      thinking: "minimal",
    });
    all.answer("Done.");
    await result;
  });

  it("runs, and says, the thinking level that pi makes of the default for a model that takes no other", async () => {
    const all = agents();
    const { result, updates } = made({ spawn: all.spawn }).call({
      title: "A look",
      prompt: "A task",
      model: "openai/plain",
    });
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    expect(all.spawned[0]?.[2].thinking).toBe("off");
    expect(updates).toEqual([{ runs: "openai/plain, off thinking" }]);
    all.answer("Done.");
    const output = await result;
    expect(output.content[0]).toMatchObject({
      text: expect.stringContaining("An agent on openai/plain, off thinking"),
    });
  });

  it("starts nothing for a thinking level the model does not take", async () => {
    const all = agents();
    const { result } = made({ spawn: all.spawn }).call({
      title: "A look",
      prompt: "A task",
      model: "openai/plain",
      thinking: "high",
    });
    expect(await failed(result)).toEqual({
      text: 'No agent was started: openai/plain takes no thinking level "high" here. It takes: off. Call again with one that is offered, or ask the user which they mean.',
      details: {
        failed:
          'No agent was started: openai/plain takes no thinking level "high" here.',
      },
    });
    expect(all.spawned).toEqual([]);
  });

  it("starts nothing for a model that is not offered, and names some that are", async () => {
    const all = agents();
    const { result, updates } = made({ spawn: all.spawn }).call({
      title: "A look",
      prompt: "A task",
      model: "openai/gpt-9",
    });
    const { text, details } = await failed(result);
    expect(text).toMatch(
      /^No agent was started: nothing offers a model called "openai\/gpt-9"\. pi offers: openai\/gpt, openai\/plain, google\/gemini\. claude offers: .*Call again with one that is offered/,
    );
    // The row's line is the finding alone.
    expect(details).toEqual({
      failed:
        'No agent was started: nothing offers a model called "openai/gpt-9".',
    });
    expect(all.spawned).toEqual([]);
    expect(updates).toEqual([]);
  });

  it("starts nothing for a model of blanks", async () => {
    const all = agents();
    const { result } = made({ spawn: all.spawn }).call({
      title: "A look",
      prompt: "A task",
      model: " ",
    });
    expect((await failed(result)).details?.failed).toBe(
      "No agent was started: the model's name is blank.",
    );
    expect(all.spawned).toEqual([]);
  });

  it.each([
    [
      ["grep", "read"],
      ["read", "grep"],
    ],
    [["ls", "ls"], ["ls"]],
    [[], []],
  ])("narrows the tools to %j", async (asked, tools) => {
    const all = agents();
    const { result } = made({ spawn: all.spawn }).call({
      title: "A look",
      prompt: "A task",
      tools: asked,
    });
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    expect(all.spawned[0]?.[2].tools).toEqual(tools);
    all.answer("Done.");
    await result;
  });

  // Each through Pi's own check of the schema, as a model's call comes in.
  it.each([
    [
      { tools: ["read", "bash"] },
      "No agent was started: it can only be given tools that read. Its tools are read, grep, find, ls, and `tools` can only leave some of them out.",
    ],
    [
      { tools: ["mcp__server__tool"] },
      "No agent was started: it can only be given tools that read. Its tools are read, grep, find, ls, and `tools` can only leave some of them out.",
    ],
    [
      { thinking: "max" },
      'No agent was started: openai/gpt takes no thinking level "max" here. It takes: off, minimal, low, medium, high. Call again with one that is offered, or ask the user which they mean.',
    ],
    [
      { harness: "codex" },
      'No agent was started: there is no harness called "codex". The harnesses are: pi, claude. Leave `harness` out unless the user named one.',
    ],
    [
      { title: "A look", prompt: "x".repeat(PROMPT_LIMIT + 1) },
      `No agent was started: its task is too long. It has ${PROMPT_LIMIT + 1} characters, and ${PROMPT_LIMIT} are the most. Name the files to read rather than quote them.`,
    ],
    [
      { title: "A look", prompt: " \n\t" },
      "No agent was started: it was given no task. Say in `prompt` what it is to do.",
    ],
  ])(
    "refuses %j as Pi hands it over, naming every choice and repeating nothing long",
    async (params, said) => {
      const all = agents();
      const { tool, call } = made({ spawn: all.spawn });
      const { result } = call(
        validated(tool, { title: "A look", prompt: "A task", ...params }),
      );
      const { text, details } = await failed(result);
      expect(text).toBe(said);
      expect(said.startsWith(`${details?.failed} `)).toBe(true);
      expect(all.spawned).toEqual([]);
    },
  );

  it("leaves to its own refusals what Pi's check would say badly", () => {
    const { tool } = made({});
    // Pi names one choice of a list and repeats every argument, a long task too.
    for (const params of [
      { title: "A look", prompt: "x".repeat(PROMPT_LIMIT * 2) },
      {
        title: "A look",
        prompt: "A task",
        thinking: "max",
        harness: "codex",
        tools: ["bash"],
      },
    ])
      expect(validated(tool, params)).toEqual(params);
    // What is no call of this tool at all is still Pi's to refuse.
    expect(() =>
      validated(tool, { title: "A look", prompt: "A task", bash: true }),
    ).toThrow(/^Validation failed for tool "spawn_agent"/);
    expect(() => validated(tool, {})).toThrow(/prompt/);
  });

  it("offers the model no parameter to ask for more than reading", () => {
    const { tool } = made({});
    const { properties } = tool.parameters as unknown as {
      properties: Record<string, { description: string }>;
    };
    expect(Object.keys(properties).sort()).toEqual([
      "harness",
      "model",
      "prompt",
      "thinking",
      "title",
      "tools",
    ]);
    expect(properties.tools?.description).toContain("read, grep, find, ls");
    expect(properties.harness?.description).toContain("pi or claude");
    expect(properties.thinking?.description).toContain(
      "off, minimal, low, medium, high, xhigh",
    );
  });

  it("runs the calls of one reply together, each on its own model", async () => {
    // Pi runs a reply's calls one by one once a tool of it asks for that.
    expect(made({}).tool).not.toHaveProperty("executionMode");
    const all = agents();
    const { call } = made({ spawn: all.spawn });
    const first = call({
      title: "A look",
      prompt: "One",
      model: "google/gemini",
    });
    const second = call({
      title: "A look",
      prompt: "Two",
      model: "claude-haiku-5-5",
    });
    await vi.waitFor(() => expect(all.spawned).toHaveLength(2));
    // Each looks the default row up by itself, so either may start first.
    const two = all.spawned.findIndex(([, , opts]) =>
      opts.prompt.endsWith("Two"),
    );
    all.answer("Second.", two);
    expect((await second.result).details).toMatchObject({
      runs: "claude-haiku-5-5 on Claude Code, high thinking",
      answer: "Second.",
    });
    all.answer("First.", 1 - two);
    expect((await first.result).details).toMatchObject({
      runs: "google/gemini, high thinking",
      answer: "First.",
    });
    expect(all.kills).toEqual([0, 0]);
  });

  it("is recorded and listed as any agent of the session", async () => {
    const { result } = made({
      spawn: (parent, definition, opts) => ({
        ...spawnScripted(parent, definition, opts, { output: "An answer." }),
        kill: () => {},
      }),
    }).call({ title: "A look", prompt: "A task", model: "google/gemini" });
    expect((await result).details?.answer).toBe("An answer.");
    const root = logRoot();
    // Beside Pi's sessions, as every recording of the session is.
    expect(root?.startsWith(fs.realpathSync(repo.root))).toBe(false);
    expect(listRecordings(root as string)).toMatchObject([
      {
        name: "spawned",
        harness: "pi",
        model: "google/gemini",
        status: "completed",
      },
    ]);
  });

  it("bounds a long answer", async () => {
    const all = agents();
    const { result } = made({ spawn: all.spawn }).call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    all.answer("a".repeat(ANSWER_LIMIT * 2));
    const answer = (await result).details?.answer as string;
    expect(answer.length).toBeLessThanOrEqual(ANSWER_LIMIT);
    expect(answer).toMatch(/\n… \[truncated, \d+ KB total\]$/);
  });

  it("says which model failed, and what the harness said, bounded, with a line for the row", async () => {
    const all = agents();
    const { result } = made({ spawn: all.spawn }).call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    all.fail({ errorMessage: "e".repeat(FAILURE_LIMIT * 3) });
    const { text, details } = await failed(result);
    // The model is the one asked for: nothing says that it ran.
    expect(text).toMatch(
      /^The agent failed\. It was asked for on openai\/gpt, high thinking, and its harness said: e+\n… \[truncated, \d+ KB total\]$/,
    );
    expect(text.length).toBeLessThan(FAILURE_LIMIT + 100);
    expect(details).toEqual({
      asked: RUNS,
      failed: `The agent failed: ${"e".repeat(119)}…`,
      more: expect.stringMatching(/^e+\n… \[truncated, \d+ KB total\]$/),
    });
  });

  it("gives no answer of a run that its harness stopped for running another model", async () => {
    const all = agents();
    const { result } = made({ spawn: all.spawn }).call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    all.fail({
      output: "",
      errorMessage:
        "pi ran openai/gpt-mini where openai/gpt was asked for, so its run was stopped and its answer dropped",
    });
    const { text, details } = await failed(result);
    expect(text).toContain("pi ran openai/gpt-mini where openai/gpt was asked");
    expect(details).not.toHaveProperty("answer");
  });

  it.each([
    // No model ran: the harness was never started.
    'the claude harness is unavailable: "claude" is not on PATH',
    // Another one did, and was stopped.
    "openai/gpt-mini answered where openai/gpt was asked for, so the run was stopped and its answer dropped\nstderr: more",
  ])(
    "says of a failed launch the model that was asked for, never that it ran, and the harness's reason in one line: %s",
    async (errorMessage) => {
      const all = agents();
      const { tool, call } = made({ spawn: all.spawn });
      const { result } = call();
      await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
      all.fail({ output: "", errorMessage });
      const output = await result;
      const [part] = output.content;
      expect(part?.type === "text" && part.text).toBe(
        `The agent failed. It was asked for on openai/gpt, high thinking, and its harness said: ${errorMessage}`,
      );
      const rows = (expanded: boolean) => rowsOf(tool, output, expanded);
      const [reason = ""] = errorMessage.split("\n");
      expect(rows(false)).toEqual([` Agent  ✕ A look · ${reason} · gpt`]);
      // Opened: the reason once, then what else the harness said, and no advice to the model.
      const others = errorMessage.split("\n").slice(1);
      expect(rows(true)).toEqual([
        ` Agent  ✕ A look · ${reason} · asked for openai/gpt on Pi, high thinking`,
        "          A task",
        ...(others.length > 0
          ? ["", ...others.map((line) => `          ${line}`)]
          : []),
      ]);
      expect(rows(true).join("\n")).not.toMatch(/ran on|It was asked/);
    },
  );

  it("hides no failure to stop its agent behind a cancellation: the agent may still run", async () => {
    const settled = Promise.withResolvers<SubagentResult>();
    const spawned = vi.fn();
    const controller = new AbortController();
    const { result } = made({
      spawn: () => {
        spawned();
        return {
          id: "a1",
          sessionFile: "/logs/a1.jsonl",
          wait: () => settled.promise,
          // The runner could not end it, and says so.
          kill: () =>
            settled.resolve({
              status: "failed",
              output: "",
              exitCode: null,
              errorMessage: "process group 41 survived SIGKILL",
            }),
        };
      },
    }).call({ title: "A look", prompt: "A task" }, controller.signal);
    await vi.waitFor(() => expect(spawned).toHaveBeenCalled());
    controller.abort();
    expect(await failed(result)).toEqual({
      text: "The agent failed. It was asked for on openai/gpt, high thinking, and its harness said: process group 41 survived SIGKILL",
      details: {
        asked: RUNS,
        failed: "The agent failed: process group 41 survived SIGKILL",
      },
    });
  });

  it("runs on no model that only stands in for the repository's stored one, and draws a refusal on one row whatever name it repeats", async () => {
    const spawn = vi.fn();
    const { tool, call } = made({
      spawn,
      // As `defaultRow` says a stored model that is offered no more.
      base: async () => ({
        harness: "pi",
        model: "openai/gpt",
        thinking: "high",
        ignored: ["model"],
      }),
    });
    expect((await failed(call().result)).details).toEqual({
      failed:
        "No agent was started: the model stored as the repository's default is not offered any more.",
    });
    const output = await call({
      title: "A look",
      prompt: "A task",
      model: "no\n\n\n\nsuch\n\nmodel",
    }).result;
    expect(rowsOf(tool, output)).toEqual([
      ' Agent  ✕ A look · No agent was started: nothing offers a model called "no such model"',
    ]);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("says of a failure nobody foresaw one bounded line in the row, and no more than a bounded text to the model", async () => {
    const stderr = Array.from(
      { length: 400 },
      (_, n) => `fatal: bad config line ${n} in file .git/config`,
    ).join("\n");
    const { tool, call } = made({
      base: async () => {
        throw new Error(`git config failed (exit 128):\n${stderr}`);
      },
    });
    const output = await call().result;
    const { text, details } = await failed(Promise.resolve(output));
    expect(details).toEqual({
      failed: "The call failed: git config failed (exit 128):",
      // The first line is in the row already.
      more: text.split("\n").slice(1).join("\n"),
    });
    expect(text.length).toBeLessThanOrEqual(FAILURE_LIMIT);
    expect(text).toMatch(/^git config failed \(exit 128\):\nfatal: bad config/);
    // As its row draws it, closed.
    expect(rowsOf(tool, output)).toEqual([
      " Agent  ✕ A look · git config failed (exit 128)",
    ]);
    // One endless line is cut between words.
    const long = made({
      base: async () => {
        throw new Error("word ".repeat(1000));
      },
    });
    const line = (await failed(long.call().result)).details?.failed ?? "";
    expect(line.length).toBeLessThan(140);
    expect(line).toMatch(/^The call failed: (word )+word…$/);
  });

  it("says what Claude Code needs after a failure there that is no outage", async () => {
    const all = agents();
    const { call } = made({ spawn: all.spawn });
    const signedOut = call({
      title: "A look",
      prompt: "A task",
      harness: "claude",
    });
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    all.fail({ errorMessage: "Not logged in · Please run /login" });
    expect((await failed(signedOut.result)).text).toBe(
      "The agent failed. It was asked for on claude-opus-5-5 on Claude Code, high thinking, and its harness said: Not logged in · Please run /login\nThis agent runs on Claude Code: `claude` must be installed and signed in. To sign in, run `claude` in a terminal, then ask again: Pi's /login is another login.",
    );
    const overloaded = call({
      title: "A look",
      prompt: "A task",
      harness: "claude",
    });
    await vi.waitFor(() => expect(all.spawned).toHaveLength(2));
    all.fail({ errorMessage: "API Error: 529", outage: "certain" }, 1);
    expect((await failed(overloaded.result)).text).toMatch(
      /its harness said: API Error: 529$/,
    );
  });

  it("says so when the agent ended without an answer", async () => {
    const all = agents();
    const { result } = made({ spawn: all.spawn }).call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    all.answer(" \n");
    expect(await failed(result)).toEqual({
      text: "The agent ended without an answer. It ran on openai/gpt, high thinking.",
      details: { asked: RUNS, failed: "The agent ended without an answer." },
    });
  });

  it("stops its agent when the call is cancelled, and keeps what it ran on for the row", async () => {
    const all = agents();
    const controller = new AbortController();
    const { result } = made({ spawn: all.spawn }).call(
      { title: "A look", prompt: "A task" },
      controller.signal,
    );
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    controller.abort();
    expect(await failed(result)).toEqual({
      text: "The agent was cancelled.",
      details: { asked: RUNS, failed: "The agent was cancelled." },
    });
    expect(all.kills).toEqual([1]);
  });

  it("starts nothing for a call that was cancelled before it began", async () => {
    const all = agents();
    const base = vi.fn(async () => {
      throw new Error("never asked");
    });
    const { result } = made({ spawn: all.spawn, base }).call(
      { title: "A look", prompt: "A task" },
      AbortSignal.abort(),
    );
    expect((await failed(result)).text).toBe("The agent was cancelled.");
    expect(base).not.toHaveBeenCalled();
    expect(all.spawned).toEqual([]);
  });

  it.each(["the call is cancelled", "the session ends"])(
    "starts nothing when %s while it still looks the default row up, and waits for that no longer",
    async (how) => {
      const all = agents();
      const lookup = Promise.withResolvers<RowChoice>();
      const controller = new AbortController();
      const { call, calls } = made({
        spawn: all.spawn,
        base: () => lookup.promise,
      });
      const { result } = call(
        { title: "A look", prompt: "A task" },
        controller.signal,
      );
      if (how === "the call is cancelled") controller.abort();
      else await calls.stop();
      // The lookup has not answered, and the call has.
      expect((await failed(result)).text).toBe("The agent was cancelled.");
      lookup.resolve({ harness: "pi", model: "openai/gpt", thinking: null });
      await Promise.resolve();
      expect(all.spawned).toEqual([]);
    },
  );

  it("starts nothing once the session ended, until one starts again", async () => {
    const all = agents();
    const { call, calls } = made({ spawn: all.spawn });
    await calls.stop();
    expect((await failed(call().result)).text).toBe("The agent was cancelled.");
    expect(all.spawned).toEqual([]);
    calls.open();
    const { result } = call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    all.answer("Done.");
    expect((await result).isError).toBeUndefined();
  });

  it("gives an agent fifteen minutes, its setup included, and stops one that outruns that", async () => {
    expect(TIME_LIMIT_MS).toBe(15 * 60_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const all = agents();
    const { result } = made({
      spawn: all.spawn,
      timeLimitMs: 60_000,
      // No git under a fake clock: the row is given.
      base: async () => ({
        harness: "pi",
        model: "openai/gpt",
        thinking: null,
      }),
    }).call();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(all.spawned).toHaveLength(1);
    expect(all.kills).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(all.kills).toEqual([1]);
    expect((await failed(result)).text).toBe(
      "The agent was stopped after 1m00s without an answer. Give it a narrower task.",
    );
  });

  it("stops a lookup that outruns the time limit too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const all = agents();
    const { result } = made({
      spawn: all.spawn,
      timeLimitMs: 60_000,
      base: () => new Promise<RowChoice>(() => {}),
    }).call();
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await failed(result)).text).toMatch(/^The agent was stopped after/);
    expect(all.spawned).toEqual([]);
  });

  it("stops every agent that still runs as the session ends, and waits until they are gone", async () => {
    const all = agents();
    const { call, calls } = made({ spawn: all.spawn });
    const first = call();
    const second = call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(2));
    await calls.stop();
    expect(all.kills).toEqual([1, 1]);
    expect((await failed(first.result)).text).toBe("The agent was cancelled.");
    expect((await failed(second.result)).text).toBe("The agent was cancelled.");
    // Nothing is left to stop once they settled.
    await calls.stop();
    expect(all.kills).toEqual([1, 1]);
  });

  it("tells the row what the agent does, with what it runs on, until it answered", async () => {
    const all = agents();
    let tell: (activity: string) => void = () => {};
    const unfollow = vi.fn();
    const { result, updates } = made({
      spawn: all.spawn,
      follow: (sessionId, id, listener) => {
        expect([sessionId, id]).toEqual(["pi-1", "a1"]);
        tell = listener;
        return unfollow;
      },
    }).call();
    await vi.waitFor(() => expect(all.spawned).toHaveLength(1));
    tell("read src/a.ts");
    expect(updates).toEqual([
      { runs: RUNS },
      { runs: RUNS, activity: "read src/a.ts" },
    ]);
    expect(unfollow).not.toHaveBeenCalled();
    all.answer("Done.");
    await result;
    expect(unfollow).toHaveBeenCalledTimes(1);
  });

  it("tells the model when to use it, and that the agent sees nothing of the conversation", () => {
    const { tool } = made({});
    expect(tool.name).toBe("spawn_agent");
    expect(tool.description).toContain(
      "when the user asks for an agent or for a particular model",
    );
    expect(tool.description).toContain("an independent read is worth");
    expect(tool.description).toContain(
      "The agent sees nothing of this conversation",
    );
    expect(tool.description).toContain("15m00s at most");
  });
});
