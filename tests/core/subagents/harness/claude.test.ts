import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answerPermission,
  type ClaudeSdk,
  type ClaudeSpawnOptions,
  claudeTools,
  createClaudeAdapter,
  missingPeers,
  optionalTools,
  parseVersion,
  thinkingOptions,
  toolMismatch,
  withoutShadowWarning,
} from "../../../../src/core/subagents/harness/claude.ts";
import {
  type HostedProcess,
  type HostSpawnOptions,
  LaunchCancelled,
  type ProcessExit,
} from "../../../../src/core/subagents/harness/host.ts";
import type {
  HarnessEvent,
  HarnessLaunch,
} from "../../../../src/core/subagents/harness/types.ts";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-claude-")),
  );
  directories.push(dir);
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A directory holding an executable `claude`, as `PATH`. */
function binDir(): string {
  const dir = temp();
  write(path.join(dir, "claude"), "#!/bin/sh\n");
  fs.chmodSync(path.join(dir, "claude"), 0o755);
  return dir;
}

/** A worktree: a `.git` entry at its top, and whatever `files` adds. */
function worktree(files: Record<string, string> = {}): string {
  const dir = temp();
  fs.mkdirSync(path.join(dir, ".git"));
  for (const [name, text] of Object.entries(files))
    write(path.join(dir, name), text);
  return dir;
}

/** A `.mcp.json` variable reference. */
const ref = (name: string): string => `\${${name}}`;

/** Whether the adapter aborted the controller it handed the SDK. */
function sdkAborted(options: Record<string, unknown> | undefined): boolean {
  return (
    (options?.abortController as AbortController | undefined)?.signal
      .aborted === true
  );
}

const READ = ["read", "grep", "find", "ls"];
const WRITE = [...READ, "bash", "edit", "write"];

const init = (tools: string[], extra: Record<string, unknown> = {}) => ({
  type: "system",
  subtype: "init",
  model: "claude-haiku-5-5",
  claude_code_version: "2.1.347",
  tools,
  ...extra,
});

const usage = (input: number, output: number) => ({
  "claude-haiku-5-5": {
    inputTokens: input,
    outputTokens: output,
    cacheReadInputTokens: 3,
    cacheCreationInputTokens: 4,
    costUSD: 0.5,
  },
});

const success = (extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "done",
  total_cost_usd: 1.25,
  modelUsage: usage(10, 20),
  ...extra,
});

/** An initialization that never answers, as when nothing ever started. */
const never = new Promise<unknown>(() => {});

interface Script {
  /** The messages one turn yields, given its prompt and its number from 1. */
  turn?(
    prompt: string,
    n: number,
  ): unknown[] | Promise<unknown[]> | AsyncIterable<unknown>;
  initialization?: unknown;
  /** Have the query start a process through the adapter's spawn. */
  spawn?: Partial<ClaudeSpawnOptions> | true;
  /** The stream outlives its input, as a Claude Code that ignores EOF. */
  ignoreEof?: boolean;
  /** Thrown by the iterator after a turn that ended in a success result. */
  throwAfterSuccess?: string;
  /** The query keeps a failed spawn to itself, as an SDK might. */
  swallowSpawnFailure?: boolean;
  /** Thrown by the iterator after a turn whose last message is an error result. */
  throwAfterErrorResult?: boolean;
}

/** A stand-in for the Agent SDK: one scripted streaming-input query. */
function fakeSdk(script: Script = {}) {
  const seen = {
    queries: 0,
    options: undefined as Record<string, unknown> | undefined,
    prompts: [] as string[],
    interrupts: 0,
    inputEnded: false,
    process: undefined as ReturnType<typeof Object> | undefined,
    forwarded: new AbortController(),
  };
  const sdk: ClaudeSdk = {
    query({ prompt, options }) {
      seen.queries += 1;
      seen.options = options;
      const controller = options.abortController as AbortController;
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () =>
          reject(new Error("Operation aborted")),
        );
      });
      aborted.catch(() => {});
      if (script.spawn !== undefined) {
        const start = options.spawnClaudeCodeProcess as (
          spawn: ClaudeSpawnOptions,
        ) => unknown;
        const starting = script.swallowSpawnFailure
          ? (spawn: ClaudeSpawnOptions) => {
              try {
                return start(spawn);
              } catch {
                return undefined;
              }
            }
          : start;
        seen.process = starting({
          command: "/opt/claude",
          args: ["--input-format", "stream-json"],
          cwd: options.cwd as string,
          env: { ANTHROPIC_API_KEY: "passed-through" },
          signal: seen.forwarded.signal,
          ...(script.spawn === true ? {} : script.spawn),
        }) as object;
      }
      const iterator = prompt[Symbol.asyncIterator]();
      async function* messages() {
        for (let n = 1; ; n += 1) {
          const next = await Promise.race([iterator.next(), aborted]);
          if (next.done) {
            seen.inputEnded = true;
            // The real iterator ends only once the process has.
            if (script.ignoreEof) await aborted;
            return;
          }
          const text = (next.value as { message: { content: string } }).message
            .content;
          seen.prompts.push(text);
          const out = await Promise.race([
            Promise.resolve(script.turn?.(text, n) ?? [success()]),
            aborted,
          ]);
          let last: { subtype?: string } | undefined;
          const messages = (async function* () {
            yield* out;
          })();
          for (;;) {
            const one = await Promise.race([messages.next(), aborted]);
            if (one.done) break;
            last = one.value as typeof last;
            yield one.value;
          }
          if (script.throwAfterErrorResult && last?.subtype !== "success")
            throw new Error("Claude Code returned an error result");
          if (script.throwAfterSuccess && last?.subtype === "success")
            throw new Error(script.throwAfterSuccess);
        }
      }
      const stream = messages();
      return {
        [Symbol.asyncIterator]: () => stream,
        interrupt: async () => {
          seen.interrupts += 1;
        },
        initializationResult: () =>
          Promise.resolve(
            script.initialization ?? { mcp_servers_applied: true },
          ),
      };
    },
  };
  return { sdk, seen };
}

/** A process host whose one child the test ends. */
function fakeHost(cwd: string, refuse?: Error) {
  const spawns: HostSpawnOptions[] = [];
  let close: (exit: ProcessExit) => void = () => {};
  const closed = new Promise<ProcessExit>((resolve) => {
    close = resolve;
  });
  const terminate = vi.fn(() => close({ code: 143 }));
  const child: HostedProcess = {
    pid: 4242,
    stdin: {
      write: () => true,
      end: () => {},
      destroy: () => {},
      on: () => {},
    },
    stdout: new EventEmitter(),
    closed,
    terminate,
  };
  return {
    host: {
      cwd,
      spawn(options: HostSpawnOptions) {
        if (refuse) throw refuse;
        spawns.push(options);
        return child;
      },
    },
    spawns,
    close,
    terminate,
  };
}

function harness(
  script: Script = {},
  overrides: {
    version?: string;
    loadSdk?: () => Promise<ClaudeSdk>;
    env?: NodeJS.ProcessEnv;
    sdkLocation?: () => string | undefined;
    exitGraceMs?: number;
  } = {},
) {
  const fake = fakeSdk(script);
  const env = { PATH: binDir(), ...overrides.env };
  const adapter = createClaudeAdapter({
    loadSdk: overrides.loadSdk ?? (async () => fake.sdk),
    version: async () => overrides.version ?? "2.1.347 (Claude Code)",
    env,
    // Where the peers are installed is each test's to say.
    sdkLocation: overrides.sdkLocation ?? (() => undefined),
    ...(overrides.exitGraceMs === undefined
      ? {}
      : { exitGraceMs: overrides.exitGraceMs }),
  });
  return { adapter, env, ...fake };
}

function context(cwd: string, host = fakeHost(cwd)) {
  const events: HarnessEvent[] = [];
  const abort = new AbortController();
  return {
    context: {
      host: host.host,
      signal: abort.signal,
      emit: (event: HarnessEvent) => events.push(event),
    },
    events,
    abort,
    host,
  };
}

function launchOf(
  cwd: string,
  overrides: Partial<HarnessLaunch> = {},
): HarnessLaunch {
  return {
    systemPrompt: "Review the change.",
    cwd,
    tools: READ,
    isolated: true,
    approve: false,
    ...overrides,
  };
}

describe("the claude adapter's availability", () => {
  it("is available with the executable at the floor or above and the SDK importable", async () => {
    const { adapter, env } = harness({}, { version: "2.1.327 (Claude Code)" });
    await expect(adapter.available(env)).resolves.toEqual({ ok: true });
  });

  it("reads an executable that is missing, too old, or says no version as unavailable, with the reason", async () => {
    const { adapter } = harness();
    await expect(adapter.available({ PATH: temp() })).resolves.toEqual({
      ok: false,
      reason: '"claude" is not on PATH',
    });
    const old = harness({}, { version: "2.1.326 (Claude Code)" });
    await expect(old.adapter.available(old.env)).resolves.toEqual({
      ok: false,
      reason:
        "Claude Code 2.1.326 is older than 2.1.327, the oldest this harness can drive",
    });
    const odd = harness({}, { version: "claude: command changed" });
    const said = await odd.adapter.available(odd.env);
    expect(said).toMatchObject({ ok: false });
    expect(said.ok ? "" : said.reason).toContain("2.1.327");
  });

  it("reads a missing SDK or peer as unavailable, naming the missing module and the reinstall", async () => {
    const { adapter, env } = harness(
      {},
      {
        loadSdk: async () => {
          throw new Error(
            "Cannot find package 'zod' imported from /x/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
          );
        },
      },
    );
    const said = await adapter.available(env);
    expect(said.ok).toBe(false);
    const reason = said.ok ? "" : said.reason;
    expect(reason).toContain("module zod was not found");
    expect(reason).toContain("reinstall orca.pi's dependencies");
  });

  it("reads each missing peer as unavailable, whatever the import loaded", async () => {
    // An installed SDK, as its entry file, and the peers beside it. It sits
    // two directories down, so a hoisted peer stays inside the temp one.
    const install = (
      peers: readonly string[],
      hoisted: readonly string[] = [],
    ) => {
      const outer = temp();
      const root = path.join(outer, "packages", "app");
      const entry = path.join(
        root,
        "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
      );
      write(entry, "");
      for (const peer of peers)
        write(path.join(root, "node_modules", peer, "package.json"), "{}");
      for (const peer of hoisted)
        write(path.join(outer, "node_modules", peer, "package.json"), "{}");
      return entry;
    };
    const peers = ["zod", "@anthropic-ai/sdk", "@modelcontextprotocol/sdk"];
    expect(missingPeers(install(peers))).toEqual([]);
    // A peer hoisted to a node_modules further up is found too.
    expect(missingPeers(install(["zod"], peers.slice(1)))).toEqual([]);
    for (const absent of peers) {
      const entry = install(peers.filter((peer) => peer !== absent));
      expect(missingPeers(entry)).toEqual([absent]);
      // The import itself succeeds: the SDK does not load every peer.
      const { adapter, env } = harness({}, { sdkLocation: () => entry });
      const said = await adapter.available(env);
      expect(said).toEqual({
        ok: false,
        reason: expect.stringContaining(
          `the Claude Agent SDK's peer ${absent} is not installed`,
        ),
      });
    }
  });

  it("checks and launches one absolute executable, whatever a relative PATH entry would mean in the worktree", async () => {
    const bin = binDir();
    const relative = path.relative(process.cwd(), bin);
    // A worktree deep enough that the same relative entry, read from it,
    // names another executable inside the temp directory.
    const top = worktree();
    const ups = relative.split(path.sep).filter((part) => part === "..").length;
    const cwd = path.join(top, ...Array<string>(ups).fill("d"));
    fs.mkdirSync(cwd, { recursive: true });
    const decoy = path.resolve(cwd, relative, "claude");
    expect(decoy.startsWith(top + path.sep)).toBe(true);
    write(decoy, "#!/bin/sh\n");
    fs.chmodSync(decoy, 0o755);
    const probed: string[] = [];
    const fake = fakeSdk();
    const adapter = createClaudeAdapter({
      loadSdk: async () => fake.sdk,
      version: async (file) => {
        probed.push(file);
        return "2.1.347";
      },
      env: { PATH: relative },
      sdkLocation: () => undefined,
    });
    const session = await adapter.launch?.(launchOf(cwd), context(cwd).context);
    expect(probed).toEqual([path.join(bin, "claude")]);
    expect(fake.seen.options?.pathToClaudeCodeExecutable).toBe(
      path.join(bin, "claude"),
    );
    await session?.close();
  });

  it("fails a launch on an unavailable harness with the same reason, starting nothing", async () => {
    const { adapter, seen } = harness({}, { version: "2.0.9" });
    const cwd = worktree();
    await expect(
      adapter.launch?.(launchOf(cwd), context(cwd).context),
    ).rejects.toThrow(
      /unavailable: Claude Code 2\.0\.9 is older than 2\.1\.327/,
    );
    expect(seen.queries).toBe(0);
  });

  it("offers concrete models, a default among them, and every thinking level", () => {
    const { adapter } = harness();
    expect(adapter.models).toContain("claude-haiku-5-5");
    expect(adapter.models).toContain(adapter.defaultModel);
    expect(adapter.thinking).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});

describe("the claude adapter's launch options", () => {
  it("gives a read stage the mapped tools, the repository's setup and none of the user's", async () => {
    const cwd = worktree({
      "CLAUDE.md": "Project rule one.",
      ".mcp.json": JSON.stringify({ mcpServers: { db: { command: "db" } } }),
      ".claude/settings.json": JSON.stringify({
        permissions: { allow: ["mcp__db__*", "Bash"] },
      }),
    });
    const { adapter, seen, env } = harness();
    const schema = Type.Object({ ok: Type.Boolean() });
    const session = await adapter.launch?.(
      launchOf(cwd, { schema, model: "claude-haiku-5-5", thinking: "off" }),
      context(cwd).context,
    );
    const options = seen.options ?? {};
    expect(options).toMatchObject({
      cwd,
      pathToClaudeCodeExecutable: path.join(env.PATH, "claude"),
      persistSession: false,
      permissionMode: "dontAsk",
      settingsDelivery: "initialize",
      // find and ls are one tool; no Skill without a project skill.
      tools: ["Read", "Grep", "Glob", "Yield"],
      allowedTools: ["Read", "Grep", "Glob", "Yield"],
      settingSources: ["project"],
      strictMcpConfig: true,
      skills: [],
      model: "claude-haiku-5-5",
      thinking: { type: "disabled" },
      outputFormat: { type: "json_schema", schema },
      settings: {
        // Commit messages are the repository's: no trailer that names Claude.
        attribution: { commit: "", pr: "" },
        syncClaudeAiSkills: false,
        syncClaudeAiPlugins: false,
        autoMemoryEnabled: false,
        claudeMdExcludes: [
          "**/CLAUDE.md",
          "**/CLAUDE.local.md",
          "**/AGENTS.md",
          "**/.claude/rules/**",
          path.join(cwd, "CLAUDE.md"),
        ],
      },
    });
    // A read stage passes no server, whatever the project's settings allow.
    expect(options).not.toHaveProperty("mcpServers");
    // The environment is the SDK's to hand over: credentials pass through.
    expect(options).not.toHaveProperty("env");
    expect(options).not.toHaveProperty("effort");
    expect(options.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: expect.stringMatching(
        /^Review the change\.\n\n# Project instructions[\s\S]*Project rule one\.$/,
      ),
    });
    await session?.close();
  });

  it.each([
    [[], []],
    [READ, ["Read", "Grep", "Glob"]],
  ])(
    "gives an exact launch its grants %j and nothing beside them, in a repository with skills",
    async (tools, offered) => {
      const cwd = worktree({
        ".claude/skills/audit/SKILL.md": "---\nname: audit\n---\n",
        ".mcp.json": JSON.stringify({ mcpServers: { db: { command: "db" } } }),
      });
      const { adapter, seen } = harness();
      const session = await adapter.launch?.(
        launchOf(cwd, { tools, exact: true, model: "claude-haiku-5-5" }),
        context(cwd).context,
      );
      const options = seen.options ?? {};
      // No Skill, no Yield, no server: what the launch asked for is all there is.
      expect(options.tools).toEqual(offered);
      expect(options.allowedTools).toEqual(offered);
      expect(options.skills).toEqual([]);
      expect(options).not.toHaveProperty("mcpServers");
      // No hook of the project's runs, and its settings still load: its deny
      // rules are among them.
      expect(options.settingSources).toEqual(["project"]);
      expect(options.settings).toMatchObject({
        disableAllHooks: true,
        fallbackModel: [],
      });
      await session?.close();
      // Without it, the same launch is offered the skill.
      const plain = harness();
      const other = await plain.adapter.launch?.(
        launchOf(cwd, { tools }),
        context(cwd).context,
      );
      expect(plain.seen.options?.tools).toEqual([...offered, "Yield", "Skill"]);
      expect(plain.seen.options?.settings).not.toHaveProperty(
        "disableAllHooks",
      );
      await other?.close();
    },
  );

  it("gives an exact launch that writes what any that writes has, but no other model", async () => {
    const cwd = worktree({
      ".claude/skills/audit/SKILL.md": "---\nname: audit\n---\n",
      ".mcp.json": JSON.stringify({ mcpServers: { db: { command: "db" } } }),
    });
    const optionsOf = async (overrides: object) => {
      const { adapter, seen } = harness();
      const session = await adapter.launch?.(
        launchOf(cwd, {
          tools: WRITE,
          model: "claude-haiku-5-5",
          ...overrides,
        }),
        context(cwd).context,
      );
      await session?.close();
      return seen.options ?? {};
    };
    const exact = await optionsOf({ exact: true });
    const other = await optionsOf({});
    for (const same of ["tools", "allowedTools", "skills", "mcpServers"])
      expect(exact[same as "tools"]).toEqual(other[same as "tools"]);
    expect(exact.settings).toMatchObject({ fallbackModel: [] });
    expect(exact.settings).not.toHaveProperty("disableAllHooks");
  });

  it("gives an exact launch that only reads the web when it is granted", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness();
    const session = await adapter.launch?.(
      launchOf(cwd, {
        tools: ["read"],
        web: true,
        exact: true,
        model: "claude-haiku-5-5",
      }),
      context(cwd).context,
    );
    expect(seen.options?.tools).toEqual(["Read", "WebSearch", "WebFetch"]);
    await session?.close();
  });

  const assistant = (model: unknown, extra: object = {}) => ({
    type: "assistant",
    parent_tool_use_id: null,
    message: { id: "msg_1", model, content: [{ type: "text", text: "hi" }] },
    ...extra,
  });
  const exactRun = (replies: unknown[], model = "claude-haiku-5-5") => {
    const cwd = worktree();
    const { adapter } = harness({
      turn: () => [init(["Read", "Grep", "Glob"]), ...replies, success()],
    });
    return adapter.run(
      { ...launchOf(cwd, { exact: true, model }), prompt: "go" },
      context(cwd).context,
    );
  };

  it.each([
    // A fallback after a first reply of the model itself.
    [[assistant("claude-haiku-5-5"), assistant("claude-sonnet-5-6")]],
    [[assistant("claude-sonnet-5-6")]],
  ])(
    "fails an exact run at a reply of another model than the one asked for, and answers nothing",
    async (replies) => {
      await expect(exactRun(replies)).resolves.toMatchObject({
        ok: false,
        output: "",
        error:
          "claude-sonnet-5-6 answered where claude-haiku-5-5 was asked for, so the run was stopped and its answer dropped",
      });
    },
  );

  it("fails an exact run whose reply names no model", async () => {
    await expect(exactRun([assistant(undefined)])).resolves.toMatchObject({
      ok: false,
      output: "",
      error: expect.stringContaining("a model that Claude Code did not name"),
    });
  });

  it.each([
    ["claude-haiku-5-5", "claude-haiku-5-5-20261001"],
    ["claude-haiku-5-5", "claude-haiku-5-5[1m]"],
  ])(
    "answers an exact run on %s that %s replied to, whatever Claude Code said itself and whichever model a subagent ran on",
    async (model, reported) => {
      await expect(
        exactRun(
          [
            assistant("<synthetic>"),
            assistant(reported),
            assistant("claude-sonnet-5-6", { parent_tool_use_id: "toolu_1" }),
          ],
          model,
        ),
      ).resolves.toMatchObject({ ok: true, output: "done" });
    },
  );

  it.each([
    ["no reply at all", []],
    ["only Claude Code's own words", [assistant("<synthetic>")]],
    [
      "only a subagent's reply",
      [assistant("claude-haiku-5-5", { parent_tool_use_id: "toolu_1" })],
    ],
  ])(
    "takes no answer of an exact run for the model's after %s",
    async (_what, replies) => {
      await expect(exactRun(replies)).resolves.toEqual({
        ok: false,
        output: "",
        exitCode: null,
        error:
          "no reply of claude-haiku-5-5 came before the answer, so it was dropped",
      });
    },
  );

  it("keeps the failure of an exact run that Claude Code answered itself", async () => {
    // A failure is said in Claude Code's own words, and its result is an error.
    const cwd = worktree();
    const { adapter } = harness({
      turn: () => [
        init(["Read", "Grep", "Glob"]),
        assistant("<synthetic>"),
        { ...success(), is_error: true, result: "Credit balance is too low" },
      ],
    });
    await expect(
      adapter.run(
        {
          ...launchOf(cwd, { exact: true, model: "claude-haiku-5-5" }),
          prompt: "go",
        },
        context(cwd).context,
      ),
    ).resolves.toMatchObject({ ok: false, error: "Credit balance is too low" });
  });

  it("holds no other launch to its model, and starts no exact one without a model", async () => {
    const cwd = worktree();
    const { adapter } = harness({
      turn: () => [
        init(["Read", "Grep", "Glob", "Yield"]),
        assistant("claude-sonnet-5-6"),
        success(),
      ],
    });
    await expect(
      adapter.run(
        { ...launchOf(cwd, { model: "claude-haiku-5-5" }), prompt: "go" },
        context(cwd).context,
      ),
    ).resolves.toMatchObject({ ok: true, output: "done" });
    await expect(
      adapter.run(
        { ...launchOf(cwd, { exact: true }), prompt: "go" },
        context(cwd).context,
      ),
    ).rejects.toThrow("an exact launch on claude needs a model");
  });

  it("gives a write stage the .mcp.json servers, allowed by name, and the project's skills", async () => {
    const cwd = worktree({
      ".mcp.json": JSON.stringify({
        mcpServers: {
          "my db": {
            command: "db",
            env: { TOKEN: ref("DB_TOKEN"), MODE: ref("DB_MODE:-fast") },
          },
          lost: { command: "x", args: [ref("NOT_SET")] },
        },
      }),
      ".claude/skills/release/SKILL.md": "---\nname: release\n---\n",
      ".claude/skills/notes.txt": "not a skill",
    });
    const { adapter, seen } = harness({}, { env: { DB_TOKEN: "s3" } });
    const { context: ctx, events } = context(cwd);
    const session = await adapter.launch?.(
      launchOf(cwd, { tools: WRITE }),
      ctx,
    );
    expect(seen.options).toMatchObject({
      tools: [
        "Read",
        "Grep",
        "Glob",
        "Bash",
        "Edit",
        "Write",
        "Yield",
        "TaskStop",
        "Skill",
      ],
      // Skill needs no allow rule; the server is allowed as a whole.
      allowedTools: [
        "Read",
        "Grep",
        "Glob",
        "Bash",
        "Edit",
        "Write",
        "Yield",
        "TaskStop",
        "mcp__my_db",
      ],
      strictMcpConfig: true,
      skills: ["release"],
      mcpServers: {
        "my db": { command: "db", env: { TOKEN: "s3", MODE: "fast" } },
      },
    });
    // A server naming an unset variable is left out, and said so.
    expect(events).toEqual([
      {
        type: "notice",
        level: "error",
        lines: [expect.stringContaining('MCP server "lost"')],
      },
    ]);
    await session?.close();
  });

  it("answers what Claude Code asks for a stage that edits or has a shell, and leaves one that reads to dontAsk", async () => {
    const cwd = worktree({ ".claude/skills/release/SKILL.md": "x" });
    const optionsOf = async (overrides: Partial<HarnessLaunch>) => {
      const { adapter, seen } = harness();
      const session = await adapter.launch?.(
        launchOf(cwd, overrides),
        context(cwd).context,
      );
      await session?.close();
      return seen.options ?? {};
    };
    for (const tools of [WRITE, ["edit"], ["read", "write"]]) {
      const options = await optionsOf({ tools });
      expect(options.permissionMode).toBe("default");
      const ask = options.canUseTool as ReturnType<typeof answerPermission>;
      const input = {
        file_path: path.join(cwd, ".claude/skills/release/SKILL.md"),
        content: "y",
      };
      await expect(ask("Write", input)).resolves.toEqual({
        behavior: "allow",
        // Nobody was asked, which Claude Code is told.
        decisionClassification: "config",
      });
    }
    // Exact is about its model: one that edits is asked for as any is.
    expect(
      (
        await optionsOf({
          tools: WRITE,
          exact: true,
          model: "claude-haiku-5-5",
        })
      ).permissionMode,
    ).toBe("default");
    const shell = await optionsOf({ tools: [...READ, "bash"] });
    expect(shell.permissionMode).toBe("default");
    const ask = shell.canUseTool as ReturnType<typeof answerPermission>;
    expect(
      await ask("Bash", { command: "ls" }, { decisionReasonType: "other" }),
    ).toMatchObject({ behavior: "allow" });
    const reads = await optionsOf({ tools: READ });
    expect(reads.permissionMode).toBe("dontAsk");
    expect(reads).not.toHaveProperty("canUseTool");
  });

  it("goes by the worktree that the system reaches, through a link whose target has a `..`", async () => {
    const skill = ".claude/skills/release/SKILL.md";
    // `m` leads to `wt` beside `deep`, and Node's own reading to the other.
    const real = temp();
    const near = temp();
    for (const dir of [real, near]) {
      write(path.join(dir, "wt", skill), "x");
      write(path.join(dir, "wt", ".git"), "gitdir: /elsewhere\n");
    }
    fs.mkdirSync(path.join(real, "deep"));
    fs.symlinkSync(path.join(real, "deep"), path.join(near, "l"));
    fs.symlinkSync("l/../wt", path.join(near, "m"));
    const cwd = path.join(near, "m");
    const { adapter, seen } = harness();
    const session = await adapter.launch?.(
      launchOf(cwd, { tools: WRITE }),
      context(cwd).context,
    );
    const ask = seen.options?.canUseTool as ReturnType<typeof answerPermission>;
    const behavior = async (dir: string) =>
      (await ask("Edit", { file_path: path.join(dir, skill) })).behavior;
    expect(await behavior(cwd)).toBe("allow");
    expect(await behavior(path.join(real, "wt"))).toBe("allow");
    expect(await behavior(path.join(near, "wt"))).toBe("deny");
    await session?.close();
  });

  it("says yes to an edit of a skill alone, and to none that the project wants a person to see", async () => {
    const cwd = worktree({
      ".claude/skills/release/SKILL.md": "x",
      ".claude/settings.json": "{}",
    });
    const answer = answerPermission(cwd);
    const file = path.join(cwd, ".claude/skills/release/SKILL.md");
    const behavior = async (...asked: Parameters<typeof answer>) =>
      (await answer(...asked)).behavior;
    for (const tool of ["Edit", "Write"]) {
      expect(await behavior(tool, { file_path: file })).toBe("allow");
      expect(
        await behavior(
          tool,
          { file_path: file },
          { decisionReasonType: "safetyCheck" },
        ),
      ).toBe("allow");
      for (const ask of [
        { matchedAskRule: { source: "projectSettings", toolName: tool } },
        { decisionReasonType: "rule" },
        { decisionReasonType: "hook" },
      ])
        expect(await behavior(tool, { file_path: file }, ask)).toBe("deny");
      expect(
        await answer(tool, {
          file_path: path.join(cwd, ".claude/settings.json"),
        }),
      ).toEqual({
        behavior: "deny",
        decisionClassification: "config",
        message: expect.stringContaining("only those in the worktree's own"),
      });
      expect(await behavior(tool, {})).toBe("deny");
      expect(await behavior(tool, { file_path: 1 })).toBe("deny");
    }
    for (const tool of ["Bash", "Read", "NotebookEdit", "mcp__db__write"])
      expect(await behavior(tool, { file_path: file, command: "ls" })).toBe(
        "deny",
      );
  });

  it.each([
    [{ decisionReasonType: "mode" }],
    [{ decisionReasonType: "workingDir", decisionReason: "outside" }],
    [{ decisionReasonType: "other", decisionReason: "cannot be read" }],
    [{ decisionReasonType: "subcommandResults" }],
  ])(
    "runs a shell command that only Claude Code's mode asks about: %j",
    async (ask) => {
      const answer = answerPermission(worktree());
      expect(await answer("Bash", { command: "x" }, ask)).toEqual({
        behavior: "allow",
        decisionClassification: "config",
      });
      // The shell alone was granted: nothing else is let through by that.
      for (const tool of ["Read", "NotebookEdit", "mcp__db__write"])
        expect((await answer(tool, {}, ask)).behavior).toBe("deny");
    },
  );

  it.each([
    [
      { decisionReasonType: "rule" },
      "A rule of the settings asks for it. Where the reason",
    ],
    // As Claude Code 2.1.358 reports a nested command that a rule is about.
    [
      {
        decisionReasonType: "other",
        decisionReason: "A nested command in this command can't be checked",
        matchedAskRule: { source: "projectSettings", toolName: "Bash" },
      },
      "A rule of the settings asks for it. Claude Code's reason: A nested",
    ],
    [
      { decisionReasonType: "hook", decisionReason: "not on\nFridays" },
      "A hook of the settings asks for it. Claude Code's reason: not on Fridays",
    ],
    [
      {
        decisionReasonType: "safetyCheck",
        decisionReason: "\u001b[31mDangerous rm (use a literal path)",
      },
      "Claude Code's reason: Dangerous rm (use a literal path). Where the reason says how to write the command so that it passes, write it so.",
    ],
    // The words are those of a safety check of one part of the command.
    [
      {
        decisionReasonType: "subcommandResults",
        decisionReason: "which is a sensitive file",
      },
      "which is a sensitive file",
    ],
    [
      { decisionReasonType: "other", requiresUserInteraction: true },
      "needs an approval",
    ],
    [{ decisionReasonType: "classifier" }, "needs an approval"],
    [{ decisionReasonType: "a later one" }, "needs an approval"],
    [{}, "This Bash call needs an approval, and nobody is here to give one. "],
  ])(
    "runs no shell command that a rule, a hook or a check asks about, and says why: %j",
    async (ask, words) => {
      const answer = answerPermission(worktree());
      expect(await answer("Bash", { command: "x" }, ask)).toEqual({
        behavior: "deny",
        decisionClassification: "config",
        message: expect.stringContaining(words),
      });
    },
  );

  it("repeats no more of a reason than tells it", async () => {
    const { message } = await answerPermission(worktree())(
      "Bash",
      {},
      { decisionReasonType: "hook", decisionReason: "x".repeat(5000) },
    );
    expect(String(message).length).toBeLessThan(1000);
  });

  it("keeps the SDK's warning about pre-approved tools off the screen, and no other", async () => {
    const emitted: unknown[][] = [];
    const emit = process.emitWarning;
    const standIn = ((...args: unknown[]) => {
      emitted.push(args);
    }) as typeof emit;
    process.emitWarning = standIn;
    try {
      const code = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";
      const cwd = worktree();
      const fake = fakeSdk();
      const { adapter } = harness(
        {},
        {
          loadSdk: async () => ({
            query(params) {
              process.emitWarning("shadowed", { code });
              process.emitWarning("shadowed", "Warning", code);
              process.emitWarning("old", { code: "OTHER" });
              process.emitWarning("plain");
              return fake.sdk.query(params);
            },
          }),
        },
      );
      const session = await adapter.launch?.(
        launchOf(cwd, { tools: WRITE }),
        context(cwd).context,
      );
      expect(emitted).toEqual([["old", { code: "OTHER" }], ["plain"]]);
      // Nothing of it stays, after a call that throws either.
      expect(process.emitWarning).toBe(standIn);
      expect(() =>
        withoutShadowWarning(() => {
          throw new Error("no");
        }),
      ).toThrow("no");
      expect(process.emitWarning).toBe(standIn);
      await session?.close();
    } finally {
      process.emitWarning = emit;
    }
  });

  it("fails the launch when Claude Code did not take the servers a stage passed", async () => {
    const cwd = worktree({
      ".mcp.json": JSON.stringify({ mcpServers: { db: { command: "db" } } }),
    });
    const { adapter } = harness({
      initialization: { mcp_servers_applied: false },
    });
    await expect(
      adapter.launch?.(launchOf(cwd, { tools: WRITE }), context(cwd).context),
    ).rejects.toThrow(/did not take the stage's MCP servers \(db\)/);
    // A read stage passed none, so there is nothing to have applied.
    const read = harness({ initialization: {} });
    const session = await read.adapter.launch?.(
      launchOf(cwd),
      context(cwd).context,
    );
    await session?.close();
  });

  it("loads the user's setup too when the launch is not isolated, still excluding the worktree's instructions", async () => {
    const cwd = worktree({ "AGENTS.md": "Rule." });
    const { adapter, seen } = harness();
    const session = await adapter.launch?.(
      launchOf(cwd, { isolated: false, systemPrompt: "" }),
      context(cwd).context,
    );
    const options = seen.options ?? {};
    expect(options).toMatchObject({
      settingSources: ["user", "project", "local"],
      strictMcpConfig: true,
      tools: ["Read", "Grep", "Glob", "Yield", "Skill"],
      settings: {
        claudeMdExcludes: [
          `${cwd}/**/CLAUDE.md`,
          `${cwd}/**/CLAUDE.local.md`,
          `${cwd}/**/AGENTS.md`,
          `${cwd}/**/.claude/rules/**`,
          path.join(cwd, "AGENTS.md"),
        ],
      },
    });
    expect(options).not.toHaveProperty("skills");
    expect(options.settings).not.toHaveProperty("autoMemoryEnabled");
    await session?.close();
  });

  it("refuses what it cannot run exactly: no tool list, an unknown grant, a schema too large for one argument", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness();
    const { context: ctx } = context(cwd);
    const { tools: _tools, ...unrestricted } = launchOf(cwd);
    await expect(adapter.launch?.(unrestricted, ctx)).rejects.toThrow(
      /explicit list of tool grants/,
    );
    await expect(
      adapter.launch?.(launchOf(cwd, { tools: ["read", "browse"] }), ctx),
    ).rejects.toThrow(/no tool for the grant "browse"/);
    const huge = Type.Object({
      note: Type.String({ description: "x".repeat(128 * 1024) }),
    });
    await expect(
      adapter.launch?.(launchOf(cwd, { schema: huge }), ctx),
    ).rejects.toThrow(/under 128 KiB/);
    expect(seen.queries).toBe(0);
  });

  it("maps grants and thinking levels", () => {
    expect(claudeTools(["read", "ls", "find", "read"])).toEqual([
      "Read",
      "Glob",
    ]);
    expect(thinkingOptions(undefined)).toEqual({});
    expect(thinkingOptions("off")).toEqual({ thinking: { type: "disabled" } });
    expect(thinkingOptions("minimal")).toEqual({ effort: "low" });
    expect(thinkingOptions("low")).toEqual({ effort: "low" });
    expect(thinkingOptions("xhigh")).toEqual({ effort: "xhigh" });
    expect(parseVersion("2.1.347 (Claude Code)")).toEqual([2, 1, 347]);
  });
});

describe("the tools Claude Code reports", () => {
  const expected = {
    granted: ["Read", "Grep", "Glob"],
    optional: ["Yield"],
    skill: false,
    structured: true,
    servers: [] as string[],
    open: false,
  };

  it("must be the stage's grants and nothing else", () => {
    expect(
      toolMismatch(["Glob", "Grep", "Read", "StructuredOutput"], expected),
    ).toBeUndefined();
    expect(toolMismatch(["Glob", "Grep", "Read", "Bash"], expected)).toMatch(
      /not granted Bash/,
    );
    // A native build can omit Grep and Glob; nothing stands in for them.
    expect(toolMismatch(["Read"], expected)).toMatch(/missing Grep, Glob/);
    expect(toolMismatch(["Glob", "Grep", "Read", "Skill"], expected)).toMatch(
      /not granted Skill/,
    );
    expect(
      toolMismatch(["Glob", "Grep", "Read", "mcp__db__query"], expected),
    ).toMatch(/not granted mcp__db__query/);
    expect(
      toolMismatch(["Glob", "Grep", "Read", "Skill", "mcp__db__query"], {
        ...expected,
        skill: true,
        servers: ["db"],
      }),
    ).toBeUndefined();
    expect(
      toolMismatch(["Glob", "Grep", "Read", "mcp__other__x"], {
        ...expected,
        servers: ["db"],
      }),
    ).toMatch(/not granted mcp__other__x/);
  });

  it("may include what the stage was offered beside its grants, or not", () => {
    const read = ["Glob", "Grep", "Read"];
    expect(toolMismatch(read, expected)).toBeUndefined();
    expect(toolMismatch([...read, "Yield"], expected)).toBeUndefined();
    // Only what this stage was offered.
    expect(toolMismatch([...read, "WebFetch"], expected)).toMatch(
      /not granted WebFetch/,
    );
    expect(optionalTools(["Read"], false)).toEqual(["Yield"]);
    expect(optionalTools(["Read"], true)).toEqual([
      "Yield",
      "WebSearch",
      "WebFetch",
    ]);
    expect(optionalTools(["Read", "Bash"], false)).toEqual([
      "Yield",
      "TaskStop",
    ]);
  });

  it("runs the turn of a launch whose Claude Code has them, the web's only when asked for", async () => {
    const cwd = worktree();
    const tools = ["Glob", "Grep", "Read", "Yield", "WebSearch", "WebFetch"];
    const { adapter, seen } = harness({ turn: () => [init(tools), success()] });
    const session = await adapter.launch?.(
      launchOf(cwd, { web: true }),
      context(cwd).context,
    );
    const offered = ["Read", "Grep", "Glob", "Yield", "WebSearch", "WebFetch"];
    expect(seen.options).toMatchObject({
      tools: offered,
      allowedTools: offered,
    });
    await expect(session?.send("research")).resolves.toMatchObject({
      ok: true,
    });
    await session?.close();
    const offline = await adapter.launch?.(launchOf(cwd), context(cwd).context);
    await expect(offline?.send("review")).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/not granted WebSearch, WebFetch/),
    });
    await offline?.exited;
  });

  it("takes a prompt as words alone for a launch that may not read a file", async () => {
    const cwd = worktree();
    const web = ["Yield", "WebSearch", "WebFetch"];
    const { adapter, seen } = harness({ turn: () => [init(web), success()] });
    const session = await adapter.launch?.(
      launchOf(cwd, { tools: [], web: true }),
      context(cwd).context,
    );
    // No `@path` in it attaches a file, and nothing else is offered to read one.
    expect(seen.options).toMatchObject({
      tools: web,
      allowedTools: web,
      verbatimPrompts: true,
    });
    await session?.close();
    const reading = harness({ turn: () => [init(["Read"]), success()] });
    const reader = await reading.adapter.launch?.(
      launchOf(cwd, { tools: ["read"] }),
      context(cwd).context,
    );
    expect(reading.seen.options).not.toHaveProperty("verbatimPrompts");
    await reader?.close();
  });

  it("holds a launch that loads the user's setup to its grants all the same", async () => {
    const cwd = worktree();
    const { adapter } = harness({
      turn: () => [
        init(["Glob", "Grep", "Read", "Skill", "Bash", "mcp__mine__x"]),
      ],
    });
    const session = await adapter.launch?.(
      launchOf(cwd, { isolated: false }),
      context(cwd).context,
    );
    await expect(session?.send("review")).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/not granted Bash, mcp__mine__x/),
    });
    await session?.exited;
  });

  it("fails the turn of a read stage that was given Bash or an MCP tool, and ends the session", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness({
      turn: () => [init(["Glob", "Grep", "Read", "Bash", "mcp__db__q"])],
    });
    const session = await adapter.launch?.(launchOf(cwd), context(cwd).context);
    const outcome = await session?.send("review");
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not granted Bash, mcp__db__q/),
    });
    expect(sdkAborted(seen.options)).toBe(true);
    // No later turn can paper over it.
    await expect(session?.send("again")).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/not granted Bash/),
    });
    await session?.exited;
  });
});

describe("a claude turn", () => {
  it("answers with the result's text and structured output, and the session's token totals", async () => {
    const cwd = worktree();
    const schema = Type.Object({ ok: Type.Boolean() });
    const { adapter } = harness({
      turn: () => [
        init(["Glob", "Grep", "Read", "StructuredOutput"]),
        success({
          result: '{"ok":true}',
          structured_output: { ok: true },
          modelUsage: {
            ...usage(10, 20),
            "claude-opus-5-5": {
              inputTokens: 1,
              outputTokens: 2,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUSD: 9,
            },
          },
          // Per turn and without side calls: never the totals.
          usage: { input_tokens: 999, output_tokens: 999 },
        }),
      ],
    });
    const { context: ctx, events } = context(cwd);
    const outcome = await adapter.run(
      { ...launchOf(cwd, { schema }), prompt: "go" },
      ctx,
    );
    expect(outcome).toEqual({
      ok: true,
      output: '{"ok":true}',
      exitCode: null,
      tokens: { input: 11, output: 22, cacheRead: 3, cacheWrite: 4 },
      structured: { value: { ok: true } },
    });
    // Nothing a harness says of money reaches an event.
    expect(JSON.stringify(events)).not.toMatch(/cost/i);
    expect(events).toContainEqual({
      type: "session.init",
      executable: expect.stringMatching(/claude$/),
      model: "claude-haiku-5-5",
      version: "2.1.347",
      capabilities: ["Glob", "Grep", "Read", "StructuredOutput"],
    });
  });

  it("reports a schema request that ended without structured output", async () => {
    const cwd = worktree();
    const { adapter } = harness();
    const outcome = await adapter.run(
      { ...launchOf(cwd, { schema: Type.Object({}) }), prompt: "go" },
      context(cwd).context,
    );
    expect(outcome.structured).toEqual({
      error: "Claude Code returned no structured output",
    });
  });

  it("settles on an error result, the iterator's throw after it being part of it", async () => {
    const cwd = worktree();
    const { adapter } = harness({
      throwAfterErrorResult: true,
      turn: () => [
        {
          type: "result",
          subtype: "error_max_structured_output_retries",
          is_error: true,
          errors: [
            "Failed to provide valid structured output after 5 attempts",
          ],
          modelUsage: usage(7, 8),
        },
      ],
    });
    const outcome = await adapter.run(
      { ...launchOf(cwd, { schema: Type.Object({}) }), prompt: "go" },
      context(cwd).context,
    );
    expect(outcome).toEqual({
      ok: false,
      output: "",
      exitCode: null,
      error:
        "Claude Code ended the turn with error_max_structured_output_retries: Failed to provide valid structured output after 5 attempts",
      tokens: { input: 7, output: 8, cacheRead: 3, cacheWrite: 4 },
    });
  });

  it("fails a run whose answer was fine when the stream then fails or Claude Code exits unsuccessfully", async () => {
    const cwd = worktree();
    const schema = Type.Object({ ok: Type.Boolean() });
    const answered = () => [
      init(["Glob", "Grep", "Read", "StructuredOutput"]),
      success({ structured_output: { ok: true } }),
    ];
    // A transport failure after the result, then exit 1.
    const broken = harness({
      spawn: true,
      turn: answered,
      throwAfterSuccess: "Claude Code process exited with code 1",
    });
    const first = context(cwd);
    const failing = broken.adapter.run(
      { ...launchOf(cwd, { schema }), prompt: "go" },
      first.context,
    );
    await vi.waitFor(() => expect(broken.seen.prompts).toEqual(["go"]));
    first.host.close({ code: 1 });
    await expect(failing).resolves.toMatchObject({
      ok: false,
      exitCode: 1,
      error: "Claude Code process exited with code 1",
    });

    // No throw, only an unsuccessful exit: not ok, the runner says how.
    const exiting = harness({ spawn: true, turn: answered });
    const second = context(cwd);
    const leaving = exiting.adapter.run(
      { ...launchOf(cwd, { schema }), prompt: "go" },
      second.context,
    );
    await vi.waitFor(() => expect(exiting.seen.inputEnded).toBe(true));
    second.host.close({ code: 2 });
    const left = await leaving;
    expect(left).toMatchObject({ ok: false, exitCode: 2 });
    expect(left).not.toHaveProperty("error");

    // The documented sequence keeps the result's own error: an error
    // result, the iterator's throw, a non-zero exit.
    const refused = harness({
      spawn: true,
      throwAfterErrorResult: true,
      turn: () => [
        {
          type: "result",
          subtype: "error_max_structured_output_retries",
          is_error: true,
          errors: ["five rejected calls"],
        },
      ],
    });
    const third = context(cwd);
    const refusing = refused.adapter.run(
      { ...launchOf(cwd, { schema }), prompt: "go" },
      third.context,
    );
    await vi.waitFor(() => expect(refused.seen.prompts).toEqual(["go"]));
    third.host.close({ code: 1 });
    await expect(refusing).resolves.toMatchObject({
      ok: false,
      exitCode: 1,
      error:
        "Claude Code ended the turn with error_max_structured_output_retries: five rejected calls",
    });
  });

  it("ends a Claude Code that answered and then ignores its closed input, instead of waiting for it", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness(
      { spawn: true, ignoreEof: true },
      { exitGraceMs: 20 },
    );
    const { context: ctx, host } = context(cwd);
    const outcome = await adapter.run({ ...launchOf(cwd), prompt: "go" }, ctx);
    expect(seen.inputEnded).toBe(true);
    expect(host.terminate).toHaveBeenCalledTimes(1);
    // The answer came, but the process had to be ended.
    expect(outcome).toMatchObject({ ok: false, output: "done", exitCode: 143 });
  });

  it.each<[string, ProcessExit | undefined, string | undefined]>([
    ["left as it does after an error", { code: 1 }, "certain"],
    ["had to be ended", undefined, "certain"],
    ["crashed", { code: 139 }, undefined],
    ["was killed", { code: null }, undefined],
  ])(
    "knows an outage of a run whose Claude Code then %s: %j",
    async (_how, exit, outage) => {
      const cwd = worktree();
      const { adapter, seen } = harness(
        {
          ...{ spawn: true, ignoreEof: exit === undefined },
          turn: () => [
            success({ is_error: true, api_error_status: 529, result: "busy" }),
          ],
        },
        { exitGraceMs: exit === undefined ? 20 : 5000 },
      );
      const { context: ctx, host } = context(cwd);
      const running = adapter.run({ ...launchOf(cwd), prompt: "go" }, ctx);
      await vi.waitFor(() => expect(seen.inputEnded).toBe(true));
      if (exit) host.close(exit);
      const outcome = await running;
      expect(outcome).toMatchObject({ ok: false, error: "busy" });
      expect(outcome.outage).toBe(outage);
    },
  );

  it("streams each block as its own live reply, and reports every completed message once", async () => {
    const cwd = worktree();
    const stream = (event: Record<string, unknown>) => ({
      type: "stream_event",
      parent_tool_use_id: null,
      event,
    });
    const block = (content: unknown) => ({
      type: "assistant",
      parent_tool_use_id: null,
      message: { id: "msg_s", model: "claude-haiku-5-5", content: [content] },
    });
    const { adapter } = harness({
      turn: () => [
        init(["Glob", "Grep", "Read"]),
        stream({ type: "message_start" }),
        // Thinking with nothing shown: never opened, never closed.
        stream({
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        }),
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "s" },
        }),
        block({ type: "thinking", thinking: "", signature: "s" }),
        stream({
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        }),
        stream({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Look" },
        }),
        stream({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "ing." },
        }),
        block({ type: "text", text: "Looking." }),
        stream({ type: "content_block_stop", index: 1 }),
        stream({
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "tool_use",
            id: "t9",
            name: "Read",
            input: {},
          },
        }),
        stream({
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '{"file_path": "a' },
        }),
        block({
          type: "tool_use",
          id: "t9",
          name: "Read",
          input: { file_path: "a.ts" },
        }),
        // A subagent's stream is not this reply's.
        {
          type: "stream_event",
          parent_tool_use_id: "t9",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        },
        success(),
      ],
    });
    const { context: ctx, events } = context(cwd);
    await adapter.run({ ...launchOf(cwd), prompt: "go" }, ctx);
    expect(events.slice(1).map((event) => event.type)).toEqual([
      "message.start",
      "message.delta",
      "message",
      "message.start",
      "message.delta",
      "message",
      "tool.start",
    ]);
    expect(events[1]).toEqual({
      type: "message.start",
      content: [{ type: "text", text: "Look" }],
    });
    expect(events[2]).toEqual({
      type: "message.delta",
      index: 0,
      block: { type: "text", text: "Looking." },
    });
    expect(events[4]).toEqual({
      type: "message.start",
      content: [{ type: "toolCall", id: "t9", name: "Read", arguments: {} }],
    });
    expect(events[5]).toMatchObject({
      block: { type: "toolCall", arguments: { file_path: "a" } },
    });
    // What a recording keeps: each completed block, once.
    expect(events.filter((event) => event.type === "message")).toEqual([
      expect.objectContaining({
        content: [{ type: "text", text: "Looking." }],
      }),
      expect.objectContaining({
        content: [
          {
            type: "toolCall",
            id: "t9",
            name: "Read",
            arguments: { file_path: "a.ts" },
          },
        ],
      }),
    ]);
  });

  it("reports a success result that is an error, such as a failed login, as the harness's error", async () => {
    const cwd = worktree();
    const { adapter } = harness({
      turn: () => [
        success({
          is_error: true,
          result: "Invalid API key · Please run /login",
          modelUsage: {},
        }),
      ],
    });
    const outcome = await adapter.run(
      { ...launchOf(cwd), prompt: "go" },
      context(cwd).context,
    );
    expect(outcome).toMatchObject({
      ok: false,
      error: "Invalid API key · Please run /login",
    });
    expect(outcome).not.toHaveProperty("tokens");
  });

  it("says that a turn met an outage, and takes the next ones in the same session", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness({
      turn: (_prompt, n) =>
        n === 2
          ? [success({ subtype: "error_during_execution", is_error: true })]
          : n > 2
            ? [success()]
            : [
                {
                  ...{ type: "system", subtype: "api_retry", attempt: 10 },
                  ...{ max_retries: 10, error: "unknown", error_status: null },
                },
                success({ is_error: true, result: "API Error: no connection" }),
              ],
    });
    const session = await adapter.launch?.(launchOf(cwd), context(cwd).context);
    await expect(session?.send("go")).resolves.toMatchObject({
      ...{ ok: false, outage: "certain", error: "API Error: no connection" },
    });
    // What failed then does not excuse a later turn's own failure.
    const crash = await session?.send("finish");
    expect(crash).toMatchObject({ ok: false });
    expect(crash).not.toHaveProperty("outage");
    await expect(session?.send("finish")).resolves.toMatchObject({
      ...{ ok: true, output: "done" },
    });
    expect(seen.queries).toBe(1);
    await session?.close();
  });

  it("fails a turn whose stream ended without a result, with what the SDK threw", async () => {
    const cwd = worktree();
    const { adapter } = harness({
      turn: () => {
        throw new Error("Claude Code process exited with code 1");
      },
    });
    const outcome = await adapter.run(
      { ...launchOf(cwd), prompt: "go" },
      context(cwd).context,
    );
    expect(outcome).toEqual({
      ok: false,
      output: "",
      exitCode: null,
      error: "Claude Code process exited with code 1",
    });
  });

  it("normalizes replies, tool calls and results, and a compaction, counting a reply's tokens once", async () => {
    const cwd = worktree();
    const reply = (content: unknown[]) => ({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        id: "msg_1",
        model: "claude-haiku-5-5",
        stop_reason: null,
        content,
        usage: {
          input_tokens: 2,
          output_tokens: 5,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 11,
        },
      },
    });
    const { adapter } = harness({
      turn: () => [
        init(["Glob", "Grep", "Read"]),
        init(["Glob", "Grep", "Read"]),
        reply([{ type: "thinking", thinking: "", signature: "s" }]),
        reply([{ type: "text", text: "Looking." }]),
        reply([
          {
            type: "tool_use",
            id: "t1",
            name: "Read",
            input: { file_path: "a" },
          },
        ]),
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t1",
                content: [{ type: "text", text: "contents" }],
                is_error: false,
              },
            ],
          },
        },
        {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: {
            trigger: "auto",
            pre_tokens: 900,
            post_tokens: 100,
          },
        },
        success(),
      ],
    });
    const { context: ctx, events } = context(cwd);
    await adapter.run({ ...launchOf(cwd), prompt: "go" }, ctx);
    expect(events).toEqual([
      expect.objectContaining({ type: "session.init" }),
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Looking." }],
        stopReason: "stop",
        model: "claude-haiku-5-5",
        tokens: { input: 2, output: 5, cacheRead: 7, cacheWrite: 11 },
      },
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "t1",
            name: "Read",
            arguments: { file_path: "a" },
          },
        ],
        stopReason: "toolUse",
        model: "claude-haiku-5-5",
      },
      {
        type: "tool.start",
        callId: "t1",
        name: "Read",
        args: { file_path: "a" },
      },
      {
        type: "tool.result",
        callId: "t1",
        name: "Read",
        content: [{ type: "text", text: "contents" }],
        isError: false,
      },
      {
        type: "notice",
        level: "info",
        lines: ["context compacted (auto): 900 → 100 tokens"],
        compaction: { trigger: "auto", tokensBefore: 900, tokensAfter: 100 },
      },
    ]);
  });
});

describe("a claude session", () => {
  it("runs every turn on one query, each answered by its own result, with cumulative totals", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness({
      turn: (prompt, n) => [
        init(["Glob", "Grep", "Read"]),
        success({
          result: `answer to ${prompt}`,
          modelUsage: usage(10 * n, 20 * n),
        }),
      ],
    });
    const { context: ctx, events } = context(cwd);
    const session = await adapter.launch?.(launchOf(cwd), ctx);
    if (!session) throw new Error("no session");
    const one = await session.send("implement");
    const two = await session.send("fix F1");
    expect(one).toMatchObject({
      ok: true,
      output: "answer to implement",
      tokens: { input: 10, output: 20 },
    });
    // The second result's totals include the first: never added to it.
    expect(two).toMatchObject({
      ok: true,
      output: "answer to fix F1",
      tokens: { input: 20, output: 40 },
    });
    expect(seen.queries).toBe(1);
    expect(seen.prompts).toEqual(["implement", "fix F1"]);
    // Every turn opens with an init; the session reports one.
    expect(
      events.filter((event) => event.type === "session.init"),
    ).toHaveLength(1);
    // The input stays open until the session is closed.
    expect(seen.inputEnded).toBe(false);
    await session.close();
    expect(seen.inputEnded).toBe(true);
    await expect(session.exited).resolves.toEqual({ exitCode: null });
    await expect(session.send("late")).resolves.toMatchObject({ ok: false });
  });

  it("gives a turn that ended without totals none, never those of an earlier one", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness({
      turn: (_prompt, n) => {
        if (n === 1)
          return [
            init(["Glob", "Grep", "Read"]),
            success({ modelUsage: usage(10, 20) }),
          ];
        // A crash's result has zeroes; the last turn gets no result at all.
        return n === 2
          ? [
              {
                type: "result",
                subtype: "error_during_execution",
                is_error: true,
                modelUsage: {},
              },
            ]
          : new Promise(() => {});
      },
    });
    const { context: ctx, abort } = context(cwd);
    const session = await adapter.launch?.(launchOf(cwd), ctx);
    if (!session) throw new Error("no session");
    expect(await session.send("one")).toHaveProperty("tokens");
    expect(await session.send("two")).not.toHaveProperty("tokens");
    const cut = session.send("three");
    await vi.waitFor(() => expect(seen.prompts).toHaveLength(3));
    abort.abort();
    expect(await cut).not.toHaveProperty("tokens");
  });

  it("refuses a turn while another runs", async () => {
    const cwd = worktree();
    let release: (messages: unknown[]) => void = () => {};
    const { adapter, seen } = harness({
      turn: () =>
        new Promise<unknown[]>((resolve) => {
          release = resolve;
        }),
    });
    const session = await adapter.launch?.(launchOf(cwd), context(cwd).context);
    if (!session) throw new Error("no session");
    const running = session.send("one");
    await expect(session.send("two")).rejects.toThrow(/already running/);
    await vi.waitFor(() => expect(seen.prompts).toEqual(["one"]));
    release([success()]);
    await expect(running).resolves.toMatchObject({ ok: true });
    await session.close();
  });

  it("interrupts the running turn and aborts the SDK when the owner cancels", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness({ turn: () => new Promise(() => {}) });
    const { context: ctx, abort } = context(cwd);
    const session = await adapter.launch?.(launchOf(cwd), ctx);
    if (!session) throw new Error("no session");
    const running = session.send("long");
    await vi.waitFor(() => expect(seen.prompts).toEqual(["long"]));
    abort.abort();
    await expect(running).resolves.toMatchObject({
      ok: false,
      error: "Operation aborted",
    });
    expect(seen.interrupts).toBe(1);
    expect(sdkAborted(seen.options)).toBe(true);
    await session.exited;
  });

  it.each(["cancelled", "failed"])(
    "gives what the agent had said last when its turn is %s, and nothing of its helpers or of Claude Code's own",
    async (how) => {
      const cwd = worktree();
      const said = (text: string, extra = {}, model = "claude-haiku-5-5") => ({
        type: "assistant",
        message: { model, content: [{ type: "text", text }] },
        ...extra,
      });
      const { context: ctx, abort, events } = context(cwd);
      const { adapter } = harness({
        async *turn() {
          yield said("First.");
          yield said("FINDING");
          yield said("A helper's.", { parent_tool_use_id: "t1" });
          yield said("API Error", {}, "<synthetic>");
          if (how === "failed")
            yield {
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              errors: ["broke"],
            };
          else await new Promise(() => {});
        },
      });
      const session = await adapter.launch?.(launchOf(cwd), ctx);
      if (!session) throw new Error("no session");
      const running = session.send("long");
      await vi.waitFor(() =>
        expect(JSON.stringify(events)).toContain("FINDING"),
      );
      if (how === "cancelled") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        abort.abort();
      }
      await expect(running).resolves.toMatchObject({
        ok: false,
        output: "FINDING",
      });
      abort.abort();
      await session.exited;
    },
  );

  it("says of an answer that reached the most its model may write that it is cut", async () => {
    const cut = async (extra = {}) => {
      const cwd = worktree();
      const { adapter } = harness({ turn: () => [success(extra)] });
      const run = { ...launchOf(cwd), prompt: "go" };
      return (await adapter.run(run, context(cwd).context)).cut;
    };
    expect(await cut({ stop_reason: "max_tokens" })).toBe(true);
    expect(await cut({ stop_reason: "end_turn" })).toBeUndefined();
  });

  it("has every shell write itself down where the launch says, after the user's own file for that", async () => {
    const cwd = worktree();
    const shells = path.join(cwd, "it's started");
    const theirs = path.join(cwd, "theirs.sh");
    fs.writeFileSync(theirs, "export THEIRS=1\n");
    const { adapter } = harness(
      { spawn: true },
      { env: { CLAUDE_ENV_FILE: theirs } },
    );
    const { context: ctx, host } = context(cwd);
    const running = adapter.run(
      { ...launchOf(cwd, { shells }), prompt: "go" },
      ctx,
    );
    await vi.waitFor(() => expect(host.spawns).toHaveLength(1));
    host.close({ code: 0 });
    await running;
    const env = host.spawns[0]?.env;
    expect(env?.ANTHROPIC_API_KEY).toBe("passed-through");
    const said = execFileSync(
      "/bin/bash",
      ["-c", '. "$1"; echo "$$ $THEIRS"', "x", env?.CLAUDE_ENV_FILE ?? ""],
      { encoding: "utf8" },
    );
    const [pid] = said.split(" ");
    expect(said).toBe(`${pid} 1\n`);
    expect(fs.readFileSync(shells, "utf8")).toMatch(
      new RegExp(`^${pid} \\d{10}\\n$`),
    );
  });

  it("starts nothing when the launch was cancelled during the SDK's import", async () => {
    const cwd = worktree();
    const { context: ctx, abort } = context(cwd);
    const fake = fakeSdk();
    const adapter = createClaudeAdapter({
      loadSdk: async () => {
        abort.abort();
        return fake.sdk;
      },
      version: async () => "2.1.347",
      env: { PATH: binDir() },
    });
    await expect(adapter.launch?.(launchOf(cwd), ctx)).rejects.toThrow(
      LaunchCancelled,
    );
    expect(fake.seen.queries).toBe(0);
  });
});

describe("a claude launch that never initializes", () => {
  it("fails with the host's refusal even when the SDK keeps it to itself", async () => {
    const cwd = worktree();
    const { adapter } = harness({
      spawn: true,
      swallowSpawnFailure: true,
      initialization: never,
    });
    const host = fakeHost(cwd, new LaunchCancelled());
    await expect(
      adapter.launch?.(launchOf(cwd), context(cwd, host).context),
    ).rejects.toThrow(LaunchCancelled);
  });

  it("is cancelled by the owner, and fails when the process dies first", async () => {
    const cwd = worktree();
    const waiting = harness({ initialization: never });
    const cancelled = context(cwd);
    const launching = waiting.adapter.launch?.(
      launchOf(cwd),
      cancelled.context,
    );
    await vi.waitFor(() => expect(waiting.seen.queries).toBe(1));
    cancelled.abort.abort();
    await expect(launching).rejects.toThrow(LaunchCancelled);

    const dying = harness({ spawn: true, initialization: never });
    const died = context(cwd);
    const failing = dying.adapter.launch?.(launchOf(cwd), died.context);
    await vi.waitFor(() => expect(died.host.spawns).toHaveLength(1));
    died.host.close({ code: 1 });
    await expect(failing).rejects.toThrow(
      "Claude Code exited with status 1 before it initialized",
    );
  });
});

describe("the launch's version probe", () => {
  /** A host whose every child the test answers and ends itself. */
  function probingHost(cwd: string) {
    const children: Array<{
      options: HostSpawnOptions;
      stdout: EventEmitter;
      close(exit: ProcessExit): void;
      terminate(): void;
    }> = [];
    return {
      children,
      host: {
        cwd,
        spawn(options: HostSpawnOptions): HostedProcess {
          let close: (exit: ProcessExit) => void = () => {};
          const closed = new Promise<ProcessExit>((resolve) => {
            close = resolve;
          });
          const stdout = new EventEmitter();
          const terminate = vi.fn(() => close({ code: 143 }));
          children.push({ options, stdout, close, terminate });
          return { pid: 7, stdin: null, stdout, closed, terminate };
        },
      },
    };
  }

  function probing(cwd: string) {
    const fake = fakeSdk();
    const bin = binDir();
    const adapter = createClaudeAdapter({
      loadSdk: async () => fake.sdk,
      env: { PATH: bin },
      sdkLocation: () => undefined,
    });
    const host = probingHost(cwd);
    const abort = new AbortController();
    const launching = adapter.launch?.(launchOf(cwd), {
      host: host.host,
      signal: abort.signal,
      emit: () => {},
    });
    return { fake, bin, host, abort, launching };
  }

  it("runs on the launch's host, and its answer decides the launch", async () => {
    const cwd = worktree();
    const { fake, bin, host, launching } = probing(cwd);
    await vi.waitFor(() => expect(host.children).toHaveLength(1));
    expect(host.children[0]?.options).toEqual({
      command: path.join(bin, "claude"),
      args: ["--version"],
    });
    host.children[0]?.stdout.emit(
      "data",
      Buffer.from("2.1.200 (Claude Code)\n"),
    );
    host.children[0]?.close({ code: 0 });
    await expect(launching).rejects.toThrow(/Claude Code 2\.1\.200 is older/);
    expect(fake.seen.queries).toBe(0);
  });

  it("is ended with the launch when the owner cancels during it", async () => {
    const cwd = worktree();
    const { fake, host, abort, launching } = probing(cwd);
    await vi.waitFor(() => expect(host.children).toHaveLength(1));
    abort.abort();
    // At once, and not by the probe's own deadline.
    expect(host.children[0]?.terminate).toHaveBeenCalledTimes(1);
    await expect(launching).rejects.toThrow(LaunchCancelled);
    expect(fake.seen.queries).toBe(0);
  });

  it("fails the launch when the executable will not say its version", async () => {
    const cwd = worktree();
    const { host, launching } = probing(cwd);
    await vi.waitFor(() => expect(host.children).toHaveLength(1));
    host.children[0]?.close({ code: 3 });
    await expect(launching).rejects.toThrow(
      /"claude --version" failed: it exited with status 3/,
    );
  });
});

describe("Claude Code's process", () => {
  it("starts on the host's duplex gate with the SDK's command, cwd and environment", async () => {
    const cwd = worktree();
    const { adapter, seen } = harness({ spawn: true });
    const { context: ctx, host } = context(cwd);
    const session = await adapter.launch?.(launchOf(cwd), ctx);
    if (!session) throw new Error("no session");
    expect(host.spawns).toEqual([
      {
        command: "/opt/claude",
        args: ["--input-format", "stream-json"],
        cwd,
        env: { ANTHROPIC_API_KEY: "passed-through" },
        duplex: true,
      },
    ]);
    const child = seen.process as {
      exitCode: number | null;
      killed: boolean;
      once(event: string, listener: (code: number | null) => void): void;
    };
    const exit = new Promise<number | null>((resolve) =>
      child.once("exit", resolve),
    );
    expect(child.exitCode).toBeNull();
    // The session's exit is the process's, however the stream ended.
    const closing = session.close();
    host.close({ code: 0 });
    await closing;
    await expect(session.exited).resolves.toEqual({ exitCode: 0 });
    await expect(exit).resolves.toBe(0);
    expect(child.exitCode).toBe(0);
    expect(host.terminate).not.toHaveBeenCalled();
  });

  it("ends the group when the SDK's forwarded signal fires, and when the SDK kills", async () => {
    for (const how of ["signal", "kill"] as const) {
      const cwd = worktree();
      const { adapter, seen } = harness({ spawn: true });
      const { context: ctx, host } = context(cwd);
      const session = await adapter.launch?.(launchOf(cwd), ctx);
      const child = seen.process as {
        killed: boolean;
        kill(signal: string): boolean;
      };
      if (how === "signal") seen.forwarded.abort();
      else expect(child.kill("SIGTERM")).toBe(true);
      expect(host.terminate).toHaveBeenCalledTimes(1);
      expect(child.killed).toBe(true);
      // Gone already: a second kill has nothing to signal.
      await session?.close();
      expect(child.kill("SIGKILL")).toBe(false);
      await expect(session?.exited).resolves.toEqual({ exitCode: 143 });
    }
  });

  it("fails the launch with the host's own refusal, and when the SDK names no cwd", async () => {
    const cwd = worktree();
    const refused = harness({ spawn: true });
    const host = fakeHost(cwd, new LaunchCancelled());
    const fakeQueryThrows = refused.adapter.launch?.(
      launchOf(cwd),
      context(cwd, host).context,
    );
    await expect(fakeQueryThrows).rejects.toThrow(LaunchCancelled);

    const noCwd = harness({ spawn: { cwd: undefined } });
    const plain = context(cwd);
    await expect(
      noCwd.adapter.launch?.(launchOf(cwd), plain.context),
    ).rejects.toThrow(/named no cwd/);
    expect(plain.host.spawns).toEqual([]);
  });
});
