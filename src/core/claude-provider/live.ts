/**
 * One Claude Code process holding one conversation. It has no tool of its
 * own: Pi's reach it through an in-process MCP server that runs nothing. A
 * call waits there until Pi has run the tool and hands its result over.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  type ClaudeDeps,
  type ClaudeQuery,
  type ClaudeSpawnOptions,
  ClaudeUnavailable,
  claudeThinking,
  createProcessHost,
  type HostSystem,
  hostSystem,
  type OwnedHost,
  prepareClaude,
  spawnClaude,
  type ThinkingLevel,
} from "../subagents/api.ts";
import {
  type Block,
  splitResult,
  TOOL_PREFIX,
  TOOL_SERVER,
  type Turn,
  toolAlias,
  transcript,
} from "./history.ts";

/** The Claude Code whose transcript format `transcript` was checked against. */
const TRANSCRIPT_VERSION = "2.1.355";
/** Where the MCP request names the call it serves. */
const CALL_ID = "claudecode/toolUseId";
/** Pi bounds what a tool returns, so Claude Code must not cut it again. */
const RESULT_CHARS = 10_000_000;

/** The `terminal_reason` of a turn stopped while the model answered. */
const INTERRUPTED = "aborted_streaming";
/** How long an interrupted turn may take to end; it takes milliseconds. */
const INTERRUPT_MS = 3_000;

/** What a test stands in for; each defaults to the real thing. */
export interface LiveDeps {
  claude?: ClaudeDeps;
  system?: HostSystem;
  /** In place of `INTERRUPT_MS`. */
  interruptMs?: number;
}

export interface LiveOptions {
  /** Absolute; the process runs there. */
  cwd: string;
  model: string;
  thinking: ThinkingLevel;
  systemPrompt: string;
  tools: readonly Tool[];
  /** The most tokens one answer may take. */
  maxTokens: number;
  /** What was said before this process, when there was anything. */
  history: readonly Turn[];
  /** The user's words that follow it; none when it ends on tool results. */
  prompt?: Block[];
}

/** Who hears what Claude Code says while it answers. */
export interface Listener {
  /** A message of the SDK's stream. */
  message(message: Record<string, unknown>): void;
  /** The process is gone, or never came up. */
  ended(reason: string): void;
}

type CallResult = { content: Block[]; isError: boolean };

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Whether `message` starts an answer of the conversation itself. */
const startsAnswer = (message: Record<string, unknown>): boolean =>
  message.type === "stream_event" &&
  !message.parent_tool_use_id &&
  isRecord(message.event) &&
  message.event.type === "message_start";

export class LiveClaude {
  /** Set once the process is ending: it takes no further turn. */
  closed = false;
  /** Set while an interrupted turn ends: whether it did, as asked. */
  settling: Promise<boolean> | undefined;
  private settle: ((ended: boolean) => void) | undefined;
  private query: ClaudeQuery | undefined;
  private listener: Listener | undefined;
  private readonly prompts: Block[][] = [];
  private wake: (() => void) | undefined;
  private readonly results = new Map<string, CallResult>();
  private readonly calls = new Map<string, (result: CallResult) => void>();
  private readonly controller = new AbortController();
  private readonly host: OwnedHost;
  private readonly stderr: string[] = [];
  private directory: string | undefined;
  private readonly done: Promise<void>;
  private readonly interruptMs: number;

  /** Its first answer is under way at once: `listen` before anything else. */
  constructor(options: LiveOptions, deps: LiveDeps = {}) {
    if (options.prompt) this.prompts.push(options.prompt);
    this.interruptMs = deps.interruptMs ?? INTERRUPT_MS;
    this.host = createProcessHost({
      cwd: options.cwd,
      system: deps.system ?? hostSystem(),
      onStderr: (lines) => {
        this.stderr.push(...lines);
        this.stderr.splice(0, this.stderr.length - 5);
      },
    });
    this.done = this.run(options, deps).finally(() => this.forget());
    // `close` is where a failure is heard.
    this.done.catch(() => {});
  }

  /** Hears everything from now on; `undefined` once an answer is complete. */
  listen(listener: Listener | undefined): void {
    this.listener = listener;
  }

  /** Sends the user's words; a running turn takes them in with its results. */
  prompt(content: Block[]): void {
    this.prompts.push(content);
    this.wake?.();
  }

  /** Hands over what a tool returned, whether or not its call came in yet. */
  answer(message: ToolResultMessage): void {
    const result: CallResult = {
      content: splitResult(message).inside.map((block) => ({ ...block })),
      isError: message.isError,
    };
    const call = this.calls.get(message.toolCallId);
    if (call === undefined) this.results.set(message.toolCallId, result);
    else {
      this.calls.delete(message.toolCallId);
      call(result);
    }
  }

  /** Whether a result handed over is still waiting for its call. */
  get undelivered(): boolean {
    return this.results.size > 0;
  }

  /**
   * Stops the running turn and keeps the process, which then holds all it
   * was told and what it had said of its answer. Closes it when it is not
   * plainly answering, or the turn does not end that way: it had answered
   * already, or does not react.
   */
  interrupt(): void {
    if (this.closed || this.settling) return;
    // Only a plain answer can be stopped and gone on from. Before that the
    // interrupt would overtake the prompt, and with a call or a result
    // still open the two histories would part.
    if (
      this.query === undefined ||
      this.prompts.length > 0 ||
      this.calls.size > 0 ||
      this.undelivered
    ) {
      this.shut();
      return;
    }
    const { query } = this;
    this.settling = new Promise<boolean>((resolve) => {
      const late = setTimeout(() => this.settle?.(false), this.interruptMs);
      this.settle = (ended) => {
        clearTimeout(late);
        this.settle = undefined;
        this.settling = undefined;
        if (!ended) this.shut();
        resolve(ended);
      };
    });
    query.interrupt().catch(() => this.settle?.(false));
  }

  /**
   * Ends the process, and resolves once its whole group is gone. Rejects
   * when that cannot be told: it may then still be running.
   */
  close(): Promise<void> {
    this.shut();
    return this.done;
  }

  private shut(): void {
    if (this.closed) return;
    this.closed = true;
    this.settle?.(false);
    this.wake?.();
    this.controller.abort();
    // TERM, then KILL: nothing here is worth a graceful end.
    this.host.stop();
  }

  private forget(): void {
    if (this.directory === undefined) return;
    fs.rmSync(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }

  private async *input(): AsyncGenerator<unknown, void> {
    while (!this.closed) {
      for (let next = this.prompts.shift(); next; next = this.prompts.shift())
        yield {
          type: "user",
          message: { role: "user", content: next },
          parent_tool_use_id: null,
        };
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  private async run(options: LiveOptions, deps: LiveDeps): Promise<void> {
    let reason = "Claude Code ended";
    try {
      const query = await this.start(options, deps);
      this.query = query;
      for await (const message of query) {
        if (!isRecord(message)) continue;
        if (message.type === "system" && message.subtype === "init") {
          // It has read the history by now.
          this.forget();
          const mismatch = toolsMismatch(message.tools, options.tools);
          if (mismatch !== undefined) throw new Error(mismatch);
        }
        if (this.settle) {
          // What the turn still says until it ends is nobody's.
          if (message.type === "result")
            this.settle(
              message.terminal_reason === INTERRUPTED && this.calls.size === 0,
            );
          continue;
        }
        // An answer nobody asked for, or its end: Claude Code dealt with a
        // call itself. It now knows something Pi's history does not say.
        // Shut first: leaving the loop waits for the SDK to clean up.
        if (
          this.listener === undefined &&
          (startsAnswer(message) || message.type === "result")
        ) {
          this.shut();
          break;
        }
        this.listener?.message(message);
      }
    } catch (error) {
      reason =
        error instanceof ClaudeUnavailable
          ? `Claude Code cannot be used: ${error.reason}`
          : [errorText(error), ...this.stderr].join("\n");
    }
    this.shut();
    this.listener?.ended(reason);
    await this.host.drain();
    if (this.host.lost !== undefined) throw new Error(this.host.lost);
  }

  private async start(
    options: LiveOptions,
    deps: LiveDeps,
  ): Promise<ClaudeQuery> {
    const { executable, sdk } = await prepareClaude(
      this.host,
      this.controller.signal,
      deps.claude,
    );
    const server = await this.server(options.tools);
    const { cwd, model, thinking } = options;
    if (this.closed) throw new Error("closed before it started");
    let resume: string | undefined;
    if (options.history.length > 0) {
      const id = randomUUID();
      // Private to the user, and gone once Claude Code has read it. The
      // SDK's own `sessionStore` would copy the user's login beside it.
      this.directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-claude-"));
      resume = path.join(this.directory, `${id}.jsonl`);
      fs.writeFileSync(
        resume,
        transcript(options.history, {
          id,
          cwd,
          model,
          version: TRANSCRIPT_VERSION,
        }),
        { mode: 0o600 },
      );
    }
    return sdk.query({
      prompt: this.input(),
      options: {
        cwd,
        pathToClaudeCodeExecutable: executable,
        abortController: this.controller,
        spawnClaudeCodeProcess: (spawn: ClaudeSpawnOptions) =>
          spawnClaude(this.host, spawn).process,
        model,
        systemPrompt: options.systemPrompt,
        ...claudeThinking(thinking),
        // Pi shows thinking, which Claude Code leaves out unless asked.
        ...(thinking === "off"
          ? {}
          : { thinking: { type: "adaptive", display: "summarized" } }),
        // Nothing of Claude Code's own: no tool, setting, memory or server.
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {
          [TOOL_SERVER]: {
            type: "sdk",
            name: TOOL_SERVER,
            instance: server,
          },
        },
        allowedTools: [`mcp__${TOOL_SERVER}`],
        permissionMode: "dontAsk",
        settingsDelivery: "initialize",
        // A prompt is only ever words: no slash command, no `@file`.
        verbatimPrompts: true,
        settings: {
          autoMemoryEnabled: false,
          syncClaudeAiSkills: false,
          syncClaudeAiPlugins: false,
        },
        includePartialMessages: true,
        // Pi's session file is the only record of the conversation.
        persistSession: false,
        ...(resume === undefined ? {} : { resume }),
        env: {
          ...process.env,
          // Pi compacts; a context changed here would no longer be Pi's.
          DISABLE_COMPACT: "1",
          // An answer that does not stream would never reach Pi.
          CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
          // Answers a history that ends on tool results without a prompt.
          CLAUDE_CODE_RESUME_INTERRUPTED_TURN: options.prompt ? "0" : "1",
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(options.maxTokens),
          MAX_MCP_OUTPUT_TOKENS: String(RESULT_CHARS),
        },
      },
    });
  }

  /** Pi's tools as an MCP server whose calls wait for `answer`. */
  private async server(tools: readonly Tool[]): Promise<unknown> {
    const [{ Server }, { CallToolRequestSchema, ListToolsRequestSchema }] =
      await Promise.all([
        import("@modelcontextprotocol/sdk/server/index.js"),
        import("@modelcontextprotocol/sdk/types.js"),
      ]);
    const server = new Server(
      { name: TOOL_SERVER, version: "1" },
      { capabilities: { tools: {} } },
    );
    const names = tools.map((tool) => toolAlias(tool.name));
    const twice = tools.find((_, i) => names.indexOf(names[i] ?? "") !== i);
    if (twice)
      throw new Error(`Two of Pi's tools share the name of ${twice.name}`);
    const listed = tools.map((tool) => ({
      name: toolAlias(tool.name),
      description: tool.description,
      // Plain JSON: a TypeBox schema carries symbols.
      inputSchema: JSON.parse(JSON.stringify(tool.parameters)),
      _meta: {
        "anthropic/maxResultSizeChars": RESULT_CHARS,
        // Never held back behind Claude Code's tool search.
        "anthropic/alwaysLoad": true,
      },
    }));
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: listed,
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const id = request.params._meta?.[CALL_ID];
      if (typeof id !== "string")
        throw new Error("Claude Code named no id for the tool call");
      const ready = this.results.get(id);
      this.results.delete(id);
      return (
        ready ??
        (await new Promise<CallResult>((resolve) => {
          this.calls.set(id, resolve);
          // Given up on: Claude Code goes on without what Pi will say.
          extra.signal.addEventListener("abort", () => {
            if (this.calls.delete(id)) this.shut();
          });
        }))
      );
    });
    return server;
  }
}

/** Why the tools Claude Code reports are not exactly Pi's, if they are not. */
function toolsMismatch(
  reported: unknown,
  tools: readonly Tool[],
): string | undefined {
  const names = Array.isArray(reported) ? reported : [];
  const expected = tools.map((tool) => TOOL_PREFIX + toolAlias(tool.name));
  const missing = expected.filter((name) => !names.includes(name));
  const extra = names.filter((name) => !expected.includes(name));
  if (missing.length === 0 && extra.length === 0) return undefined;
  return `Claude Code's tools are not Pi's: ${[
    ...(missing.length > 0 ? [`missing ${missing.join(", ")}`] : []),
    ...(extra.length > 0 ? [`not Pi's ${extra.join(", ")}`] : []),
  ].join("; ")}`;
}
