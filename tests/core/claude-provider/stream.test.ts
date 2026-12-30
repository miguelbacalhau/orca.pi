import * as fs from "node:fs";
import * as path from "node:path";
import {
  type AssistantMessage,
  isContextOverflow,
  isRetryableAssistantError,
  type Message,
  type Model,
  normalizeContext,
  type SimpleStreamOptions,
  type Tool,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolAlias } from "../../../src/core/claude-provider/history.ts";
import {
  createClaudeStream,
  resetTime,
} from "../../../src/core/claude-provider/stream.ts";
import type { HostSystem } from "../../../src/core/subagents/api.ts";
import {
  claudeOnPath,
  heldSystem,
  result,
  type Session,
  scriptedSdk,
  toolResult,
  user,
} from "./fixture.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const READ: Tool = {
  name: "read",
  description: "Reads a file",
  parameters: { type: "object", properties: { path: { type: "string" } } },
};
const LONG: Tool = { ...READ, name: `server.${"x".repeat(60)}` };

function setup(
  options: {
    tools?: string[];
    version?: string;
    spawn?: boolean;
    system?: HostSystem;
    interruptMs?: number;
  } = {},
) {
  const { dir, env } = claudeOnPath();
  const { sdk, sessions } = scriptedSdk(options);
  const claude = createClaudeStream(() => ({ id: "main", cwd: dir }), {
    claude: {
      env,
      loadSdk: async () => sdk,
      version: async () => options.version ?? "2.1.355 (Claude Code)",
    },
    system: options.system,
    interruptMs: options.interruptMs,
  });
  cleanups.push(
    () => claude.close(),
    () => fs.rmSync(dir, { recursive: true, force: true }),
  );
  const ask = (
    messages: Message[],
    given: SimpleStreamOptions & {
      system?: string;
      tools?: Tool[];
      model?: string;
    } = {},
  ) => {
    const { system = "Be Pi.", tools = [READ, LONG], model, ...rest } = given;
    return claude.stream(
      {
        id: model ?? "claude-haiku-5-5",
        api: "claude-code",
        provider: "claude-code",
        maxTokens: 32_000,
      } as Model<"claude-code">,
      normalizeContext({ systemPrompt: system, messages, tools }),
      { sessionId: "main", ...rest },
    );
  };
  /** The nth Claude Code started, once it is. */
  const session = (n: number): Promise<Session> =>
    vi.waitFor(() => {
      const found = sessions[n - 1];
      if (!found) throw new Error(`no session ${n}`);
      return found;
    });
  return { claude, ask, session, sessions, dir };
}

const words = (message: AssistantMessage) =>
  message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");

describe("an answer", () => {
  it("streams as Pi's events, from a Claude Code with nothing but Pi's tools", async () => {
    const s = setup();
    const stream = s.ask([user("hi")], { reasoning: "high" });
    const claude = await s.session(1);
    claude.text("hello");
    const events: string[] = [];
    for await (const event of stream) events.push(event.type);
    expect(events).toEqual([
      "start",
      "text_start",
      "text_delta",
      "text_end",
      "done",
    ]);
    const message = await stream.result();
    expect(message).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "hello" }],
      usage: {
        input: 2,
        cacheRead: 30,
        cacheWrite: 4,
        output: 5,
        totalTokens: 41,
      },
    });
    expect(claude.prompts).toEqual([[{ type: "text", text: "hi" }]]);
    expect(claude.options).toMatchObject({
      cwd: s.dir,
      pathToClaudeCodeExecutable: path.join(s.dir, "claude"),
      systemPrompt: "Be Pi.",
      effort: "high",
      thinking: { type: "adaptive", display: "summarized" },
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      settingsDelivery: "initialize",
      verbatimPrompts: true,
    });
    expect(claude.listed.map((tool) => tool.name)).toEqual([
      "read",
      toolAlias(LONG.name),
    ]);
    expect(claude.listed[0]?._meta).toMatchObject({
      "anthropic/alwaysLoad": true,
    });
    // The SDK's session store would copy the user's login to resume.
    expect(claude.options).not.toHaveProperty("sessionStore");
    expect(claude.options).not.toHaveProperty("resume");
  });

  it("starts over when Claude Code sends its request again", async () => {
    const s = setup();
    const stream = s.ask([user("hi")]);
    const claude = await s.session(1);
    claude.event({ type: "message_start", message: {} });
    claude.event({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "lost" },
    });
    claude.text("whole");
    expect(words(await stream.result())).toBe("whole");
  });

  it("names what was wrong with a call's arguments instead of failing", async () => {
    const s = setup();
    const stream = s.ask([user("hi")]);
    const claude = await s.session(1);
    claude.event({ type: "message_start", message: {} });
    claude.event({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "a", name: "mcp__pi__read" },
    });
    claude.event({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"path": ' },
    });
    claude.event({ type: "content_block_stop", index: 0 });
    claude.event({
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: {},
    });
    claude.event({ type: "message_stop" });
    const message = await stream.result();
    expect(message.stopReason).toBe("toolUse");
    expect(message.content[0]).toMatchObject({
      name: "read",
      arguments: {},
      argumentsError: expect.stringContaining('{"path": '),
    });
  });
});

describe("the main conversation", () => {
  it("runs on one Claude Code: calls wait for Pi's results, and steering goes with them", async () => {
    const s = setup();
    const first = s.ask([user("read both")]);
    const claude = await s.session(1);
    const [early, aliased] = claude.tools([
      { id: "a", name: "read", input: { path: "x" } },
      { id: "b", name: toolAlias(LONG.name) },
    ]);
    const called = await first.result();
    expect(called.stopReason).toBe("toolUse");
    // Pi hears its own name for a tool that goes by an alias.
    expect(called.content).toMatchObject([
      { id: "a", name: "read", arguments: { path: "x" } },
      { id: "b", name: LONG.name },
    ]);
    const history = [
      user("read both"),
      called,
      toolResult("a", "A"),
      toolResult("b", "B"),
      user("be brief"),
    ];
    const second = s.ask(history);
    expect(await early).toMatchObject({ content: [{ text: "A" }] });
    expect(await aliased).toMatchObject({ content: [{ text: "B" }] });
    claude.text("both read");
    const done = await second.result();
    expect(words(done)).toBe("both read");
    const third = s.ask([...history, done, user("thanks")]);
    claude.text("welcome");
    expect(words(await third.result())).toBe("welcome");
    expect(claude.prompts).toEqual([
      [{ type: "text", text: "read both" }],
      [{ type: "text", text: "be brief" }],
      [{ type: "text", text: "thanks" }],
    ]);
    expect(s.sessions).toHaveLength(1);
  });

  it("keeps a result for a call Claude Code only makes afterwards", async () => {
    const s = setup();
    const first = s.ask([user("go")]);
    const claude = await s.session(1);
    claude.tools([{ id: "a", name: "read" }], false);
    const called = await first.result();
    const second = s.ask([user("go"), called, toolResult("a", "A")]);
    expect(await claude.call("a", "read")).toMatchObject({
      content: [{ text: "A" }],
    });
    claude.text("read");
    expect(words(await second.result())).toBe("read");
    expect(s.sessions).toHaveLength(1);
  });

  it("is rebuilt from Pi's history when that is another, and leaves nothing on disk", async () => {
    const s = setup();
    const first = s.ask([user("one")]);
    const old = await s.session(1);
    old.text("1");
    const one = await first.result();
    const forked = s.ask([user("other"), one, user("two")]);
    const claude = await s.session(2);
    expect(old.aborted()).toBe(true);
    expect(claude.resumed?.map((entry) => entry.message.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(claude.prompts).toEqual([[{ type: "text", text: "two" }]]);
    claude.text("2");
    await forked.result();
    const file = claude.options.resume as string;
    expect(path.isAbsolute(file)).toBe(true);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it.each([
    ["system prompt", { system: "Be other." }],
    ["tools", { tools: [READ] }],
    ["model", { model: "claude-opus-5-6" }],
    ["thinking level", { reasoning: "low" as const }],
    ["choice of tools", { toolChoice: "none" as const }],
    ["output limit", { maxTokens: 100 }],
  ])("is rebuilt under another %s, mid-turn too", async (_name, changed) => {
    const s = setup();
    const first = s.ask([user("go")]);
    (await s.session(1)).tools([{ id: "a", name: "read" }], false);
    const called = await first.result();
    const second = s.ask(
      [user("go"), called, toolResult("a", "A"), user("and?")],
      changed,
    );
    const claude = await s.session(2);
    // Resumed on its results, with no prompt of the extension's making.
    expect(claude.resumed?.at(-1)?.message.content).toMatchObject([
      { type: "tool_result", tool_use_id: "a" },
      { type: "text", text: "and?" },
    ]);
    expect(claude.options.env).toMatchObject({
      CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
    });
    claude.text("done");
    expect(words(await second.result())).toBe("done");
    expect(claude.prompts).toEqual([]);
  });

  it("is rebuilt when Claude Code went on by itself between two requests", async () => {
    const s = setup();
    const first = s.ask([user("go")]);
    const claude = await s.session(1);
    claude.tools([{ id: "a", name: "nonsense" }], false);
    const called = await first.result();
    claude.text("I answered my own call");
    await vi.waitFor(() => expect(claude.aborted()).toBe(true));
    const second = s.ask([user("go"), called, toolResult("a", "no such tool")]);
    const next = await s.session(2);
    next.text("right");
    expect(words(await second.result())).toBe("right");
  });

  it("is rebuilt when a turn ended in an error between two requests, however slowly the SDK leaves", async () => {
    const s = setup();
    const first = s.ask([user("go")]);
    const claude = await s.session(1);
    claude.tools([{ id: "a", name: "nonsense" }], false);
    const called = await first.result();
    let leave = () => {};
    claude.leaving = new Promise<void>((resolve) => {
      leave = resolve;
    });
    claude.say(result({ is_error: true, result: "API Error: 500" }));
    await vi.waitFor(() => expect(claude.aborted()).toBe(true));
    const second = s.ask([user("go"), called, toolResult("a", "no such tool")]);
    (await s.session(2)).text("right");
    expect(words(await second.result())).toBe("right");
    leave();
  });

  it("caps an answer at what was asked for, and at the model's own limit", async () => {
    const s = setup();
    const cap = async (n: number, maxTokens?: number) => {
      s.ask([user("hi")], { sessionId: `side ${n}`, maxTokens });
      const { env } = (await s.session(n)).options;
      return (env as NodeJS.ProcessEnv).CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    };
    expect(await cap(1)).toBe("32000");
    expect(await cap(2, 4096)).toBe("4096");
    expect(await cap(3, 64_000)).toBe("32000");
  });

  it("offers no tool to a request that wants none", async () => {
    const s = setup();
    s.ask([user("hi")], { toolChoice: "none" });
    const claude = await s.session(1);
    await vi.waitFor(() => expect(claude.connected).toBe(true));
    expect(claude.listed).toEqual([]);
  });

  it("is rebuilt when Claude Code gave up on a call Pi still runs", async () => {
    const s = setup();
    const first = s.ask([user("go")]);
    const claude = await s.session(1);
    claude.tools([{ id: "a", name: "read" }], false);
    const called = await first.result();
    const patience = new AbortController();
    const call = claude.call("a", "read", patience.signal);
    call.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    patience.abort();
    await vi.waitFor(() => expect(claude.aborted()).toBe(true));
    const second = s.ask([user("go"), called, toolResult("a", "A")]);
    (await s.session(2)).text("read");
    expect(words(await second.result())).toBe("read");
  });

  it.each<[string, (session: Session) => void]>([
    ["an answer", (c) => c.text("about my own answer")],
    ["an error", (c) => c.say(result({ is_error: true, result: "500" }))],
  ])(
    "is rebuilt within the request when Claude Code answered a call itself before Pi did, with %s",
    async (_name, go) => {
      const s = setup();
      const first = s.ask([user("go")]);
      const claude = await s.session(1);
      claude.tools([{ id: "a", name: "nonsense" }], false);
      const called = await first.result();
      const second = s.ask([
        user("go"),
        called,
        toolResult("a", "no such tool"),
      ]);
      go(claude);
      const next = await s.session(2);
      expect(next.resumed?.at(-1)?.message.content).toMatchObject([
        { type: "tool_result", content: [{ text: "no such tool" }] },
      ]);
      next.text("right");
      expect(words(await second.result())).toBe("right");
      expect(claude.aborted()).toBe(true);
    },
  );

  it("is told of a failed call's pictures beside its result, which cannot hold them", async () => {
    const s = setup();
    const first = s.ask([user("go")]);
    const claude = await s.session(1);
    const [call] = claude.tools([{ id: "a", name: "read" }]);
    const called = await first.result();
    const second = s.ask([
      user("go"),
      called,
      {
        ...toolResult("a", "broke"),
        content: [
          { type: "text", text: "broke" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
        isError: true,
      },
    ]);
    expect(await call).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "broke" }, { type: "text" }],
    });
    expect(claude.prompts[1]).toMatchObject([
      { type: "image", source: { data: "AAAA" } },
    ]);
    claude.text("seen");
    expect(words(await second.result())).toBe("seen");
  });

  it("outlives a compaction summary and an extension's own request, which end with their answer", async () => {
    const s = setup();
    const first = s.ask([user("one")]);
    const main = await s.session(1);
    main.text("1");
    const one = await first.result();
    let n = 1;
    for (const options of [
      { sessionId: "summary" },
      { cacheRetention: "none" as const },
      { sessionId: undefined },
      { disableContinuation: true },
    ]) {
      const side = s.ask([user("summarize")], { ...options, tools: [] });
      n += 1;
      const claude = await s.session(n);
      claude.text("short");
      expect(words(await side.result())).toBe("short");
      expect(claude.aborted()).toBe(true);
    }
    const second = s.ask([user("one"), one, user("two")]);
    main.text("2");
    expect(words(await second.result())).toBe("2");
    expect(main.aborted()).toBe(false);
  });

  describe("after an abort", () => {
    /** A session whose second answer was cut, and the history Pi then has. */
    async function cut(prepare: (claude: Session) => void, call?: string) {
      const s = setup({ interruptMs: 100 });
      const first = s.ask([user("one")]);
      const claude = await s.session(1);
      claude.text("1");
      const one = await first.result();
      const history: Message[] = [user("one"), one, user("essay")];
      const controller = new AbortController();
      const second = s.ask(history, { signal: controller.signal });
      await vi.waitFor(() => expect(claude.prompts).toHaveLength(2));
      claude.event({ type: "message_start", message: {} });
      claude.event({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      claude.event({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Rivers" },
      });
      for await (const event of second) if (event.type === "text_delta") break;
      prepare(claude);
      if (call) {
        claude.call("early", call).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      controller.abort();
      const stopped = await second.result();
      expect(stopped).toMatchObject({
        stopReason: "aborted",
        errorMessage: "Request was aborted",
        content: [{ type: "text", text: "Rivers" }],
      });
      return { ...s, claude, history: [...history, stopped, user("two")] };
    }

    it("goes on with the same Claude Code once the turn has ended there", async () => {
      let settle = () => {};
      const s = await cut((claude) => {
        claude.onInterrupt = () => {
          // Still under way, and said to nobody.
          claude.event({ type: "content_block_stop", index: 0 });
          settle = () =>
            claude.say(
              result({ is_error: true, terminal_reason: "aborted_streaming" }),
            );
        };
      });
      const next = s.ask(s.history);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(s.claude.prompts).toHaveLength(2);
      settle();
      await vi.waitFor(() => expect(s.claude.prompts).toHaveLength(3));
      expect(s.claude.prompts[2]).toEqual([{ type: "text", text: "two" }]);
      s.claude.text("2");
      expect(words(await next.result())).toBe("2");
      expect(s.claude.interrupts).toBe(1);
      expect(s.sessions).toHaveLength(1);
    });

    it.each<[string, (claude: Session) => void]>([
      ["had answered already", (c) => c.say(result({ result: "all of it" }))],
      [
        "ends the turn another way",
        (c) =>
          c.say(result({ is_error: true, terminal_reason: "aborted_tools" })),
      ],
      [
        "made a call as it was stopped",
        (c) => {
          c.call("late", "read").catch(() => {});
          setTimeout(() => {
            c.say(
              result({ is_error: true, terminal_reason: "aborted_streaming" }),
            );
          }, 10);
        },
      ],
      ["does not react", () => {}],
      ["dies", (c) => c.end(new Error("gone"))],
    ])("is rebuilt when Claude Code %s", async (_name, react) => {
      const s = await cut((claude) => {
        claude.onInterrupt = () => react(claude);
      });
      const next = s.ask(s.history);
      const claude = await s.session(2);
      expect(s.claude.aborted()).toBe(true);
      expect(claude.resumed).toHaveLength(2);
      expect(claude.prompts).toEqual([
        [
          { type: "text", text: "essay\n\n" },
          { type: "text", text: "two" },
        ],
      ]);
      claude.text("2");
      expect(words(await next.result())).toBe("2");
    });

    it("tells Claude Code later what a request aborted while it waited had to say", async () => {
      let settle = () => {};
      const s = await cut((claude) => {
        claude.onInterrupt = () => {
          settle = () =>
            claude.say(
              result({ is_error: true, terminal_reason: "aborted_streaming" }),
            );
        };
      });
      const controller = new AbortController();
      const waiting = s.ask(s.history, { signal: controller.signal });
      controller.abort();
      const unheard = await waiting.result();
      settle();
      const next = s.ask([...s.history, unheard, user("three")]);
      await vi.waitFor(() => expect(s.claude.prompts).toHaveLength(3));
      expect(s.claude.prompts[2]).toEqual([
        { type: "text", text: "two\n\n" },
        { type: "text", text: "three" },
      ]);
      s.claude.text("3");
      expect(words(await next.result())).toBe("3");
      expect(s.claude.interrupts).toBe(1);
      expect(s.sessions).toHaveLength(1);
    });

    it("is rebuilt when Claude Code had made a call before its answer was whole", async () => {
      const s = await cut(() => {}, "read");
      expect(s.claude.interrupts).toBe(0);
      const next = s.ask(s.history);
      (await s.session(2)).text("2");
      expect(words(await next.result())).toBe("2");
    });

    it("is rebuilt when a result had not been taken", async () => {
      const s = setup();
      const first = s.ask([user("go")]);
      const claude = await s.session(1);
      claude.tools([{ id: "a", name: "read" }], false);
      const called = await first.result();
      const controller = new AbortController();
      const history = [user("go"), called, toolResult("a", "A")];
      const second = s.ask(history, { signal: controller.signal });
      controller.abort();
      const stopped = await second.result();
      expect(claude.interrupts).toBe(0);
      const next = s.ask([...history, stopped, user("and?")]);
      const rebuiltOne = await s.session(2);
      expect(rebuiltOne.resumed?.at(-1)?.message.content).toMatchObject([
        { type: "tool_result", tool_use_id: "a" },
        { type: "text", text: "and?" },
      ]);
      rebuiltOne.text("done");
      expect(words(await next.result())).toBe("done");
    });

    it("is rebuilt when the prompt had not gone out yet", async () => {
      const s = setup();
      const first = s.ask([user("one")]);
      const claude = await s.session(1);
      claude.text("1");
      const one = await first.result();
      const controller = new AbortController();
      const history = [user("one"), one, user("two")];
      const second = s.ask(history, { signal: controller.signal });
      controller.abort();
      const stopped = await second.result();
      expect(claude.interrupts).toBe(0);
      const next = s.ask([...history, stopped, user("three")]);
      (await s.session(2)).text("3");
      expect(words(await next.result())).toBe("3");
    });

    it("ends a side request's own Claude Code", async () => {
      const s = setup();
      const controller = new AbortController();
      const side = s.ask([user("sum up")], {
        sessionId: "summary",
        signal: controller.signal,
      });
      const claude = await s.session(1);
      controller.abort();
      expect((await side.result()).stopReason).toBe("aborted");
      expect(claude.aborted()).toBe(true);
    });
  });

  it("answers a request that was aborted before it began", async () => {
    const s = setup();
    const stream = s.ask([user("one")], { signal: AbortSignal.abort() });
    expect((await stream.result()).stopReason).toBe("aborted");
  });
});

describe("a failure", () => {
  it.each<[string, (session: Session) => void, string]>([
    [
      "an error result",
      (c) => c.say(result({ is_error: true, result: "API Error: 500" })),
      "API Error: 500",
    ],
    [
      "errors named apart",
      (c) =>
        c.say(
          result({
            subtype: "error_during_execution",
            is_error: true,
            errors: ["one", "two"],
          }),
        ),
      "one; two",
    ],
    ["a stream that broke", (c) => c.end(new Error("pipe")), "pipe"],
    ["a process that left", (c) => c.end(), "Claude Code ended"],
  ])(
    "of %s is the answer's error, and the next request starts anew",
    async (_name, fail, said) => {
      const s = setup();
      const stream = s.ask([user("one")]);
      fail(await s.session(1));
      const failed = await stream.result();
      expect(failed.stopReason).toBe("error");
      expect(failed.errorMessage).toContain(said);
      const again = s.ask([user("one"), failed, user("two")]);
      (await s.session(2)).text("2");
      expect(words(await again.result())).toBe("2");
    },
  );

  it("of an answer cut by the context window is one Pi compacts on", async () => {
    const s = setup();
    const stream = s.ask([user("one")]);
    const claude = await s.session(1);
    claude.event({ type: "message_start", message: {} });
    claude.event({
      type: "message_delta",
      delta: { stop_reason: "model_context_window_exceeded" },
      // The final counts replace the first ones.
      usage: { input_tokens: 7, output_tokens: 9, cache_read_input_tokens: 8 },
    });
    claude.event({ type: "message_stop" });
    claude.say(result());
    const message = await stream.result();
    expect(message.usage).toMatchObject({ input: 7, output: 9, cacheRead: 8 });
    expect(isContextOverflow(message)).toBe(true);
  });

  const spent = (resetsAt?: number) => ({
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", resetsAt },
  });
  const refused = { type: "assistant", error: "rate_limit" };
  it.each<[string, unknown[], string, string, boolean]>([
    [
      "a failed sign-in, by whose login it is",
      [{ type: "assistant", error: "authentication_failed" }],
      "Not logged in · Please run /login",
      "Claude Code could not sign in: Not logged in · Please run /login. Its login is in `claude` itself, run in a terminal, not in Pi's /login",
      false,
    ],
    [
      "a used-up allowance, by when it resets",
      [spent(1_790_000_000), refused],
      "Ask your admin for credits",
      `Claude usage quota exceeded; it resets ${resetTime(1_790_000_000)}. Claude Code said: Ask your admin for credits`,
      false,
    ],
    [
      "one in words Pi would otherwise try again on",
      [spent(), refused],
      "API Error: 429 rate limit",
      "Claude usage quota exceeded. Claude Code said: API Error: 429 rate limit",
      false,
    ],
    [
      "a passing refusal in its own words, which Pi tries again",
      [
        {
          type: "rate_limit_event",
          rate_limit_info: { status: "allowed_warning", resetsAt: 1 },
        },
        refused,
      ],
      "API Error: 429 rate limit",
      "API Error: 429 rate limit",
      true,
    ],
  ])("names %s", async (_name, said, own, expected, retried) => {
    const s = setup();
    const stream = s.ask([user("one")]);
    const claude = await s.session(1);
    for (const message of said) claude.say(message);
    claude.say(result({ is_error: true, result: own }));
    const message = await stream.result();
    expect(message.errorMessage).toBe(expected);
    expect(isRetryableAssistantError(message)).toBe(retried);
  });

  it("reads a reset time as seconds", () => {
    expect(resetTime(1_790_000_000)).toMatch(/Sep/);
  });

  it("does not blame a rebuilt Claude Code for what the one before it said", async () => {
    const s = setup();
    const first = s.ask([user("go")]);
    const claude = await s.session(1);
    claude.tools([{ id: "a", name: "nonsense" }], false);
    const called = await first.result();
    const second = s.ask([user("go"), called, toolResult("a", "none")]);
    claude.say(spent());
    claude.say(result({ is_error: true, result: "limit" }));
    (await s.session(2)).say(result({ is_error: true, result: "other" }));
    expect((await second.result()).errorMessage).toBe("other");
  });

  it("refuses a Claude Code with any tool but Pi's", async () => {
    const s = setup({ tools: ["mcp__pi__read", "Bash"] });
    const message = await s.ask([user("one")], { tools: [READ] }).result();
    expect(message.errorMessage).toContain("not Pi's Bash");
  });

  it("refuses two tools it could not tell apart", async () => {
    const s = setup();
    const twin = { ...READ, name: toolAlias(LONG.name) };
    const message = await s
      .ask([user("one")], { tools: [LONG, twin] })
      .result();
    expect(message.errorMessage).toContain("share the name");
    expect(s.sessions).toHaveLength(0);
  });

  it("says why Claude Code cannot be used", async () => {
    const s = setup({ version: "1.0.0" });
    const message = await s.ask([user("one")]).result();
    expect(message).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("Claude Code 1.0.0 is older than"),
    });
  });
});

describe("the end of the session", () => {
  it("waits until every Claude Code is gone, and starts no other", async () => {
    const held = heldSystem();
    const s = setup({ spawn: true, system: held.system });
    const main = s.ask([user("one")]);
    await s.session(1);
    const side = s.ask([user("sum up")], { sessionId: "summary" });
    await s.session(2);
    let closed = false;
    const closing = s.claude.close().then(() => {
      closed = true;
    });
    expect((await main.result()).stopReason).toBe("error");
    expect((await side.result()).stopReason).toBe("error");
    expect(held.children.map((child) => child.signals)).toEqual([
      ["SIGTERM"],
      ["SIGTERM"],
    ]);
    held.children[0]?.exit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    held.children[1]?.exit();
    await closing;
    const late = await s.ask([user("two")]).result();
    expect(late.errorMessage).toBe("The Pi session has ended");
    expect(s.sessions).toHaveLength(2);
  });

  it("starts none for a call Claude Code answered itself as the session ended", async () => {
    const s = setup();
    const first = s.ask([user("go")]);
    const claude = await s.session(1);
    claude.tools([{ id: "a", name: "nonsense" }], false);
    const called = await first.result();
    const second = s.ask([user("go"), called, toolResult("a", "none")]);
    claude.text("about my own answer");
    await s.claude.close();
    expect((await second.result()).stopReason).toBe("error");
    expect(s.sessions).toHaveLength(1);
  });

  it("says so when a process group cannot be shown to be gone", async () => {
    const held = heldSystem();
    held.stopped.answer = async () => {
      throw new Error("group 1 is still running");
    };
    const s = setup({ spawn: true, system: held.system });
    const stream = s.ask([user("one")]);
    await s.session(1);
    const closing = s.claude.close();
    held.children[0]?.exit();
    await expect(closing).rejects.toThrow("group 1 is still running");
    await stream.result();
    // Closing again would say it again.
    cleanups.shift();
  });
});
