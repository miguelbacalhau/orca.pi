import { parseStreamingJson } from "@earendil-works/pi-ai";
import {
  buildContextEntries,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../notice/api.ts";
import type { RpcFacts, RpcRecord } from "../rpc/api.ts";
import type {
  OwnEntry,
  ToolResult,
  TranscriptEntry,
} from "../subagents/api.ts";
import { currentThought } from "../thinking/api.ts";
import {
  clean,
  type Json,
  keepBlocks,
  keepText,
  keepValue,
  list,
  OUTPUT_CAP,
  object,
} from "./retain.ts";

/**
 * The conversation of another Pi, as its chat would show it: a model of what
 * is saved, filled in with what its events say and no entry holds yet. It
 * knows nothing of drawing (`view.ts`), nor of who runs that Pi.
 *
 * The saved entries are the record: what one shows is made from it alone. A
 * message that was heard shows until a response has it, which the order in
 * which Pi writes makes simple:
 *
 * - Pi saves a message in the instant it sends its `message_end`, before it
 *   reads another request. So whatever was heard before a request was sent is
 *   in its response, and goes.
 * - One heard while the request was under way goes if an entry looks like it.
 *   That is a guess: a wrong one costs a row that is gone until the next
 *   response, which every `message_end` asks for.
 */

/** Whoever has the session: its saved entries, and what else it is asked. */
export interface ConversationSource {
  /** Every entry, or those after `since`; rejects when it knows no `since`. */
  entries(
    since?: string,
  ): Promise<{ entries: RpcRecord[]; leafId: string | null }>;
  /** Its `pending` counts the messages that wait for the run. */
  facts(): Promise<RpcFacts>;
}

/** What one entry of the conversation shows, but for replies and tool calls. */
export type Shown =
  | { type: "user"; text: string }
  | {
      type: "custom";
      message: {
        role: "custom";
        customType: string;
        content: { type: "text"; text: string }[];
        display: true;
        details: unknown;
        timestamp: number;
      };
    }
  | {
      type: "entry";
      entry: {
        type: "custom";
        id: string;
        parentId: null;
        timestamp: string;
        customType: string;
        data: unknown;
      };
    }
  | {
      type: "bash";
      command: string;
      output: string;
      exitCode: number | undefined;
      cancelled: boolean;
      truncated: boolean;
      fullOutputPath: string | undefined;
      excluded: boolean;
    }
  /**
   * A message put to the model that shows nothing: one without text, or one
   * an extension hides. It is kept for where it is: a reply begins after it.
   */
  | { type: "turn" }
  | { type: "compaction"; summary: string; tokensBefore: number }
  | { type: "branch"; summary: string }
  /** Said by the session and saved nowhere, as Pi's own chat says it. */
  | { type: "note"; level: "info" | "warning" | "error"; text: string };

/** What is put to the model: the reply after it is another one. */
export const TURNS: ReadonlySet<Shown["type"]> = new Set([
  "user",
  "custom",
  "turn",
  "compaction",
  "branch",
]);

export interface OwnItem extends OwnEntry {
  shown: Shown;
}
export type Item = TranscriptEntry | OwnItem;
type ReplyItem = Extract<TranscriptEntry, { kind: "assistant" }>;
type Reply = ReplyItem["message"];
type Block = Reply["content"][number];

/** What the session does now. */
export type Activity =
  /**
   * `doing`: the tools that run, or what the model writes, when known.
   * `thought`: what it last thought in this reply, on one line.
   */
  | { kind: "working"; doing?: string; thought?: string }
  | { kind: "compacting" }
  | { kind: "retrying"; attempt: number; of: number; until: number };

/** The texts and results kept in all, in characters: about 16 MB. */
const BUDGET = 16 * 1024 * 1024;
/** The size from which a call or its result is let go of, past the budget. */
const SHED = 4096;
/** Notes kept. */
const NOTES = 100;

/** A tool call; arguments that stream are parsed when they are drawn. */
class ToolItem {
  readonly kind = "tool";
  rev = 0;
  started = false;
  result: ToolResult | undefined;
  partial = false;
  interrupted: string | undefined;
  readonly argsComplete: boolean;
  private json = "";

  constructor(
    public id: number,
    readonly callId: string,
    readonly name: string,
    /** Undefined while they stream. */
    private parsed?: unknown,
  ) {
    this.argsComplete = parsed !== undefined;
  }

  get args(): unknown {
    this.parsed ??= keepValue(parseStreamingJson(this.json));
    return this.parsed;
  }
  stream(delta: string): void {
    this.json += delta;
    this.parsed = undefined;
    this.rev++;
  }
  /** Keeps no more than the start of the arguments. */
  shed(): void {
    this.parsed = keepValue(this.args, SHED / 4);
    this.rev++;
  }
  /** Where the call stands; only a change moves `rev`. */
  stand(now: {
    started?: boolean;
    result?: ToolResult;
    partial?: boolean;
    interrupted?: string;
  }): void {
    const { started = this.started, partial = false, result } = now;
    if (
      this.started === started &&
      this.result === result &&
      this.partial === partial &&
      this.interrupted === now.interrupted
    )
      return;
    this.started = started;
    this.result = result;
    this.partial = partial;
    this.interrupted = now.interrupted;
    this.rev++;
  }
}

/** One message or entry, with the rows it makes: none when it is not shown. */
interface Kept {
  items: Item[];
  /** Of a tool's result, which shows in the row of its call. */
  result?: { callId: string; value: ToolResult };
  /** Why the calls of a reply never ran. */
  failure?: ToolResult;
  /** How much it holds, once that was asked. */
  size?: number;
  /** Whether its call or result was let go of. */
  shed?: boolean;
}

/** An entry's place in the session's tree. */
interface Node {
  id: string;
  type: string;
  parentId: string | null;
  firstKeptEntryId?: unknown;
  message?: { role: unknown };
  kept: Kept;
}

/** A reply that streams. */
interface Streaming {
  kept: Kept;
  item: ReplyItem;
  /** By their place in the reply: whoever came in the middle lacks the first ones. */
  blocks: Map<number, Block>;
}

/** A call that runs, until its result is a message. */
interface Execution {
  name: string;
  result?: ToolResult;
  over: boolean;
}

/** One attached session, and where the reading of it stands. */
interface Link {
  source: ConversationSource;
  /** The last entry read. */
  since?: string;
  /** Whether the first response came. */
  read?: boolean;
  /** Whether that was asked for in vain, which only `attach` does again. */
  unreadable?: boolean;
  wanted: boolean;
  loop?: Promise<void>;
}

/** What a message and its entry have in common, and few others share. */
const keyOf = (message: Json): string =>
  JSON.stringify(
    message.role === "custom"
      ? [message.role, message.customType, message.display]
      : [message.role, message.timestamp, message.toolCallId],
  );

/** Gives the rows of `kept` the ids of those they take the place of. */
function replace(old: Kept, kept: Kept): void {
  for (const [index, item] of kept.items.entries()) {
    const before = old.items[index];
    if (before?.kind !== item.kind) continue;
    if (
      before instanceof ToolItem &&
      item instanceof ToolItem &&
      (before.callId !== item.callId || before.name !== item.name)
    )
      continue;
    item.id = before.id;
  }
}

const number = (value: unknown, otherwise = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : otherwise;

const failed = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

/** A tool's result, or what it reported so far. */
function resultOf(
  tool: string,
  raw: unknown,
  isError: boolean,
  durationMs?: unknown,
): ToolResult {
  const { content, details } = object(raw);
  return {
    content: keepBlocks(content, OUTPUT_CAP, tool === "bash" ? "tail" : "head"),
    ...(details === undefined ? {} : { details: keepValue(details) }),
    isError,
    ...(typeof durationMs === "number" ? { durationMs } : {}),
  };
}

const STOPS = new Set(["stop", "length", "toolUse", "error", "aborted"]);

/** How much `kept` holds, in characters. */
const sizeOf = ({ result, items }: Kept): number =>
  JSON.stringify([
    result?.value,
    items.map((item) =>
      item instanceof ToolItem
        ? item.args
        : item.kind === "own"
          ? item.shown
          : item,
    ),
  ]).length;

export class Conversation {
  /** The rows, in order. A new list whenever one comes, goes or moves. */
  items: readonly Item[] = [];
  /**
   * The messages that wait for the run in progress. Undefined until the
   * session tells of them: then `facts` has their number.
   */
  queue: { steering: string[]; followUp: string[] } | undefined;
  /** The session's model and context use, as it last said. */
  facts: RpcFacts | undefined;
  /** Why the conversation could not be read, until it can. */
  problem: string | undefined;

  private link: Link | undefined;
  private ids = 0;
  /** Every entry read, in the session's order. */
  private nodes = new Map<string, Node>();
  private leaf: string | null = null;
  /** The current branch, as Pi's chat has it. */
  private saved: Kept[] = [];
  /** What was heard and is not among the entries yet. */
  private live: { key: string; kept: Kept }[] = [];
  private streaming: Streaming | undefined;
  private readonly executions = new Map<string, Execution>();
  /** `after`: the id of the row it came after, when there was one. */
  private notes: { after: number | undefined; item: OwnItem }[] = [];
  /** The last note that nothing takes the place of. */
  private lasting: OwnItem | undefined;
  /** Undefined until the session said. */
  private running: boolean | undefined;
  /** The last row as the session began to work: what is there is over, until more comes. */
  private before: Item | undefined;
  /** Undefined until the session said. */
  private compacting: boolean | undefined;
  private retry: Extract<Activity, { kind: "retrying" }> | undefined;

  constructor(
    private readonly options: {
      /** Where the session runs: its tools' paths are relative to it. */
      cwd: string;
      /** Something changed; may come many times a frame. */
      onChange(): void;
    },
  ) {}

  get cwd(): string {
    return this.options.cwd;
  }

  /**
   * Reads the conversation of `source`, from now on kept up to date by every
   * record of it that `read` is handed: none may be left out between. For a
   * session that was opened again, and after a gap in its records, attach
   * again: what is saved stays as it is on screen. Resolves once it was read,
   * or `problem` says why not.
   */
  attach(source: ConversationSource): Promise<void> {
    this.link = { source, wanted: false };
    this.live = [];
    this.streaming = undefined;
    this.running = undefined;
    this.queue = undefined;
    this.rest();
    this.arrange();
    return this.refresh();
  }

  /**
   * The session is gone, for `reason`. What it had shown stays; what it was
   * doing is over.
   */
  end(reason?: string): void {
    if (!this.link) return;
    this.link = undefined;
    if (this.streaming) {
      this.streaming.item.streaming = false;
      this.streaming.item.rev++;
    }
    this.running = false;
    this.queue = { steering: [], followUp: [] };
    this.rest();
    this.arrange();
    if (reason !== undefined) this.note("error", reason);
    this.options.onChange();
  }

  /** Drops what the session was doing. */
  private rest(): void {
    this.executions.clear();
    this.compacting = undefined;
    this.retry = undefined;
    this.problem = undefined;
  }

  /** What the session does; undefined when it waits for its user, or is gone. */
  get activity(): Activity | undefined {
    if (this.retry) return this.retry;
    if (this.compacting) return { kind: "compacting" };
    if (!this.running) return undefined;
    const tools = [...this.executions.values()]
      .filter((run) => !run.over)
      .map((run) => run.name);
    const block = this.streaming?.item.message.content.at(-1);
    const doing =
      tools.length > 0
        ? [...new Set(tools)].join(", ")
        : block?.type === "thinking"
          ? "thinking"
          : block?.type === "toolCall"
            ? block.name
            : undefined;
    const thought = () => this.thought();
    return {
      kind: "working",
      ...(doing === undefined ? {} : { doing }),
      // Read from the reply only when somebody shows it.
      get thought() {
        return thought();
      },
    };
  }

  /** Whether the session works on its last reply; undefined until it said whether it runs. */
  get replying(): boolean | undefined {
    return this.running && this.items.at(-1) !== this.before;
  }

  /** The last thought of the reply that goes on: none of one before it. */
  private thought(): string | undefined {
    for (let index = this.items.length - 1; index >= 0; index--) {
      const item = this.items[index];
      if (item?.kind === "assistant") {
        // A reply that failed is tried again: its thought is not the new one's.
        const { stopReason } = item.message;
        if (stopReason === "error" || stopReason === "aborted")
          return undefined;
        const thought = currentThought(item.message.content);
        if (thought !== undefined) return thought;
      } else if (item?.kind === "own" && TURNS.has(item.shown.type))
        return undefined;
    }
    return undefined;
  }

  // The record.

  /**
   * Reads what was saved since, and the facts. It happens by itself with
   * every record that tells of a new entry; Pi tells of none when a `bash`
   * request ends.
   */
  refresh(): Promise<void> {
    const { link } = this;
    if (!link) return Promise.resolve();
    link.wanted = true;
    link.loop ??= this.follow(link);
    return link.loop;
  }

  private async follow(link: Link): Promise<void> {
    // The records that came together make one request.
    await undefined;
    while (link.wanted && this.link === link) {
      link.wanted = false;
      await Promise.all([this.readEntries(link), this.readFacts(link)]);
    }
    link.loop = undefined;
  }

  private async readEntries(link: Link): Promise<void> {
    if (link.unreadable) return;
    const heard = new Set(this.live);
    try {
      const got = await link.source.entries(link.since);
      if (this.link !== link) return;
      this.take(link, got);
      this.live = this.live.filter((message) => !heard.has(message));
      this.problem = undefined;
      this.arrange();
    } catch (error) {
      if (this.link !== link) return;
      link.unreadable = !link.read;
      this.problem = clean(errorMessage(error));
    }
    this.options.onChange();
  }

  private async readFacts(link: Link): Promise<void> {
    try {
      const facts = await link.source.facts();
      if (this.link !== link) return;
      this.facts = facts;
      // Whatever was heard meanwhile is newer.
      this.compacting ??= facts.compacting;
      if (this.running === undefined) {
        this.running = facts.running;
        this.arrange();
      }
      this.options.onChange();
    } catch {
      // Its entries say why; the last facts stay.
    }
  }

  private take(
    link: Link,
    got: Awaited<ReturnType<ConversationSource["entries"]>>,
  ): void {
    const first = !link.read;
    link.read = true;
    const before = this.nodes;
    if (first) this.nodes = new Map();
    for (const raw of list(got.entries)) {
      const entry = object(raw);
      const { id, type, parentId } = entry;
      if (typeof id !== "string" || typeof type !== "string") continue;
      if (this.nodes.has(id)) continue;
      link.since = id;
      this.nodes.set(id, {
        id,
        type,
        // A parent comes first: a branch always ends.
        parentId:
          typeof parentId === "string" && this.nodes.has(parentId)
            ? parentId
            : null,
        firstKeptEntryId: entry.firstKeptEntryId,
        message: { role: object(entry.message).role },
        kept: before.get(id)?.kept ?? this.keepSaved(entry),
      });
    }
    this.leaf = typeof got.leafId === "string" ? got.leafId : null;
    this.saved = this.branch();
    if (!first) return;
    // What was said before anything was read comes after all that is saved.
    const last = this.saved.findLast((kept) => kept.items.length > 0);
    for (const note of this.notes) note.after ??= last?.items.at(-1)?.id;
  }

  /** What `entry` shows, in the place of the heard message that looks like it. */
  private keepSaved(entry: Json): Kept {
    const kept = this.keepEntry(entry);
    const message =
      entry.type === "message"
        ? object(entry.message)
        : entry.type === "custom_message"
          ? { ...entry, role: "custom" }
          : undefined;
    const key = message && keyOf(message);
    const index = this.live.findIndex((heard) => heard.key === key);
    if (index >= 0)
      for (const heard of this.live.splice(index, 1)) replace(heard.kept, kept);
    return kept;
  }

  /**
   * The current branch as Pi's chat has it: from the first message the last
   * compaction kept, with that compaction in its place in time.
   */
  private branch(): Kept[] {
    if (this.leaf === null) return [];
    const nodes = this.nodes;
    const context = buildContextEntries(
      [...nodes.values()] as unknown as SessionEntry[],
      this.leaf,
      nodes as unknown as Map<string, SessionEntry>,
    ) as unknown as Node[];
    const [first] = context;
    if (first?.type === "compaction" && context.length > 1) {
      let since = 0;
      let at = nodes.get(this.leaf);
      while (at && at !== first) {
        since++;
        at = at.parentId === null ? undefined : nodes.get(at.parentId);
      }
      context.shift();
      context.splice(context.length - since, 0, first);
    }
    return context.map(({ kept }) => kept);
  }

  /** Lets go of the oldest calls' contents once all of it is too much. */
  private shed(): void {
    let left = BUDGET;
    const all = [
      ...[...this.nodes.values()].map(({ kept }) => kept),
      ...this.live.map(({ kept }) => kept),
    ];
    for (const kept of all.reverse()) {
      kept.size ??= sizeOf(kept);
      if (left <= 0 && kept.size > SHED && !kept.shed) {
        const { result } = kept;
        if (result)
          result.value = {
            ...failed(
              `[${Math.round(kept.size / 1024)} KB of output not kept here]`,
            ),
            isError: result.value.isError,
          };
        for (const item of kept.items)
          if (item instanceof ToolItem) item.shed();
        kept.size = sizeOf(kept);
        kept.shed = true;
      }
      left -= kept.size;
    }
  }

  // What entries and messages show.

  private own(shown: Shown): OwnItem {
    return { id: ++this.ids, rev: 0, kind: "own", shown };
  }

  private keepEntry(entry: Json): Kept {
    const nothing: Kept = { items: [] };
    switch (entry.type) {
      case "message":
        return this.keepMessage(object(entry.message));
      case "custom_message":
        return this.keepMessage({ ...entry, role: "custom" });
      case "custom":
        return {
          ...nothing,
          items: [
            this.own({
              type: "entry",
              entry: {
                type: "custom",
                id: String(entry.id),
                parentId: null,
                timestamp: keepText(entry.timestamp, 64),
                customType: keepText(entry.customType, 256),
                data: keepValue(entry.data),
              },
            }),
          ],
        };
      case "compaction":
        return {
          ...nothing,
          items: [
            this.own({
              type: "compaction",
              summary: keepText(entry.summary),
              tokensBefore: number(entry.tokensBefore),
            }),
          ],
        };
      case "branch_summary":
        return entry.summary
          ? {
              ...nothing,
              items: [
                this.own({ type: "branch", summary: keepText(entry.summary) }),
              ],
            }
          : nothing;
      default:
        return nothing;
    }
  }

  private keepMessage(message: Json): Kept {
    const kept: Kept = { items: [] };
    switch (message.role) {
      case "user": {
        const text = list(
          typeof message.content === "string"
            ? [{ type: "text", text: message.content }]
            : message.content,
        )
          .map(object)
          .filter((block) => block.type === "text")
          .map((block) => keepText(block.text))
          .join("");
        kept.items = [
          this.own(text ? { type: "user", text } : { type: "turn" }),
        ];
        break;
      }
      case "assistant":
        return this.keepReply(message);
      case "toolResult":
        kept.result = {
          callId: String(message.toolCallId),
          value: resultOf(
            String(message.toolName),
            message,
            message.isError === true,
            message.durationMs,
          ),
        };
        break;
      case "custom":
        kept.items = [
          this.own(
            message.display === true
              ? {
                  type: "custom",
                  message: {
                    role: "custom",
                    customType: keepText(message.customType, 256),
                    content: keepBlocks(message.content, OUTPUT_CAP),
                    display: true,
                    details: keepValue(message.details),
                    timestamp: number(message.timestamp),
                  },
                }
              : { type: "turn" },
          ),
        ];
        break;
      case "bashExecution":
        kept.items = [
          this.own({
            type: "bash",
            command: keepText(message.command),
            output: keepText(message.output, OUTPUT_CAP, "tail"),
            exitCode:
              typeof message.exitCode === "number"
                ? message.exitCode
                : undefined,
            cancelled: message.cancelled === true,
            truncated: message.truncated === true,
            fullOutputPath: keepText(message.fullOutputPath) || undefined,
            excluded: message.excludeFromContext === true,
          }),
        ];
        break;
    }
    return kept;
  }

  /** One block of a reply; undefined for a kind that is not known. */
  private keepBlock(raw: unknown): Block | undefined {
    const block = object(raw);
    if (block.type === "text")
      return { type: "text", text: keepText(block.text) };
    if (block.type === "thinking")
      return { type: "thinking", thinking: keepText(block.thinking) };
    if (block.type === "toolCall")
      return {
        type: "toolCall",
        id: String(block.id),
        name: keepText(block.name, 256),
        // The call's own row has them.
        arguments: {},
      };
    return undefined;
  }

  private keepReply(message: Json): Kept {
    const { stopReason } = message;
    const error = keepText(message.errorMessage, OUTPUT_CAP);
    const blocks = list(message.content);
    const reply: Reply = {
      content: blocks.flatMap((block) => this.keepBlock(block) ?? []),
      ...(STOPS.has(stopReason as string)
        ? { stopReason: stopReason as Reply["stopReason"] }
        : {}),
      ...(error ? { error } : {}),
    };
    const calls = blocks.flatMap((raw) => {
      const call = this.keepBlock(raw);
      if (call?.type !== "toolCall") return [];
      const args = object(keepValue(object(raw).arguments));
      return [new ToolItem(++this.ids, call.id, call.name, args)];
    });
    return {
      items: [this.reply(reply, false), ...calls],
      ...(stopReason === "aborted"
        ? { failure: failed("Operation aborted") }
        : stopReason === "error"
          ? { failure: failed(error || "Error") }
          : {}),
    };
  }

  private reply(message: Reply, streaming: boolean): ReplyItem {
    return { id: ++this.ids, rev: 0, kind: "assistant", message, streaming };
  }

  // The rows.

  /** Puts everything known in order, and every call beside its result. */
  private arrange(): void {
    this.shed();
    const items: Item[] = [];
    const notes = Map.groupBy(this.notes, (note) => note.after);
    const noted = (after: number | undefined) => {
      for (const note of notes.get(after) ?? []) items.push(note.item);
    };
    /** The calls of the last reply that have no result yet. */
    let open = new Map<string, ToolItem>();
    const cut = () => {
      for (const call of open.values())
        call.stand({ interrupted: "it never got to a result" });
    };
    noted(undefined);
    for (const { items: rows, result, failure } of [
      ...this.saved,
      ...this.live.map(({ kept }) => kept),
      ...(this.streaming ? [this.streaming.kept] : []),
    ]) {
      const [head] = rows;
      // Whatever comes next, the model goes on only once it has its results.
      if (
        head?.kind === "assistant" ||
        (head?.kind === "own" && TURNS.has(head.shown.type))
      ) {
        cut();
        open = new Map();
      }
      for (const item of rows) {
        items.push(item);
        noted(item.id);
        if (!(item instanceof ToolItem)) continue;
        if (failure) item.stand({ result: failure });
        else open.set(item.callId, item);
      }
      if (!result) continue;
      open.get(result.callId)?.stand({ started: true, result: result.value });
      open.delete(result.callId);
    }
    for (const [callId, { result, over }] of this.executions) {
      open.get(callId)?.stand({ started: true, result, partial: !over });
      open.delete(callId);
    }
    this.items = items;
    if (this.replying === false) cut();
    else for (const call of open.values()) call.stand({});

    const there = new Set(items);
    this.notes = this.notes.filter(({ item }) => there.has(item));
  }

  /** Shows a line of the client's own, after what is there. */
  say(level: "info" | "warning" | "error", text: string, lasts = false): void {
    this.note(level, text, lasts);
    this.options.onChange();
  }

  /** `lasts`: a status that follows does not take its place, nor it another's. */
  private note(
    level: "info" | "warning" | "error",
    text: string,
    lasts = false,
  ): void {
    const said = keepText(text, OUTPUT_CAP);
    const last = this.items.at(-1);
    if (
      !lasts &&
      last !== this.lasting &&
      level === "info" &&
      last?.kind === "own" &&
      last.shown.type === "note" &&
      last.shown.level === "info"
    ) {
      // As in Pi's chat, where a status takes the place of the one before.
      last.shown.text = said;
      last.rev++;
      return;
    }
    const notes = new Set<Item>(this.notes.map(({ item }) => item));
    this.notes.push({
      after: this.items.findLast((item) => !notes.has(item))?.id,
      item: this.own({ type: "note", level, text: said }),
    });
    if (lasts) this.lasting = this.notes.at(-1)?.item;
    this.notes.splice(0, this.notes.length - NOTES);
    this.arrange();
  }

  // The events.

  /**
   * Takes one record of the session's output, in order. Those it does not
   * know, and those of an open question, change nothing.
   */
  read(record: RpcRecord): void {
    if (this.link && this.hear(record)) this.options.onChange();
  }

  private hear(record: RpcRecord): boolean {
    switch (record.type) {
      case "agent_start":
        this.running = true;
        this.before = this.items.at(-1);
        this.retry = undefined;
        return true;
      case "turn_end":
      case "entry_appended":
      case "thinking_level_changed":
      case "session_info_changed":
        void this.refresh();
        return false;
      case "agent_settled":
        this.streaming = undefined;
        this.executions.clear();
        this.running = false;
        this.retry = undefined;
        this.arrange();
        void this.refresh();
        return true;
      case "message_start":
        if (object(record.message).role !== "assistant") return false;
        this.stream();
        return true;
      case "message_update":
        return this.streamed(object(record.assistantMessageEvent));
      case "message_end":
        this.ended(object(record.message));
        return true;
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        return this.executed(record);
      case "queue_update": {
        const texts = (value: unknown) =>
          list(value).map((text) => keepText(text, 1024));
        this.queue = {
          steering: texts(record.steering),
          followUp: texts(record.followUp),
        };
        return true;
      }
      case "compaction_start":
        this.compacting = true;
        return true;
      case "compaction_end":
        this.compacting = false;
        this.retry = undefined;
        if (record.aborted === true)
          if (record.reason === "manual")
            this.note("error", "Compaction cancelled");
          else this.note("info", "Auto-compaction cancelled");
        else if (typeof record.errorMessage === "string")
          this.note("error", record.errorMessage);
        void this.refresh();
        return true;
      case "summarization_retry_scheduled":
        this.note("error", keepText(record.errorMessage) || "Unknown error");
        this.retries(record);
        return true;
      case "auto_retry_start":
        this.retries(record);
        return true;
      case "summarization_retry_attempt_start":
      case "summarization_retry_finished":
        this.retry = undefined;
        return true;
      case "auto_retry_end":
        this.retry = undefined;
        if (record.success === false)
          this.note(
            "error",
            `Retry failed after ${number(record.attempt)} attempts: ${keepText(record.finalError) || "Unknown error"}`,
          );
        return true;
      case "extension_error":
        this.note(
          "error",
          `Extension "${keepText(record.extensionPath, 1024)}" error: ${keepText(record.error)}`,
        );
        return true;
      case "extension_ui_request":
        return this.requested(record);
      default:
        return false;
    }
  }

  private retries(record: RpcRecord): void {
    this.retry = {
      kind: "retrying",
      attempt: number(record.attempt),
      of: number(record.maxAttempts),
      until: Date.now() + number(record.delayMs),
    };
  }

  private requested(record: RpcRecord): boolean {
    if (record.method === "notify") {
      const { notifyType: type } = record;
      this.note(
        type === "warning" || type === "error" ? type : "info",
        keepText(record.message),
      );
      return true;
    }
    return false;
  }

  private stream(): Streaming {
    const item = this.reply({ content: [] }, true);
    this.streaming = { kept: { items: [item] }, item, blocks: new Map() };
    this.arrange();
    return this.streaming;
  }

  /** What a delta adds to the reply; its end says all of it again. */
  private streamed(event: Json): boolean {
    const { type, contentIndex: index } = event;
    if (typeof type !== "string" || typeof index !== "number") return false;
    // Whoever attached in the middle of a reply did not hear it start.
    const { blocks, item, kept } = this.streaming ?? this.stream();
    const set = (block: Block) => {
      blocks.set(index, block);
      item.message.content = [...blocks.values()];
    };
    const block = blocks.get(index);
    const delta = typeof event.delta === "string" ? clean(event.delta) : "";
    switch (type) {
      case "text_start":
        set({ type: "text", text: "" });
        break;
      case "thinking_start":
        set({ type: "thinking", thinking: "" });
        break;
      case "text_delta":
        if (block?.type === "text") block.text += delta;
        else set({ type: "text", text: `…${delta}` });
        break;
      case "thinking_delta":
        if (block?.type === "thinking") block.thinking += delta;
        else set({ type: "thinking", thinking: `…${delta}` });
        break;
      case "thinking_end":
        // Some providers give the thinking whole only here.
        // Also where its start was missed, by a room that began to read since.
        if (typeof event.content !== "string") return false;
        if (block?.type === "thinking")
          block.thinking = keepText(event.content);
        else set({ type: "thinking", thinking: keepText(event.content) });
        break;
      case "toolcall_start": {
        const id = String(event.id);
        const name = keepText(event.toolName, 256);
        set({ type: "toolCall", id, name, arguments: {} });
        kept.items.push(new ToolItem(++this.ids, id, name));
        this.arrange();
        break;
      }
      case "toolcall_delta":
        for (const call of kept.items)
          if (
            call instanceof ToolItem &&
            block?.type === "toolCall" &&
            call.callId === block.id
          )
            call.stream(delta);
        break;
      default:
        return false;
    }
    item.rev++;
    return true;
  }

  private ended(message: Json): void {
    const kept = this.keepMessage(message);
    if (message.role === "assistant" && this.streaming) {
      replace(this.streaming.kept, kept);
      this.streaming = undefined;
    }
    if (kept.result) this.executions.delete(kept.result.callId);
    this.live.push({ key: keyOf(message), kept });
    this.arrange();
    void this.refresh();
  }

  private executed(record: RpcRecord): boolean {
    // A call a tool made shows in that tool's row, if at all.
    if (record.parentToolCallId) return false;
    const name = keepText(record.toolName, 256);
    const over = record.type === "tool_execution_end";
    const said = over ? record.result : record.partialResult;
    this.executions.set(String(record.toolCallId), {
      name,
      over,
      ...(said === undefined
        ? {}
        : {
            result: resultOf(
              name,
              said,
              record.isError === true,
              record.durationMs,
            ),
          }),
    });
    this.arrange();
    return true;
  }
}
