/** Pi messages, and a scripted Agent SDK that talks to the provider's MCP server. */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AssistantMessage,
  Message,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ClaudeSdk, HostSystem } from "../../../src/core/subagents/api.ts";

export const user = (text: string): UserMessage => ({
  role: "user",
  content: text,
  timestamp: 0,
});

export const toolResult = (
  toolCallId: string,
  text: string,
): ToolResultMessage => ({
  role: "toolResult",
  toolCallId,
  toolName: "read",
  content: [{ type: "text", text }],
  isError: false,
  timestamp: 0,
});

export const assistant = (
  content: AssistantMessage["content"],
  extra: Partial<AssistantMessage> = {},
): Message => ({
  role: "assistant",
  content,
  api: "claude-code",
  provider: "claude-code",
  model: "claude-haiku-5-5",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: content.some((block) => block.type === "toolCall")
    ? "toolUse"
    : "stop",
  timestamp: 0,
  ...extra,
});

/** One scripted Claude Code: what it was started with and what it was told. */
export interface Session {
  options: Record<string, unknown>;
  /** The `--resume` file's entries, read as Claude Code would at its start. */
  resumed: Array<{ message: { role: string; content: unknown } }> | undefined;
  prompts: unknown[];
  /** Pi's tools as the MCP server lists them. */
  listed: Array<{ name: string; _meta?: Record<string, unknown> }>;
  interrupts: number;
  /** What an interrupt does; by default the turn ends as Claude Code's does. */
  onInterrupt: () => void;
  /** Whether the MCP server answered. */
  connected: boolean;
  /** Holds up the end of the SDK's stream, once its reader leaves. */
  leaving: Promise<void> | undefined;
  /** Says `message` on the SDK's stream. */
  say(message: unknown): void;
  /** One stream event of the conversation. */
  event(event: Record<string, unknown>): void;
  /** A whole text answer, its `result` included. */
  text(text: string): void;
  /** An answer that calls tools: through MCP too unless `call` is false. */
  tools(
    calls: Array<{ id: string; name: string; input?: unknown }>,
    call?: boolean,
  ): Promise<unknown>[];
  /** One MCP call, as Claude Code makes it once it gets to it. */
  call(id: string, name: string, signal?: AbortSignal): Promise<unknown>;
  /** Ends the stream, by an error when given one. */
  end(error?: Error): void;
  aborted(): boolean;
}

export const result = (extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "",
  ...extra,
});

/** How Claude Code ends a turn it was interrupted in. */
const INTERRUPTED = result({
  subtype: "error_during_execution",
  is_error: true,
  terminal_reason: "aborted_streaming",
});

/** An SDK whose every query is a `Session` in `sessions`, driven by the test. */
export function scriptedSdk(
  options: { tools?: string[]; spawn?: boolean } = {},
) {
  const sessions: Session[] = [];
  const sdk: ClaudeSdk = {
    query({ prompt, options: given }) {
      const queue: unknown[] = [];
      let wake: (() => void) | undefined;
      let ended: { error?: Error } | undefined;
      const poke = () => wake?.();
      const listed: Session["listed"] = [];
      const file = given.resume as string | undefined;
      const servers = given.mcpServers as Record<
        string,
        { instance: { connect(transport: unknown): Promise<void> } }
      >;
      const client = new Client({ name: "claude", version: "1" });
      const connected = (async () => {
        const [here, there] = InMemoryTransport.createLinkedPair();
        await servers.pi?.instance.connect(there);
        await client.connect(here);
        const { tools } = await client.listTools();
        listed.push(...tools);
        return tools.map((t) => t.name);
      })();
      const controller = given.abortController as AbortController;
      const session: Session = {
        options: given,
        resumed: file
          ? fs
              .readFileSync(file, "utf8")
              .trimEnd()
              .split("\n")
              .map((line) => JSON.parse(line))
          : undefined,
        prompts: [],
        listed,
        interrupts: 0,
        onInterrupt: () => session.say(INTERRUPTED),
        connected: false,
        leaving: undefined,
        say(message) {
          queue.push(message);
          poke();
        },
        event: (event) => session.say({ type: "stream_event", event }),
        text(text) {
          begin();
          block(0, { type: "text", text: "" }, { type: "text_delta", text });
          stop("end_turn");
          session.say(result({ result: text }));
        },
        tools(calls, call = true) {
          begin();
          calls.forEach(({ id, name, input }, i) => {
            block(
              i,
              { type: "tool_use", id, name: `mcp__pi__${name}`, input: {} },
              {
                type: "input_json_delta",
                partial_json: JSON.stringify(input ?? {}),
              },
            );
          });
          stop("tool_use");
          return call
            ? calls.map(({ id, name }) => session.call(id, name))
            : [];
        },
        call: (id, name, signal) =>
          client.callTool(
            { name, arguments: {}, _meta: { "claudecode/toolUseId": id } },
            undefined,
            { signal },
          ),
        end(error) {
          ended = error ? { error } : {};
          poke();
        },
        aborted: () => controller.signal.aborted,
      };
      const begin = () =>
        session.event({
          type: "message_start",
          message: {
            id: "msg_1",
            usage: {
              input_tokens: 2,
              cache_read_input_tokens: 30,
              cache_creation_input_tokens: 4,
            },
          },
        });
      const block = (index: number, content_block: unknown, delta: unknown) => {
        session.event({ type: "content_block_start", index, content_block });
        session.event({ type: "content_block_delta", index, delta });
        session.event({ type: "content_block_stop", index });
      };
      const stop = (stop_reason: string) => {
        session.event({
          type: "message_delta",
          delta: { stop_reason },
          usage: { output_tokens: 5 },
        });
        session.event({ type: "message_stop" });
      };
      sessions.push(session);
      if (options.spawn)
        (given.spawnClaudeCodeProcess as (spawn: unknown) => unknown)({
          command: given.pathToClaudeCodeExecutable,
          args: [],
          cwd: given.cwd,
          env: {},
          signal: new AbortController().signal,
        });
      controller.signal.addEventListener("abort", poke);
      void (async () => {
        for await (const message of prompt)
          session.prompts.push(
            (message as { message: { content: unknown } }).message.content,
          );
      })();
      async function* messages() {
        const listed = await connected;
        session.connected = true;
        yield {
          type: "system",
          subtype: "init",
          tools: options.tools ?? listed.map((name) => `mcp__pi__${name}`),
        };
        try {
          for (;;) {
            for (let next = queue.shift(); next; next = queue.shift())
              yield next;
            if (controller.signal.aborted) throw new Error("aborted");
            if (ended?.error) throw ended.error;
            if (ended) return;
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        } finally {
          await session.leaving;
        }
      }
      return Object.assign(messages(), {
        interrupt: async () => {
          session.interrupts += 1;
          session.onInterrupt();
        },
        initializationResult: async () => ({}),
      });
    },
  };
  return { sdk, sessions };
}

/** An operating system whose processes go only when the test says so. */
export function heldSystem() {
  const children: Array<{ signals: string[]; exit(): void }> = [];
  const stopped = { answer: async (): Promise<void> => {} };
  const system: HostSystem = {
    gated: false,
    spawn() {
      const events = new EventEmitter();
      const child = { signals: [] as string[], exit: () => {} };
      child.exit = () => {
        events.emit("exit", 0);
        events.emit("close", 0);
      };
      children.push(child);
      const pipe = {
        write: () => true,
        end: () => {},
        destroy: () => {},
        on: () => {},
      };
      queueMicrotask(() => events.emit("spawn"));
      return Object.assign(events, {
        pid: 1,
        stdin: pipe,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: () => true,
        index: children.length - 1,
      }) as unknown as ReturnType<HostSystem["spawn"]>;
    },
    signal(child, signal) {
      children[(child as unknown as { index: number }).index]?.signals.push(
        signal,
      );
      return true;
    },
    reap: () => {},
    stopped: () => stopped.answer(),
  };
  return { system, children, stopped };
}

/** A `PATH` with an executable `claude` on it, in a directory of its own. */
export function claudeOnPath(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-provider-test-")),
  );
  fs.writeFileSync(path.join(dir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  return { dir, env: { PATH: dir } };
}
