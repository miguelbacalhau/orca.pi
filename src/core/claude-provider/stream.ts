/**
 * Pi's requests answered by Claude Code. The main conversation keeps one
 * live process, continued while Pi's history is the one it holds and
 * rebuilt from that history when it is not. Any other request (a compaction
 * summary, an extension's own) gets a process of its own that ends with it.
 */
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type ToolResultMessage,
  type TranscriptContext,
  type UserMessage,
} from "@earendil-works/pi-ai";
import {
  identity,
  rebuilt,
  type Shown,
  shown,
  TOOL_PREFIX,
  toolAlias,
  userContent,
} from "./history.ts";
import { LiveClaude, type LiveDeps } from "./live.ts";

/** The Pi session requests come from, read at each request. */
export interface MainSession {
  id: string | undefined;
  cwd: string;
}

/** The main conversation's process, and what it holds. */
interface Main {
  live: LiveClaude;
  /** Model, thinking level, system prompt and tools it started with. */
  setup: string;
  /** The identities of the messages it has seen, its last answer included. */
  seen: string[];
  busy: boolean;
}

interface Request {
  setup: string;
  messages: Shown[];
  identities: string[];
}

/** What a live session still has to hear to answer a request. */
interface Continuation {
  results: ToolResultMessage[];
  users: UserMessage[];
}

/**
 * What `main` has to be told to be at `request`, or undefined when its
 * conversation is another: Pi forked, compacted, or changed the setup.
 */
function continuation(main: Main, request: Request): Continuation | undefined {
  const { seen } = main;
  if (
    main.busy ||
    main.live.closed ||
    main.setup !== request.setup ||
    seen.length >= request.messages.length ||
    seen.some((known, i) => known !== request.identities[i])
  )
    return undefined;
  const last = request.messages[seen.length - 1];
  const waiting =
    last?.role === "assistant"
      ? last.content.flatMap((b) => (b.type === "toolCall" ? [b.id] : []))
      : [];
  const results: ToolResultMessage[] = [];
  const users: UserMessage[] = [];
  for (const message of request.messages.slice(seen.length)) {
    if (message.role === "toolResult") results.push(message);
    else if (message.role === "user") users.push(message);
    else return undefined;
  }
  // Each call it waits on is answered once, and nothing else is.
  if (
    results.length !== waiting.length ||
    !waiting.every((id) => results.some((r) => r.toolCallId === id))
  )
    return undefined;
  if (waiting.length === 0 && userContent([], users).length === 0)
    return undefined;
  return { results, users };
}

/** Whether `said` starts an answer of the conversation or ends its turn. */
const settles = (said: Json): boolean =>
  said.type === "result" ||
  (said.type === "stream_event" &&
    !said.parent_tool_use_id &&
    record(said.event).type === "message_start");

const ENDED = "The Pi session has ended";

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const text = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** Turns one answer's stream events into Pi's. */
function answer(
  message: AssistantMessage,
  out: AssistantMessageEventStream,
  names: ReadonlyMap<string, string>,
) {
  type Content = AssistantMessage["content"][number];
  const open = new Map<unknown, { block: Content; json: string }>();
  let started = false;
  let stop = "";
  /** Counts are totals so far: a later one replaces an earlier. */
  const usage = (said: Json): void => {
    const counts = {
      input: said.input_tokens,
      output: said.output_tokens,
      cacheRead: said.cache_read_input_tokens,
      cacheWrite: said.cache_creation_input_tokens,
    };
    for (const [key, value] of Object.entries(counts))
      if (typeof value === "number")
        message.usage[key as keyof typeof counts] = value;
  };
  return {
    /** The model's own reason for ending, once it gave one. */
    get stop() {
      return stop;
    },
    /** Takes one event; true once the message is complete. */
    take(event: Json): boolean {
      const at = open.get(event.index);
      const contentIndex = at ? message.content.indexOf(at.block) : -1;
      switch (event.type) {
        case "message_start": {
          // A request Claude Code sent again: what came of the first is void.
          message.content.length = 0;
          open.clear();
          stop = "";
          usage(record(record(event.message).usage));
          message.responseId = text(record(event.message).id);
          if (!started) out.push({ type: "start", partial: message });
          started = true;
          return false;
        }
        case "content_block_start": {
          const given = record(event.content_block);
          const index = message.content.length;
          const add = (block: Content): void => {
            message.content.push(block);
            open.set(event.index, { block, json: "" });
          };
          if (given.type === "text") {
            add({ type: "text", text: text(given.text) });
            out.push({
              type: "text_start",
              contentIndex: index,
              partial: message,
            });
          } else if (given.type === "thinking") {
            add({
              type: "thinking",
              thinking: text(given.thinking),
              thinkingSignature: text(given.signature),
            });
            out.push({
              type: "thinking_start",
              contentIndex: index,
              partial: message,
            });
          } else if (given.type === "redacted_thinking") {
            add({
              type: "thinking",
              thinking: "",
              thinkingSignature: text(given.data),
              redacted: true,
            });
            out.push({
              type: "thinking_start",
              contentIndex: index,
              partial: message,
            });
          } else if (given.type === "tool_use") {
            const name = text(given.name);
            add({
              type: "toolCall",
              id: text(given.id),
              name: names.get(name) ?? name,
              arguments: {},
            });
            out.push({
              type: "toolcall_start",
              contentIndex: index,
              partial: message,
            });
          }
          return false;
        }
        case "content_block_delta": {
          if (!at) return false;
          const { block } = at;
          const delta = record(event.delta);
          if (delta.type === "text_delta" && block.type === "text") {
            block.text += text(delta.text);
            out.push({
              type: "text_delta",
              contentIndex,
              delta: text(delta.text),
              partial: message,
            });
          } else if (block.type === "thinking") {
            if (delta.type === "signature_delta")
              block.thinkingSignature += text(delta.signature);
            else if (delta.type === "thinking_delta") {
              block.thinking += text(delta.thinking);
              out.push({
                type: "thinking_delta",
                contentIndex,
                delta: text(delta.thinking),
                partial: message,
              });
            }
          } else if (
            delta.type === "input_json_delta" &&
            block.type === "toolCall"
          ) {
            at.json += text(delta.partial_json);
            out.push({
              type: "toolcall_delta",
              contentIndex,
              delta: text(delta.partial_json),
              partial: message,
            });
          }
          return false;
        }
        case "content_block_stop": {
          if (!at) return false;
          const { block } = at;
          if (block.type === "toolCall") {
            readArguments(block, at.json);
            out.push({
              type: "toolcall_end",
              contentIndex,
              toolCall: block,
              partial: message,
            });
          } else if (block.type === "text")
            out.push({
              type: "text_end",
              contentIndex,
              content: block.text,
              partial: message,
            });
          else
            out.push({
              type: "thinking_end",
              contentIndex,
              content: block.thinking,
              partial: message,
            });
          return false;
        }
        case "message_delta":
          stop = text(record(event.delta).stop_reason);
          usage(record(event.usage));
          return false;
        case "message_stop":
          return true;
        default:
          return false;
      }
    },
  };
}

/** Sets a call's arguments from the JSON the model wrote, or says what was wrong. */
function readArguments(
  call: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
  json: string,
): void {
  if (json.trim() === "") return;
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error("not a JSON object");
    call.arguments = value as typeof call.arguments;
  } catch (error) {
    call.argumentsError = `The arguments were not a valid JSON object (${error instanceof Error ? error.message : String(error)}): ${json}`;
  }
}

/** What Claude Code said of a failure before the turn's `result`. */
interface Trouble {
  /** The SDK's own name for it. */
  kind: string;
  /** Set when the user's allowance is used up: when it resets, in seconds. */
  limit: { resetsAt: unknown } | undefined;
}

/** What a failed turn's `result` message says went wrong. */
function reported(result: Json): string {
  const errors = Array.isArray(result.errors)
    ? result.errors.filter((e) => typeof e === "string").join("; ")
    : "";
  return (
    errors ||
    text(result.result) ||
    `Claude Code ended the turn with ${text(result.subtype) || "no reason"}`
  );
}

/**
 * Why a turn failed: Claude Code's own words, and what they leave out for a
 * user of Pi. They point at Claude Code's `/login`, and Pi has another; and
 * Pi tries again on some of them, which does not help when the user's
 * allowance is used up.
 */
function explain(result: Json, { kind, limit }: Trouble): string {
  const own = reported(result);
  if (kind === "authentication_failed")
    return `Claude Code could not sign in: ${own}. Its login is in \`claude\` itself, run in a terminal, not in Pi's /login`;
  if (limit === undefined) return own;
  const { resetsAt } = limit;
  const when =
    typeof resetsAt === "number" ? `; it resets ${resetTime(resetsAt)}` : "";
  // "quota exceeded" is what keeps Pi from trying again, whatever follows.
  return `Claude usage quota exceeded${when}. Claude Code said: ${own}`;
}

/** `seconds` since the epoch as the user's own day and time. */
export const resetTime = (seconds: number): string =>
  new Date(seconds * 1000).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export function createClaudeStream(
  session: () => MainSession,
  deps: LiveDeps = {},
) {
  let main: Main | undefined;
  /** Every process not yet gone, so that the session's end waits for all. */
  const ending = new Set<Promise<void>>();
  const lives = new Set<LiveClaude>();
  let closed = false;

  function end(live: LiveClaude): void {
    lives.delete(live);
    const gone = live.close();
    ending.add(gone);
    // One that failed stays, for `close` to tell.
    gone.then(
      () => ending.delete(gone),
      () => {},
    );
  }

  function stream(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const out = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: "pending",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const { id, cwd } = session();
    const thinking = options?.reasoning ?? "off";
    const systemPrompt = getCurrentSystemPrompt(context.messages);
    const tools =
      options?.toolChoice === "none" ? [] : getCurrentTools(context.messages);
    const maxTokens = Math.min(
      options?.maxTokens ?? model.maxTokens,
      model.maxTokens,
    );
    const messages = shown(context.messages);
    const request: Request = {
      setup: JSON.stringify([
        model.id,
        thinking,
        cwd,
        systemPrompt,
        tools,
        maxTokens,
      ]),
      messages,
      identities: messages.map(identity),
    };
    // Pi gives a summary an id of its own, and asks for no caching; a
    // replay carries the session's id but must leave its state alone.
    const isMain =
      id !== undefined &&
      options?.sessionId === id &&
      options.cacheRetention !== "none" &&
      options.disableContinuation !== true &&
      main?.busy !== true;

    if (closed) {
      message.stopReason = "error";
      message.errorMessage = ENDED;
      out.push({ type: "error", reason: "error", error: message });
      out.end();
      return out;
    }

    /** A Claude Code holding exactly Pi's history, in the main one's place. */
    const rebuild = (): LiveClaude => {
      const live = new LiveClaude(
        {
          cwd,
          model: model.id,
          thinking,
          systemPrompt,
          tools,
          maxTokens,
          ...rebuilt(messages, model.id),
        },
        deps,
      );
      lives.add(live);
      if (isMain) {
        if (main) end(main.live);
        main = { live, setup: request.setup, seen: [], busy: true };
      }
      return live;
    };
    const told = isMain && main ? continuation(main, request) : undefined;
    let live = told && main ? main.live : rebuild();
    if (isMain && main) main.busy = true;

    let over = false;
    /** Whether the process has been told all of this request. */
    let delivered = told === undefined;
    const finish = (reason: StopReason, error?: string): void => {
      if (over) return;
      over = true;
      options?.signal?.removeEventListener("abort", aborted);
      live.listen(undefined);
      const { usage } = message;
      usage.totalTokens =
        usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      message.stopReason = reason;
      if (error !== undefined) message.errorMessage = error;
      if (isMain && main && (reason === "stop" || reason === "toolUse")) {
        main.busy = false;
        main.seen = [...request.identities, identity(message)];
      } else if (isMain && main && reason === "aborted") {
        // The process knows what was asked. The cut answer Pi leaves out
        // of its history stays with it: it is what the user saw of it.
        main.busy = false;
        if (delivered) {
          main.seen = request.identities;
          live.interrupt();
        }
      } else {
        if (isMain) main = undefined;
        end(live);
      }
      if (reason === "error" || reason === "aborted")
        out.push({ type: "error", reason, error: message });
      else if (reason !== "pending")
        out.push({ type: "done", reason, message });
      out.end();
    };
    const aborted = (): void => finish("aborted", "Request was aborted");

    const events = answer(
      message,
      out,
      new Map(tools.map((t) => [TOOL_PREFIX + toolAlias(t.name), t.name])),
    );
    let trouble: Trouble = { kind: "", limit: undefined };
    /** Goes on from Pi's history on another process. */
    const restart = (): void => {
      if (closed) {
        finish("error", ENDED);
        return;
      }
      live.listen(undefined);
      live = rebuild();
      trouble = { kind: "", limit: undefined };
      delivered = true;
      live.listen(listener);
    };
    const hear = (said: Json): void => {
      if (live.undelivered && settles(said)) {
        // It answered a call itself, without waiting for Pi's result:
        // what it says now is not about what Pi's history says.
        restart();
        return;
      }
      if (said.type === "result") {
        if (said.is_error === true || events.stop === "")
          finish("error", explain(said, trouble));
        else if (events.stop === "model_context_window_exceeded")
          // Pi compacts on this one and asks again.
          finish("error", "context_length_exceeded");
        else finish("stop");
        return;
      }
      if (said.type === "assistant") trouble.kind = text(said.error);
      if (said.type === "rate_limit_event") {
        const { status, resetsAt } = record(said.rate_limit_info);
        trouble.limit = status === "rejected" ? { resetsAt } : undefined;
      }
      if (said.type !== "stream_event" || said.parent_tool_use_id) return;
      const event = record(said.event);
      if (event.type === "message_start") {
        if (events.stop !== "") {
          finish("error", "Claude Code went on without Pi");
          return;
        }
      }
      if (!events.take(event)) return;
      // Any other reason to stop ends with Claude Code's `result`.
      if (events.stop === "tool_use") finish("toolUse");
      else if (events.stop === "max_tokens") finish("length");
      else if (events.stop === "refusal")
        finish("error", "Claude refused to answer");
    };
    const listener = {
      message: hear,
      ended: (reason: string) => finish("error", reason),
    };
    if (!live.settling) live.listen(listener);
    if (options?.signal?.aborted) {
      queueMicrotask(aborted);
      return out;
    }
    options?.signal?.addEventListener("abort", aborted, { once: true });
    const tell = ({ results, users }: Continuation): void => {
      delivered = true;
      live.listen(listener);
      // Words first: Claude Code then takes them in with the results.
      const words = userContent(results, users);
      if (words.length > 0) live.prompt(words);
      for (const result of results) live.answer(result);
    };
    if (told && live.settling)
      // The turn before was interrupted and is still ending; until it has,
      // what the process says is not for this request.
      void live.settling.then((ended) => {
        if (over) return;
        if (ended) tell(told);
        else restart();
      });
    else if (told) tell(told);
    return out;
  }

  return {
    stream,
    /**
     * Ends every process, for good, and resolves once all are gone. Rejects
     * when one may still be running.
     */
    async close(): Promise<void> {
      closed = true;
      main = undefined;
      for (const live of [...lives]) end(live);
      const failed = (await Promise.allSettled(ending)).flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason] : [],
      );
      if (failed.length > 0)
        throw new AggregateError(
          failed,
          `Claude Code may still be running: ${failed.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")}`,
        );
    },
  };
}
