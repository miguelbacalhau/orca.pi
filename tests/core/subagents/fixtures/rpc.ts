/**
 * A stand-in for `pi --mode rpc` behind the duplex gate: a spawned child
 * whose fd 4 takes the commands a session writes and whose stdout answers
 * each `prompt` with scripted pi events, the way the installed pi's
 * `docs/rpc.md` and `docs/json.md` describe them. No process is started.
 */
import { EventEmitter } from "node:events";
import type {
  SpawnChildOptions,
  SpawnedChild,
  SpawnFn,
} from "../../../../src/core/subagents/harness/host.ts";

/** Token counts as pi reports them on a reply, with the price it adds. */
export const piUsage = (input: number, output: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
});

/** The events of one assistant reply that says `text`. */
export function piReply(
  text: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown>[] {
  const message = {
    role: "assistant",
    content: [{ type: "text", text }],
    provider: "fake",
    model: "model",
    stopReason: "stop",
    usage: piUsage(10, 5),
    ...extra,
  };
  return [
    { type: "message_start", message: { ...message, content: [] } },
    { type: "message_end", message },
  ];
}

/** A compaction pi ran on its own, as `compaction_start`/`compaction_end` report it. */
export const piCompaction = (reason = "threshold"): object[] => [
  { type: "compaction_start", reason },
  {
    type: "compaction_end",
    reason,
    result: { summary: "…", tokensBefore: 90000, estimatedTokensAfter: 12000 },
    aborted: false,
    willRetry: false,
  },
];

/** What the child does with one prompt. */
export interface RpcTurn {
  /** The final reply's text: the turn's answer. */
  text?: string;
  /** The whole event stream of the turn, in place of one reply of `text`. */
  events?: object[];
  /** Events before the reply, such as a compaction. */
  before?: object[];
  /** Refuse the prompt with this error instead of running it. */
  refuse?: string;
  /** Exit with this status instead of settling the turn. */
  exit?: number;
  /** Never settle: the turn runs until the child is told to stop. */
  hang?: boolean;
}

/** One pipe end: what was written to it, and whether it was ended. */
class Pipe extends EventEmitter {
  writes: string[] = [];
  ended = false;
  destroyed = false;
  constructor(private readonly onWrite?: (data: string) => void) {
    super();
  }
  write(data: string | Uint8Array): boolean {
    const text = typeof data === "string" ? data : Buffer.from(data).toString();
    this.writes.push(text);
    this.onWrite?.(text);
    return true;
  }
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.emit("ended");
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

export class RpcChild implements SpawnedChild {
  pid: number | undefined;
  /** The gate's permit and lifeline. */
  stdin = new Pipe();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  /** The protocol pipe: the command's stdin. */
  protocol: Pipe;
  stdio: unknown[];
  /** Every command the session wrote, parsed, in order. */
  commands: Record<string, unknown>[] = [];
  signals: string[] = [];
  closed = false;
  private readonly events = new EventEmitter();
  private buffer = "";
  private turn = 0;

  constructor(
    readonly command: string,
    readonly args: string[],
    readonly options: SpawnChildOptions,
    private readonly answer: (
      prompt: string,
      turn: number,
      child: RpcChild,
    ) => RpcTurn | Promise<RpcTurn>,
    pid: number,
  ) {
    this.pid = pid;
    this.protocol = new Pipe((data) => this.read(data));
    // EOF on its stdin is pi's orderly shutdown.
    this.protocol.on("ended", () => this.exit(0));
    this.stdio = [this.stdin, this.stdout, this.stderr, null, this.protocol];
    queueMicrotask(() => this.events.emit("spawn"));
  }

  on(event: string, listener: (...args: never[]) => void): unknown {
    this.events.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal ?? "SIGTERM");
    this.exit(signal === "SIGKILL" ? 137 : 143);
    return true;
  }

  /** Writes records to stdout, one line each. */
  emit(...records: object[]): void {
    if (this.closed) return;
    this.stdout.emit(
      "data",
      Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join("")),
    );
  }

  exit(code: number | null): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => {
      this.events.emit("exit", code);
      this.events.emit("close", code);
    });
  }

  private read(data: string): void {
    this.buffer += data;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      const command = JSON.parse(line) as Record<string, unknown>;
      this.commands.push(command);
      if (command.type === "prompt") void this.prompt(command);
      else if (command.type === "abort")
        this.emit(
          ...piReply("", { stopReason: "aborted" }),
          { type: "agent_end", messages: [], willRetry: false },
          { type: "agent_settled", aborted: true },
          { type: "response", command: "abort", success: true },
        );
    }
  }

  private async prompt(command: Record<string, unknown>): Promise<void> {
    this.turn += 1;
    const said = await this.answer(String(command.message), this.turn, this);
    const response = { id: command.id, type: "response", command: "prompt" };
    if (said.refuse !== undefined) {
      this.emit({ ...response, success: false, error: said.refuse });
      return;
    }
    this.emit(
      { ...response, success: true, data: { disposition: "started" } },
      { type: "agent_start" },
      { type: "turn_start" },
    );
    if (said.exit !== undefined) {
      this.exit(said.exit);
      return;
    }
    if (said.hang) return;
    this.emit(
      ...(said.before ?? []),
      ...(said.events ?? [
        ...piReply(said.text ?? ""),
        { type: "agent_end", messages: [], willRetry: false },
        { type: "agent_settled", aborted: false },
      ]),
    );
  }
}

/**
 * A `spawn` that starts an `RpcChild` per launch, each answering its prompts
 * with `answer`. `children` holds them in spawn order.
 */
export function rpcSpawn(
  answer: (
    prompt: string,
    turn: number,
    child: RpcChild,
  ) => RpcTurn | Promise<RpcTurn>,
): { spawn: SpawnFn; children: RpcChild[] } {
  const children: RpcChild[] = [];
  return {
    children,
    spawn: (command, args, options) => {
      const child = new RpcChild(
        command,
        args,
        options,
        answer,
        7000 + children.length,
      );
      children.push(child);
      return child;
    },
  };
}
