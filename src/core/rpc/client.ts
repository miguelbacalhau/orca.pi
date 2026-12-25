import { StringDecoder } from "node:string_decoder";
import {
  assertProcessGroupStopped,
  descendantGroups,
  signalGroup,
} from "../execution/api.ts";
import { type Question, QuestionReader } from "../questions/api.ts";
import {
  createJsonlReader,
  createProcessHost,
  hostSystem,
} from "../subagents/api.ts";

/** One record of the protocol, as it was parsed. */
export type RpcRecord = Record<string, unknown>;

/** The longest record read, in characters: a whole conversation, images included. */
const RECORD_LIMIT = 256 * 1024 * 1024;
/** How much may wait for a child that does not read, in bytes. */
const WRITE_LIMIT = 16 * 1024 * 1024;
/** How many of the last lines of stderr are kept, and how much of each. */
const STDERR_LINES = 10;
const STDERR_CHARS = 500;

/** A dialog the child waits on. */
export interface OpenQuestion {
  /** The id of Pi's request, which `answer` takes. */
  request: string;
  method: "select" | "confirm" | "input" | "editor";
  /** What `core/questions` says of it; none for another extension's dialog. */
  question?: Question;
  /** Pi's own request: all there is to show when there is no `question`. */
  record: RpcRecord;
}

/** How a child ended. */
export interface RpcExit {
  code: number | null;
  /** `stopped`: it was asked to. `killed`: it was, and did not in time. */
  how: "stopped" | "killed" | "unexpected";
  /** The exit in one line, with the last line of stderr when the process itself chose it. */
  reason: string;
}

/** What the client reports; an error a listener throws is dropped. */
export interface RpcChildListener {
  /** Every record but the responses, in order. */
  record?(record: RpcRecord): void;
  /** The open questions changed. */
  questions?(): void;
  /** Something the child did that the protocol has no place for. */
  problem?(message: string): void;
}

export interface RpcChildOptions {
  /** The absolute path of `pi`. */
  command: string;
  /** Its arguments, `--mode rpc` among them. */
  args: string[];
  cwd: string;
  listener: RpcChildListener;
}

/** What a session says of itself, as its footer would. */
export interface RpcFacts {
  /** Undefined when none is selected. */
  model?: string;
  /** Undefined for a model that does not reason. */
  thinking?: string;
  /** `percent` is null until the first reply after a compaction. */
  context?: { percent: number | null; window: number };
  running: boolean;
  compacting: boolean;
  /** How many messages wait for the run in progress. */
  pending: number;
}

interface Pending {
  /** The slash command a prompt runs, by name. */
  slash?: string;
  resolve(data: unknown): void;
  reject(error: Error): void;
}

const text = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * One `pi --mode rpc` child and its client. It inherits this process's
 * environment and runs behind the duplex gate, so it ends when this process
 * does. No request times out: the response to a slash command comes when its
 * handler ends, which may wait for the user.
 */
export class RpcChild {
  /** Resolves once the process is gone, with its group. Never rejects. */
  readonly exited: Promise<RpcExit>;
  private readonly process: ReturnType<
    ReturnType<typeof createProcessHost>["spawn"]
  >;
  private readonly pending = new Map<string, Pending>();
  private readonly open = new Map<string, OpenQuestion>();
  private readonly stderr: string[] = [];
  /**
   * The errors of failed slash commands, by name, until their responses, which
   * report success: the command was handled. Pi names the command and not the
   * request, so of two runs of one command at once, where one fails, the first
   * to be answered is taken for it.
   */
  private readonly failures = new Map<string, string[]>();
  /** The groups a forced stop killed. */
  private killed: number[] = [];
  private ids = 0;
  private ending: RpcExit["how"] = "unexpected";
  private exit: RpcExit | undefined;

  constructor(private readonly options: RpcChildOptions) {
    const host = createProcessHost({
      cwd: options.cwd,
      system: hostSystem(),
      // A Pi ends in order by itself once its input closes.
      lasting: true,
      onStderr: (lines) => {
        this.stderr.push(...lines.map((line) => line.slice(0, STDERR_CHARS)));
        this.stderr.splice(0, this.stderr.length - STDERR_LINES);
      },
      onError: (message) => this.problem(message),
    });
    this.process = host.spawn({
      command: options.command,
      args: options.args,
      duplex: true,
    });
    const decoder = new StringDecoder("utf8");
    const questions = new QuestionReader();
    const reader = createJsonlReader({
      limit: RECORD_LIMIT,
      onSkip: (why, start) => {
        this.problem(`The session wrote a ${why} record: ${start}`);
        // Whoever waits for it would wait for good.
        const id = /^\{"id":"([^"]+)","type":"response"/.exec(start)?.[1];
        if (id) this.settle(id)?.reject(new Error(`Its response was ${why}`));
      },
    });
    const consume = (records: unknown[]) => {
      for (const record of records) {
        if (typeof record !== "object" || record === null) {
          this.problem(`The session wrote no record: ${String(record)}`);
          continue;
        }
        this.read(record as RpcRecord, questions);
      }
    };
    this.process.stdout?.on("data", (chunk: Buffer) =>
      consume(reader.feed(decoder.write(chunk))),
    );
    this.exited = this.process.closed.then(async ({ code, error }) => {
      consume([...reader.feed(decoder.end()), ...reader.flush()]);
      this.exit = { code, how: this.ending, reason: this.why(code, error) };
      for (const id of [...this.pending.keys()])
        this.settle(id)?.reject(new Error(this.exit.reason));
      if (this.open.size) {
        this.open.clear();
        this.tell(() => options.listener.questions?.());
      }
      await Promise.all([
        host.drain(),
        ...this.killed.map((pid) => assertProcessGroupStopped(pid)),
      ]).catch((error) => this.problem(text(error)));
      return this.exit;
    });
  }

  private why(code: number | null, error: string | undefined): string {
    if (error !== undefined) return error;
    if (this.ending === "stopped") return "Stopped";
    if (this.ending === "killed") return "Killed: it did not stop in time";
    if (code === null || code > 128)
      return `The session was killed${code === null ? "" : ` by signal ${code - 128}`}`;
    const last = this.stderr.at(-1);
    return `The session ended with code ${code}${last === undefined ? "" : `: ${last.trim()}`}`;
  }

  private tell(say: () => void): void {
    try {
      say();
    } catch {
      // The reader of a child's output must not end with its listener.
    }
  }
  private problem(message: string): void {
    this.tell(() => this.options.listener.problem?.(message));
  }

  private settle(id: string): Pending | undefined {
    const pending = this.pending.get(id);
    this.pending.delete(id);
    return pending;
  }

  private read(record: RpcRecord, questions: QuestionReader): void {
    const event = questions.read(record);
    if (record.type === "response") {
      this.respond(record);
      return;
    }
    if (
      record.type === "extension_error" &&
      record.event === "command" &&
      typeof record.extensionPath === "string"
    ) {
      const slash = record.extensionPath.replace(/^command:/, "");
      // One that nobody here asked for was run by an extension.
      if (this.awaits(slash))
        this.failures.set(slash, [
          ...(this.failures.get(slash) ?? []),
          String(record.error),
        ]);
    }
    if (event?.type === "asked") {
      const { type: _type, ...asked } = event;
      this.open.set(event.request, { ...asked, record });
    } else if (event) {
      for (const [request, { question }] of this.open)
        if (question?.id === event.id) this.open.delete(request);
    }
    this.tell(() => this.options.listener.record?.(record));
    if (event) this.tell(() => this.options.listener.questions?.());
  }

  private awaits(slash: string): boolean {
    return [...this.pending.values()].some((p) => p.slash === slash);
  }

  private respond(record: RpcRecord): void {
    const pending = this.settle(String(record.id));
    if (!pending) {
      // A line Pi could not parse is answered without an id.
      if (record.success === false) this.problem(String(record.error));
      return;
    }
    const { slash } = pending;
    const failed =
      slash === undefined ? undefined : this.failures.get(slash)?.shift();
    if (slash !== undefined && !this.awaits(slash)) this.failures.delete(slash);
    if (record.success !== true)
      pending.reject(new Error(String(record.error)));
    else if (failed !== undefined) pending.reject(new Error(failed));
    else pending.resolve(record.data);
  }

  /** Writes one record; throws when the child cannot take it. */
  private write(record: RpcRecord): void {
    const { stdin } = this.process;
    if (this.exit) throw new Error(this.exit.reason);
    if (!stdin || this.ending !== "unexpected")
      throw new Error("The session is stopping");
    if ((stdin.writableLength ?? 0) > WRITE_LIMIT)
      throw new Error("The session does not read what it is sent");
    stdin.write(`${JSON.stringify(record)}\n`);
  }

  /** Sends a command; resolves with its response's data, rejects with its error. */
  async request(command: RpcRecord, slash?: string): Promise<unknown> {
    const id = `r${++this.ids}`;
    return new Promise((resolve, reject) => {
      this.write({ id, ...command });
      this.pending.set(id, { slash, resolve, reject });
    });
  }

  /**
   * Sends a message of the user's; during a run it steers it, or waits for
   * its end as a `followUp`. Resolves once Pi took it, but for a slash command
   * only when its handler ended, and rejects when that failed.
   */
  async prompt(
    message: string,
    streamingBehavior: "steer" | "followUp" = "steer",
  ): Promise<"started" | "queued" | "handled"> {
    const slash = /^\/([^ ]+)/.exec(message)?.[1];
    const data = await this.request(
      { type: "prompt", message, streamingBehavior },
      slash,
    );
    return (data as { disposition: "started" | "queued" | "handled" })
      .disposition;
  }

  /**
   * Ends the current run. What was queued would go on after it, so it is taken
   * out first; resolves with it, to be put back in the input.
   */
  async abort(): Promise<{ steering: string[]; followUp: string[] }> {
    const [queued] = await Promise.all([
      this.request({ type: "clear_queue" }),
      this.request({ type: "abort" }),
    ]);
    return queued as { steering: string[]; followUp: string[] };
  }

  /** The saved conversation, or what came after the entry `since`. */
  async entries(
    since?: string,
  ): Promise<{ entries: RpcRecord[]; leafId: string | null }> {
    return (await this.request({
      type: "get_entries",
      ...(since === undefined ? {} : { since }),
    })) as { entries: RpcRecord[]; leafId: string | null };
  }

  /** Its model, its context use, and whether it is at work. */
  async facts(): Promise<RpcFacts> {
    const [state, stats] = (await Promise.all([
      this.request({ type: "get_state" }),
      this.request({ type: "get_session_stats" }),
    ])) as [
      {
        model?: { id: string; reasoning?: boolean };
        thinkingLevel: string;
        isStreaming: boolean;
        isCompacting: boolean;
        pendingMessageCount: number;
      },
      { contextUsage?: { percent: number | null; contextWindow: number } },
    ];
    const { model } = state;
    const use = stats.contextUsage;
    return {
      ...(model ? { model: model.id } : {}),
      ...(model?.reasoning ? { thinking: state.thinkingLevel } : {}),
      ...(use
        ? { context: { percent: use.percent, window: use.contextWindow } }
        : {}),
      running: state.isStreaming,
      compacting: state.isCompacting,
      pending: state.pendingMessageCount,
    };
  }

  /**
   * The dialogs the child waits on, oldest first. Pi does not say when a
   * dialog of another extension is given up: that one stays until answered.
   */
  get questions(): OpenQuestion[] {
    return [...this.open.values()];
  }

  /**
   * Answers the question of `request`: with a choice's label, yes or no, or
   * a line of text, as its method asks; undefined dismisses it. Returns false
   * when it is no longer asked. Throws on an answer it does not take.
   */
  answer(request: string, answer: string | boolean | undefined): boolean {
    const asked = this.open.get(request);
    if (!asked) return false;
    const { method, record } = asked;
    const options = method === "select" ? (record.options as string[]) : [];
    if (
      answer !== undefined &&
      (method === "confirm"
        ? typeof answer !== "boolean"
        : typeof answer !== "string" ||
          (method === "select" && !options.includes(answer)))
    )
      throw new Error(`Not an answer to this question: ${String(answer)}`);
    this.write({
      type: "extension_ui_response",
      id: request,
      ...(answer === undefined
        ? { cancelled: true }
        : method === "confirm"
          ? { confirmed: answer }
          : { value: answer }),
    });
    this.open.delete(request);
    this.tell(() => this.options.listener.questions?.());
    return true;
  }

  private async kill(): Promise<void> {
    const { pid } = this.process;
    if (!pid) return;
    let unlisted: unknown;
    const others = await descendantGroups(pid).catch((error) => {
      unlisted = error;
      return [];
    });
    // It ended meanwhile, and its pid may be another's by now.
    if (this.exit) return;
    // Its own group is still killed.
    if (unlisted !== undefined)
      this.problem(
        `Commands the session had started may still run: its processes could not be listed (${text(unlisted)})`,
      );
    this.killed = [...new Set([pid, ...others])];
    for (const group of this.killed) signalGroup(group, "SIGKILL");
  }

  /**
   * Ends the child in order, by closing its input, and kills it with all its
   * descendants when it has not ended after `deadline` ms, but for a command
   * that starts in that very instant. A child that
   * something else kills in the middle of a shell command leaves that command
   * running, as a Pi in a terminal does.
   */
  async stop(deadline: number): Promise<RpcExit> {
    if (!this.exit && this.ending === "unexpected") {
      this.ending = "stopped";
      this.process.stdin?.end();
      const timer = setTimeout(() => {
        this.ending = "killed";
        void this.kill();
      }, deadline);
      this.process.closed.then(() => clearTimeout(timer));
    }
    return this.exited;
  }
}
