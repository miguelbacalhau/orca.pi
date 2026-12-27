import {
  type AssistantMessage,
  validateToolArguments,
} from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getMarkdownTheme,
  type Theme,
  ToolExecutionComponent,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text, type TUI } from "@earendil-works/pi-tui";
import { Check } from "typebox/value";
import { fileRenderers, writesFile, writtenFile } from "../files/api.ts";
import { plainText } from "../layout/api.ts";
import { clipRows } from "../notice/api.ts";
import {
  type CallGroup,
  type CallGroups,
  ReplyCalls,
  shellRenderers,
} from "../shell/api.ts";
import { readsFile, skillReadRenderers } from "../skills/api.ts";
import { currentThought, fitThought } from "../thinking/api.ts";
import { CLAUDE_CALLS, type ClaudeCall } from "./claude-calls.ts";
import type {
  AssistantReply,
  EntryBase,
  NoticeEntry,
  ToolEntry,
  ToolResult,
  TranscriptEntry,
  UserEntry,
} from "./transcript.ts";
import { writtenJson, writtenValue } from "./written-reply.ts";

/** An entry only its owner knows how to draw, through `TranscriptViewOptions.draw`. */
export interface OwnEntry extends EntryBase {
  kind: "own";
}

type Entry = TranscriptEntry | OwnEntry;

/**
 * What a view draws: a live agent, a recording replayed into the same
 * reducer, or another conversation in the same shape (`core/conversation`).
 * `cwd` is where the session's tools resolved their paths.
 */
export interface TranscriptSource<Own extends OwnEntry = never> {
  readonly cwd: string;
  readonly transcript: { readonly entries: readonly (TranscriptEntry | Own)[] };
}

/**
 * A session's transcript drawn with pi's own chat components, so a pane
 * reads like the chat: markdown replies, thinking, and tool calls with
 * their results. The one scrolled drawing of a session: a subagent's here,
 * another Pi's in `core/conversation`, which brings its own entries. Components are made lazily, for the entries a frame
 * reaches, and each is brought up to date by replaying what moved in its
 * entry since the view last applied it.
 */
export interface TranscriptView {
  /** `height` rows, or fewer when the transcript is shorter; none is wider than `width`. */
  render(width: number, height: number, theme: Theme): string[];
  /** Scrolls by `rows`, negative up; past the bottom follows again. */
  scrollBy(rows: number): void;
  /** Anchors the view to the bottom again. */
  follow(): void;
  /** Scrolls to the first row. */
  toStart(): void;
  /** Whether new rows scroll the view; false once scrolled up. */
  readonly following: boolean;
  /** Whether the frame last drawn had a row of the entry `id`. */
  drew(id: Entry["id"]): boolean;
  setToolsExpanded(expanded: boolean): void;
  setHideThinking(hide: boolean): void;
  /** Rebuilds every component, as a theme change requires. */
  invalidate(): void;
  /** Drops every component, and with them the messages they hold. */
  dispose(): void;
}

export interface TranscriptViewOptions<Own extends OwnEntry = never> {
  /** Asks for a frame: a component finished something asynchronously. */
  requestRender(): void;
  toolsExpanded?: boolean;
  /** Collapsed by default: panes are narrow. */
  hideThinking?: boolean;
  /** Pi's `outputPad` setting. Default: 1, as Pi's. */
  outputPad?: number;
  /**
   * The user's own conversation with a Pi, not an agent's log. A streaming
   * reply is drawn whole, as the chat does, and not only the end a pane can
   * show: whoever scrolls up in it finds all of it, and stays put. Calls and
   * replies are drawn as they are: only a log turns Claude's calls into Pi's
   * rows and an answer in JSON into a written one.
   */
  chat?: boolean;
  /**
   * In a chat: whether an entry of the source's own is a message put to the
   * model. The shell calls between two of those, or two prompts, are one
   * reply's and share a row (`core/shell`), and so do its reads of files and
   * the calls of a tool that says so (`grouped`); a log keeps a row for each.
   */
  turn?(entry: Own): boolean;
  /** In a chat: whether the session still works on its last reply. */
  replying?(): boolean;
  /** How a tool draws that is none of Pi's built-in ones. */
  tool?(name: string): ToolRenderers | undefined;
  /** An entry of the source's own; undefined draws nothing. Made again for a new `rev`, theme or `expanded`. */
  draw?(entry: Own, expanded: boolean, theme: Theme): Component | undefined;
}

type ToolDefinition = ConstructorParameters<typeof ToolExecutionComponent>[4];
/** How a tool draws, without the tool. */
export type ToolRenderers = Pick<
  NonNullable<ToolDefinition>,
  "renderShell" | "renderCall" | "renderResult"
> & {
  /**
   * The results of calls that came one after the other, as the one result
   * their single row shows; undefined keeps a row for each.
   */
  join?(results: readonly ToolResult[]): ToolResult | undefined;
  /**
   * Whether a call with these arguments draws nothing unless it failed. Such
   * a call neither joins the calls around it nor parts them.
   */
  hidden?(args: unknown): boolean;
  /**
   * In a chat: the tool's calls of one reply share a row, as its shell
   * commands do. `kind` names what is counted together, several tools' calls
   * if they name the same; `counts` says which calls, by their arguments;
   * `note` what is kept of a result's `details` for the row they share; and
   * `renderers` how they draw, given where each call stands.
   */
  grouped?: {
    kind: string;
    counts(args: unknown): boolean;
    note?(details: unknown): string | undefined;
    renderers(
      groups: CallGroups,
    ): Pick<
      NonNullable<ToolDefinition>,
      "renderShell" | "renderCall" | "renderResult"
    >;
  };
};

/**
 * Pi's built-in tools, whose renderers a tool component no longer looks up
 * itself; any other tool draws with the generic renderer. No `powershell`:
 * stage agents are never allowed it.
 */
function builtinDefinitions(
  cwd: string,
  groups: CallGroups | undefined,
): Record<string, ToolDefinition> {
  return {
    read: skillReadRenderers(createReadToolDefinition(cwd), groups),
    bash: shellRenderers("bash", createBashToolDefinition(cwd), groups),
    edit: fileRenderers("edit", createEditToolDefinition(cwd), groups),
    write: fileRenderers("write", createWriteToolDefinition(cwd), groups),
    grep: fileRenderers("grep", createGrepToolDefinition(cwd)),
    find: fileRenderers("find", createFindToolDefinition(cwd)),
    ls: fileRenderers("ls", createLsToolDefinition(cwd)),
  };
}

/** The built-in tools whose calls of one reply share a row in a chat. */
const SHELL_TOOL = "bash";
const READ_TOOL = "read";

/** Pi's short row, for a call in a log that no renderer is for or can take. */
const SHORT_ROW = {} as ToolDefinition;

/** The tool Claude gives an answer through that must fit a schema. */
const ANSWER_TOOL = "StructuredOutput";

const fields = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};

/** The arguments given: some models give null for one they leave out. */
const given = (args: unknown): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(fields(args)).filter(([, arg]) => arg !== null),
  );

/** How deep a value is drawn: the renderers' recursion ends with it. */
const VALUE_DEPTH = 24;

/** Any JSON value with its texts safe to draw. */
function plainValue<T>(value: T, depth?: number): T;
function plainValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return plainText(value);
  if (typeof value !== "object" || value === null) return value;
  if (depth > VALUE_DEPTH) return "…";
  if (Array.isArray(value))
    return value.map((item) => plainValue(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      plainText(key),
      plainValue(item, depth + 1),
    ]),
  );
}

/** Whether a call ended well, with its final result. */
const succeeded = (entry: ToolEntry): boolean =>
  entry.result !== undefined &&
  !entry.partial &&
  !entry.result.isError &&
  entry.interrupted === undefined;

/** A reply that ended well and is nothing but JSON, as a written one. */
function writtenReply(reply: AssistantReply): AssistantReply | undefined {
  if (reply.stopReason !== "stop" || reply.error !== undefined)
    return undefined;
  const text = writtenJson(
    // Joined as the Pi harness joins them to read the answer.
    reply.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n"),
  );
  if (text === undefined || reply.content.some((b) => b.type === "toolCall"))
    return undefined;
  return {
    ...reply,
    content: [
      ...reply.content.filter((block) => block.type !== "text"),
      { type: "text", text },
    ],
  };
}

/** Whether an entry is a reply that only calls tools, which draws nothing. */
const silent = (entry: Entry): boolean =>
  entry.kind === "assistant" &&
  !entry.streaming &&
  entry.message.stopReason === "toolUse" &&
  entry.message.content.every(
    (block) =>
      block.type === "toolCall" ||
      !(block.type === "text" ? block.text : block.thinking).trim(),
  );

/** The least text a streaming reply is drawn from, however small the pane. */
const STREAMING_MIN_CHARS = 2048;

/** A prompt beyond either of these draws collapsed until expanded. */
const PROMPT_COLLAPSE_LINES = 6;
const PROMPT_COLLAPSE_BYTES = 2 * 1024;

/** The shell-integration marks pi puts around a chat message. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: OSC 133 is exactly ESC ] 133 ; X BEL.
const OSC133 = /\x1b\]133;[ABC]\x07/g;

/**
 * What `theme` draws with. Pi hands out one object for every theme, so its
 * identity does not tell when the user changed it.
 */
const inks = (theme: Theme) =>
  theme.fg("text", ".") +
  theme.fg("accent", ".") +
  theme.fg("muted", ".") +
  theme.fg("mdHeading", ".") +
  theme.bg("userMessageBg", ".") +
  theme.bg("toolSuccessBg", ".");

const NOTHING: Component = { render: () => [], invalidate() {} };

/** What a tool slot last told its component. */
interface ToolApplied {
  args: unknown;
  argsComplete: boolean;
  started: boolean;
  result: ToolResult | undefined;
  partial: boolean;
  interrupted: string | undefined;
}

interface Slot {
  entry: Entry;
  component: Component;
  /** The entry rev last applied to the component. */
  rev: number;
  /** Where its shell call stood among its reply's when `rows` were drawn. */
  standing?: string;
  tool?: ToolApplied;
  /** Its rows, valid for `width` at `epoch` while not dirty. */
  rows?: { width: number; epoch: number; lines: readonly string[] };
  /** A component re-laid itself out of band (an edit preview landed). */
  dirty: boolean;
  /** A tool drawn with the generic renderer, pi's own having failed. */
  generic?: boolean;
}

/** Top visible row: row `rowOffset` of the entry `entryId`. */
interface Anchor {
  entryId: number;
  rowOffset: number;
}

function kb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** `1204` as `1 204`, the way the collapsed prompt reads. */
function grouped(count: number): string {
  return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function isCollapsible(entry: UserEntry): boolean {
  return (
    entry.lines > PROMPT_COLLAPSE_LINES || entry.bytes > PROMPT_COLLAPSE_BYTES
  );
}

/**
 * A streaming reply cut to roughly its last `chars` characters of text and
 * thinking, at a paragraph break where there is one. Markdown is parsed
 * whole on every update, so drawing only what a pane can show keeps a long
 * reply's frames cheap; the settled reply is drawn whole.
 */
export function streamingTail(
  message: AssistantReply,
  chars: number,
): AssistantReply {
  let budget = chars;
  const content: AssistantReply["content"] = [];
  for (let index = message.content.length - 1; index >= 0; index--) {
    const block = message.content[index];
    if (block === undefined) continue;
    if (budget <= 0) {
      if (block.type === "toolCall") content.unshift(block);
      continue;
    }
    if (block.type === "toolCall") {
      content.unshift(block);
      continue;
    }
    const text = block.type === "text" ? block.text : block.thinking;
    if (text.length <= budget) {
      content.unshift(block);
      budget -= text.length;
      continue;
    }
    const from = text.length - budget;
    const paragraph = text.indexOf("\n\n", from);
    const cut = `…${text.slice(paragraph >= 0 && paragraph - from < budget / 2 ? paragraph : from)}`;
    content.unshift(
      block.type === "text"
        ? { ...block, text: cut }
        : { ...block, thinking: cut },
    );
    budget = 0;
  }
  return budget > 0 ? message : { ...message, content };
}

/**
 * A reply as pi's chat component takes it. The component draws the content
 * and how the reply ended; the bookkeeping pi-ai's type also asks for is
 * filled with nothing, since none of it is kept.
 */
function chatMessage(reply: AssistantReply): AssistantMessage {
  return {
    role: "assistant",
    content: reply.content,
    api: "",
    provider: "",
    model: reply.model ?? "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: reply.stopReason ?? "stop",
    ...(reply.error === undefined ? {} : { errorMessage: reply.error }),
    timestamp: 0,
  } as AssistantMessage;
}

/** A call the agent never finished, drawn as failed with what it had. */
function interruptedResult(entry: ToolEntry): ToolResult {
  return {
    content: [
      ...(entry.result?.content ?? []),
      { type: "text", text: `[interrupted — ${entry.interrupted}]` },
    ],
    ...(entry.result?.details === undefined
      ? {}
      : { details: entry.result.details }),
    isError: true,
  };
}

export function createTranscriptView<Own extends OwnEntry = never>(
  agent: TranscriptSource<Own>,
  options: TranscriptViewOptions<Own>,
): TranscriptView {
  const slots = new Map<number, Slot>();
  /**
   * A chat's calls that share a row with the others of their kind in a
   * reply, each with those of its kind, as the last walk over its entries
   * found them.
   */
  let replies: Map<string, ReplyCalls> | undefined;
  /** Whether the session worked on its last reply, as that walk found it. */
  let replying = false;
  const standingOf = (callId: string): CallGroup | undefined =>
    replies?.get(callId)?.of(callId, replying);
  const groups: CallGroups | undefined = options.chat
    ? { of: standingOf }
    : undefined;
  /** The kind a call is counted with, if any, by the entry it was asked of. */
  const kindRows = new Map<
    number,
    { entry: ToolEntry; rev: number; kind: string | undefined }
  >();
  const definitions = builtinDefinitions(agent.cwd, groups);
  /** The renderers of the caller's tools, those that group told where a call stands. */
  const custom = new Map<string, ToolRenderers | undefined>();
  function customRenderers(name: string): ToolRenderers | undefined {
    if (!custom.has(name)) {
      const given = options.tool?.(name);
      custom.set(
        name,
        given?.grouped && groups
          ? { ...given, ...given.grouped.renderers(groups) }
          : given,
      );
    }
    return custom.get(name);
  }
  const outputPad = options.outputPad ?? 1;
  let toolsExpanded = options.toolsExpanded ?? false;
  let hideThinking = options.hideThinking ?? true;
  let anchor: Anchor | undefined;
  /** The entries with a row in the frame last drawn: one that says something, no spacing alone. */
  const inFrame = new Set<Entry["id"]>();
  const worded = (rows: readonly string[]) =>
    rows.some((row) => plainText(row).trim() !== "");
  /** Moves whenever every cached row count is stale at once. */
  let epoch = 0;
  let theme: Theme | undefined;
  let themeInks = "";
  let lastWidth: number | undefined;
  let lastHeight = 0;
  let disposed = false;
  /** Set while the view itself drives components, which re-render anyway. */
  let syncing = false;

  /** What a streaming reply is drawn from: enough text to overfill the pane. */
  function drawn(message: AssistantReply, streaming: boolean) {
    if (options.chat) return chatMessage(message);
    if (!streaming) return chatMessage(writtenReply(message) ?? message);
    const chars = Math.max(
      STREAMING_MIN_CHARS,
      (lastWidth ?? 80) * Math.max(lastHeight, 1) * 2,
    );
    return chatMessage(streamingTail(message, chars));
  }

  const markdownTheme = () => getMarkdownTheme();

  /** The `TUI` a tool component is given; it only ever asks for a frame. */
  function uiFor(slot: () => Slot | undefined): TUI {
    return {
      requestRender: () => {
        const current = slot();
        if (current !== undefined) current.dirty = true;
        if (!syncing && !disposed) options.requestRender();
      },
    } as unknown as TUI;
  }

  function userComponent(entry: UserEntry): Component {
    if (isCollapsible(entry) && !toolsExpanded) {
      const summary = `▸ prompt · ${kb(entry.bytes)} · ${grouped(entry.lines)} lines`;
      return new Text(theme?.fg("muted", summary) ?? summary, 1, 0);
    }
    return new UserMessageComponent(entry.text, markdownTheme());
  }

  function noticeComponent(entry: NoticeEntry): Component {
    const color = entry.level === "error" ? "error" : "muted";
    // A notice carries the child's stderr: it is drawn, never obeyed.
    const text = plainText(entry.text)
      .split("\n")
      .map((line) => theme?.fg(color, line) ?? line)
      .join("\n");
    return new Text(text, 1, 0);
  }

  /** How Pi draws the entry's call, when it is one of Claude's in a log. */
  const claudeCall = (entry: ToolEntry): ClaudeCall | undefined =>
    options.chat || options.tool?.(entry.name) !== undefined
      ? undefined
      : CLAUDE_CALLS.get(entry.name);

  /** A call's arguments as its reply has them: the entry's own are cut to a cap. */
  function wholeArgs(entry: ToolEntry): unknown {
    const list = agent.transcript.entries;
    for (let index = list.length - 1; index >= 0; index--) {
      const other = list[index];
      if (other?.kind !== "assistant") continue;
      for (const block of other.message.content)
        if (block.type === "toolCall" && block.id === entry.callId)
          return block.arguments;
    }
    return undefined;
  }

  /** The arguments a call Pi has a renderer for is checked and drawn with. */
  const argsOf = (entry: ToolEntry) =>
    given(
      claudeCall(entry) === undefined
        ? entry.args
        : (wholeArgs(entry) ?? entry.args),
    );

  /** The answer a call gave, as a written reply, once it was taken. */
  function answer(entry: ToolEntry): AssistantReply | undefined {
    if (options.chat || entry.name !== ANSWER_TOOL) return undefined;
    if (!entry.argsComplete || !succeeded(entry)) return undefined;
    const text = writtenValue(wholeArgs(entry));
    return text === undefined
      ? undefined
      : { content: [{ type: "text", text }], stopReason: "stop" };
  }

  /** The arguments a tool's component is given. */
  function shownArgs(entry: ToolEntry, generic: boolean): unknown {
    if (options.chat) return entry.args;
    if (generic) return plainValue(entry.args);
    const args = argsOf(entry);
    return plainValue(claudeCall(entry)?.args(args, agent.cwd) ?? args);
  }

  /** The result a tool's component is given, once there is one. */
  function shownResult(
    entry: ToolEntry,
    generic: boolean,
  ): ToolResult | undefined {
    const result =
      entry.interrupted === undefined ? entry.result : interruptedResult(entry);
    if (options.chat || result === undefined) return result;
    const call = generic || result.isError ? undefined : claudeCall(entry);
    return plainValue(call?.result?.(result, argsOf(entry)) ?? result);
  }

  /**
   * Whether pi's own renderer for the tool cannot take the entry's
   * arguments: a session of another harness can call a tool by the same
   * name with arguments of another shape, and an oversized call's were
   * replaced by a note. Arguments still streaming are not judged yet.
   */
  function misfit(entry: ToolEntry): boolean {
    const definition = definitions[entry.name];
    if (options.tool?.(entry.name) !== undefined) return false;
    const call = claudeCall(entry);
    // A log's short row takes any arguments.
    if (call === undefined && definition === undefined) return !options.chat;
    if (!entry.argsComplete && entry.result === undefined) return false;
    const args = options.chat ? entry.args : argsOf(entry);
    if (call !== undefined)
      return call.needs.some((name) => typeof fields(args)[name] !== "string");
    if (definition === undefined || !("parameters" in definition)) return false;
    const { parameters } = definition;
    try {
      if (Check(parameters, args)) return false;
      // A chat's shell call or read is judged as Pi judges it before it
      // runs: it takes a number as text, and a null for what was left out.
      // Only those: their rows show such arguments as they are, another
      // tool's may not.
      if (!options.chat) return true;
      if (entry.name !== SHELL_TOOL && entry.name !== READ_TOOL) return true;
      validateToolArguments(
        { name: entry.name, description: "", parameters },
        {
          type: "toolCall",
          id: entry.callId,
          name: entry.name,
          arguments: args,
        },
      );
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Whether a log's call was over before it was first drawn as started. Told
   * of the start only then, Pi's row would time the drawing: "Took 0.0s".
   */
  const over = (entry: ToolEntry): boolean =>
    !options.chat &&
    (entry.interrupted !== undefined ||
      (entry.result !== undefined && !entry.partial));

  /**
   * A tool entry's slot. Pi's own renderer draws a tool it knows, unless
   * `generic`: then the tool draws as one pi has no renderer for.
   */
  function toolSlot(entry: ToolEntry, generic: boolean): Slot {
    let slot: Slot | undefined;
    const renderers = generic
      ? undefined
      : (customRenderers(entry.name) ??
        definitions[claudeCall(entry)?.as ?? entry.name]);
    const component = new ToolExecutionComponent(
      options.chat ? entry.name : plainText(entry.name),
      entry.callId,
      shownArgs(entry, generic),
      { showImages: false, outputPad },
      renderers ?? (options.chat ? undefined : SHORT_ROW),
      uiFor(() => slot),
      agent.cwd,
    );
    component.setExpanded(toolsExpanded);
    if (entry.started && !over(entry)) component.markExecutionStarted();
    // Never setArgsComplete() here: for an edit it reads the file to
    // preview the change, and the worktree may since have been edited
    // or deleted. A settled result carries its own diff.
    const result = shownResult(entry, generic);
    if (result !== undefined)
      component.updateResult(
        result,
        entry.interrupted === undefined && entry.partial,
      );
    slot = {
      entry,
      component,
      rev: entry.rev,
      dirty: false,
      generic,
      tool: {
        args: entry.args,
        argsComplete: entry.argsComplete,
        started: entry.started,
        result: entry.result,
        partial: entry.partial,
        interrupted: entry.interrupted,
      },
    };
    return slot;
  }

  function ownComponent(entry: Own): Component {
    if (theme === undefined) return NOTHING;
    return options.draw?.(entry, toolsExpanded, theme) ?? NOTHING;
  }

  /** The component of an entry that is made anew whenever it changes. */
  function remade(entry: Entry): Component | undefined {
    if (entry.kind === "user") return userComponent(entry);
    if (entry.kind === "notice") return noticeComponent(entry);
    if (entry.kind === "own") return ownComponent(entry as Own);
    return undefined;
  }

  /** The slot of what draws as a reply: one, or a call that gave the answer. */
  function replySlot(
    entry: Entry,
    message: AssistantReply,
    streaming: boolean,
  ): Slot {
    const component = new AssistantMessageComponent(
      undefined,
      hideThinking,
      markdownTheme(),
      // Hidden thinking draws nothing, its spacing included: what the model
      // thinks shows only while it does, below.
      "",
      outputPad,
    );
    component.updateContent(drawn(message, streaming), streaming);
    return { entry, component, rev: entry.rev, dirty: false };
  }

  /** A component for an entry the view has not drawn before. */
  function hydrate(entry: Entry): Slot {
    syncing = true;
    try {
      switch (entry.kind) {
        case "own":
          return {
            entry,
            component: ownComponent(entry as Own),
            rev: entry.rev,
            dirty: false,
          };
        case "user":
          return {
            entry,
            component: userComponent(entry),
            rev: entry.rev,
            dirty: false,
          };
        case "notice":
          return {
            entry,
            component: noticeComponent(entry),
            rev: entry.rev,
            dirty: false,
          };
        case "assistant":
          return replySlot(entry, entry.message, entry.streaming);
        case "tool": {
          const reply = answer(entry);
          if (reply !== undefined) return replySlot(entry, reply, false);
          try {
            return toolSlot(entry, misfit(entry));
          } catch {
            // Pi's renderer could not take these arguments.
            return toolSlot(entry, true);
          }
        }
      }
    } finally {
      syncing = false;
    }
  }

  /** Replays what moved in a tool entry, in the order pi's chat applies it. */
  function syncTool(
    entry: ToolEntry,
    component: ToolExecutionComponent,
    applied: ToolApplied,
    generic: boolean,
  ): void {
    if (!applied.argsComplete) {
      if (entry.args !== applied.args) {
        component.updateArgs(shownArgs(entry, generic));
        applied.args = entry.args;
      }
      if (entry.argsComplete) {
        applied.argsComplete = true;
        // Live, as pi does it, unless the result already landed: then the
        // file on disk is past the edit and the result's diff says it all.
        const settled = entry.result !== undefined && !entry.partial;
        if (!settled) component.setArgsComplete();
      }
    }
    if (entry.started && !applied.started) {
      if (!over(entry)) component.markExecutionStarted();
      applied.started = true;
    }
    if (entry.interrupted !== undefined) {
      if (applied.interrupted === undefined) {
        const result = shownResult(entry, generic);
        if (result !== undefined) component.updateResult(result);
        applied.interrupted = entry.interrupted;
        applied.result = entry.result;
        applied.partial = false;
      }
      return;
    }
    if (entry.result !== applied.result || entry.partial !== applied.partial) {
      const result = shownResult(entry, generic);
      if (result !== undefined) component.updateResult(result, entry.partial);
      applied.result = entry.result;
      applied.partial = entry.partial;
    }
  }

  /**
   * Keeps whoever had scrolled into an answer while it came in at the start
   * of it, once it is written out: its rows so far say nothing of the new ones.
   */
  function toTopOf(entry: Entry): void {
    if (anchor?.entryId === entry.id) anchor.rowOffset = 0;
  }

  /** The entry's slot, brought up to its current rev. */
  function slotFor(entry: Entry): Slot {
    let slot = slots.get(entry.id);
    if (slot === undefined) {
      slot = hydrate(entry);
      slots.set(entry.id, slot);
      return slot;
    }
    // An entry can take the place of another under its id.
    if (slot.entry === entry && slot.rev === entry.rev) return slot;
    slot.entry = entry;
    syncing = true;
    try {
      const reply = entry.kind === "tool" ? answer(entry) : undefined;
      if (reply !== undefined && slot.tool !== undefined) {
        slot = replySlot(entry, reply, false);
        slots.set(entry.id, slot);
        toTopOf(entry);
      } else if (entry.kind === "assistant") {
        const shown = drawn(entry.message, entry.streaming);
        (slot.component as AssistantMessageComponent).updateContent(
          shown,
          entry.streaming,
        );
        // Settled, and yet not its own content: it was written out.
        if (!entry.streaming && shown.content !== entry.message.content)
          toTopOf(entry);
      } else if (entry.kind === "tool" && slot.tool !== undefined) {
        if (!slot.generic && misfit(entry))
          Object.assign(slot, toolSlot(entry, true));
        else
          try {
            syncTool(
              entry,
              slot.component as ToolExecutionComponent,
              slot.tool,
              slot.generic === true,
            );
          } catch (error) {
            if (slot.generic) throw error;
            Object.assign(slot, toolSlot(entry, true));
          }
      } else slot.component = remade(entry) ?? slot.component;
    } finally {
      syncing = false;
    }
    slot.rev = entry.rev;
    slot.rows = undefined;
    return slot;
  }

  /** The slot's rows, from the generic renderer when pi's own throws. */
  function draw(slot: Slot, width: number): readonly string[] {
    try {
      return slot.component.render(width);
    } catch (error) {
      const { entry } = slot;
      if (entry.kind !== "tool" || slot.generic) throw error;
      syncing = true;
      try {
        Object.assign(slot, toolSlot(entry, true));
      } finally {
        syncing = false;
      }
      return slot.component.render(width);
    }
  }

  /** The slot's rows, none wider than `width`, drawn only when something changed. */
  function linesOf(slot: Slot, width: number): readonly string[] {
    // The rows of a call that shares one say where it stands among its reply's.
    const standing =
      replies && slot.entry.kind === "tool"
        ? JSON.stringify(standingOf(slot.entry.callId))
        : undefined;
    if (standing !== slot.standing) slot.rows = undefined;
    slot.standing = standing;
    const cached = slot.rows;
    if (
      cached !== undefined &&
      !slot.dirty &&
      cached.width === width &&
      cached.epoch === epoch
    )
      return cached.lines;
    // Pi's components let a wide character or a long link stick out of the
    // narrowest widths.
    const lines = clipRows(
      draw(slot, width).map((line) => line.replace(OSC133, "")),
      width,
    );
    slot.rows = { width, epoch, lines };
    slot.dirty = false;
    return lines;
  }

  const rowsOf = (entry: Entry, width: number): number =>
    unseen(entry) ? 0 : linesOf(slotFor(entry), width).length;

  /** Whether Pi's row of a command counts its seconds, until a final result. */
  const counts = ({ tool }: Slot): boolean =>
    tool?.started === true && (tool.result === undefined || tool.partial);

  /** Lets go of a slot. */
  function release(slot: Slot): void {
    if (counts(slot))
      (slot.component as ToolExecutionComponent).updateResult({
        content: [],
        isError: true,
      });
  }

  /**
   * Drops the slots of entries the source no longer has, and tells those that
   * count of their result, which may have come out of view.
   */
  function sweep(list: readonly Entry[]): void {
    const there = new Map(list.map((entry) => [entry.id, entry]));
    for (const [id, slot] of slots) {
      const entry = there.get(id);
      if (entry === undefined) {
        release(slot);
        slots.delete(id);
      } else if (counts(slot)) slotFor(entry);
    }
    for (const id of kindRows.keys()) if (!there.has(id)) kindRows.delete(id);
  }

  /**
   * The kind a call is counted with: those of a reply share one row, which
   * only rows that know where a call stands can draw. So not one whose
   * arguments its tool cannot take. One that still streams is counted before
   * its arguments are there, as in Pi's own chat: otherwise it is a row of
   * its own for a moment. Judged once per change of it.
   */
  function kindOf(entry: ToolEntry): string | undefined {
    if (slots.get(entry.id)?.generic === true) return undefined;
    const known = kindRows.get(entry.id);
    if (known?.entry === entry && known.rev === entry.rev) return known.kind;
    const given = options.tool?.(entry.name);
    const streams = !entry.argsComplete && entry.result === undefined;
    const has = (name: string) =>
      typeof fields(entry.args)[name] === "string" || streams;
    const kind = given
      ? given.grouped?.counts(entry.args)
        ? given.grouped.kind
        : undefined
      : misfit(entry)
        ? undefined
        : entry.name === SHELL_TOOL
          ? has("command")
            ? "shell"
            : undefined
          : entry.name === READ_TOOL
            ? readsFile(entry.name, entry.args) && has("path")
              ? "read"
              : undefined
            : writesFile(entry.name)
              ? "write"
              : undefined;
    kindRows.set(entry.id, { entry, rev: entry.rev, kind });
    return kind;
  }

  /**
   * Whether an entry draws nothing and has no rows made yet: a call that
   * another of its kind followed in its reply. A reply of hundreds of
   * commands then makes one row, not one per command to learn that each is
   * empty.
   */
  function unseen(entry: Entry): boolean {
    if (toolsExpanded || entry.kind !== "tool") return false;
    if (slots.has(entry.id)) return false;
    const standing = standingOf(entry.callId);
    return standing !== undefined && !standing.last && !standing.open;
  }

  /** Calls drawn as one, by the id of the first: `of` says which, as they were. */
  let runs = new Map<number, { of: string; entry: ToolEntry }>();
  /**
   * The entry that draws another's result, by the other's id: as it is when
   * the other is the last it draws, though calls after it may have joined too.
   */
  let drawnBy = new Map<number, ToolEntry>();

  /** The source's entries, with calls in a row that join (`ToolRenderers.join`) as one. */
  function entries(): readonly Entry[] {
    const out: Entry[] = [];
    const nextRuns: typeof runs = new Map();
    const nextDrawnBy: typeof drawnBy = new Map();
    let run: { at: number; calls: ToolEntry[] } | undefined;
    const kinds = new Map<string, ReplyCalls>();
    const members: NonNullable<typeof replies> = new Map();
    const part = () => {
      for (const calls of kinds.values()) calls.part();
    };
    for (const entry of agent.transcript.entries) {
      if (entry.kind !== "tool") {
        if (entry.kind === "user") part();
        else if (entry.kind === "own" && options.turn?.(entry as Own)) part();
        if (!silent(entry)) run = undefined;
        out.push(entry);
        continue;
      }
      const renderers = options.tool?.(entry.name);
      const kind = groups && kindOf(entry);
      if (kind !== undefined) {
        const calls = kinds.get(kind) ?? new ReplyCalls();
        kinds.set(kind, calls);
        members.set(entry.callId, calls);
        calls.call(entry.callId);
        if (
          entry.interrupted !== undefined ||
          (entry.result?.isError && !entry.partial)
        )
          calls.fail(entry.callId);
        else if (entry.result && !entry.partial) {
          calls.came(entry.callId);
          // At least that it came: an old result may have lost its details.
          calls.note(
            entry.callId,
            kind === "write"
              ? writtenFile(entry.result.details, entry.args)
              : renderers?.grouped?.note
                ? (renderers.grouped.note(entry.result.details) ?? "")
                : undefined,
          );
        }
      }
      if (
        renderers?.hidden?.(entry.args) &&
        !entry.result?.isError &&
        entry.interrupted === undefined
      ) {
        out.push(entry);
        continue;
      }
      const join = renderers?.join;
      if (!join || !succeeded(entry)) {
        run = undefined;
        out.push(entry);
        continue;
      }
      const [first] = run?.calls ?? [];
      if (run && first?.name === entry.name) {
        const calls = [...run.calls, entry];
        const of = calls.map(({ id, rev }) => `${id}:${rev}`).join();
        const known = runs.get(first.id);
        const result =
          known?.of === of
            ? known.entry.result
            : join(calls.flatMap(({ result }) => result ?? []));
        if (result) {
          // Its arguments by name: a source's entry may compute them.
          const joined =
            known?.of === of
              ? known.entry
              : { ...first, args: first.args, result };
          out[run.at] = joined;
          nextRuns.set(first.id, { of, entry: joined });
          nextDrawnBy.set(entry.id, joined);
          run.calls = calls;
          continue;
        }
      }
      run = { at: out.length, calls: [entry] };
      out.push(entry);
    }
    runs = nextRuns;
    drawnBy = nextDrawnBy;
    replies = groups && members;
    replying = groups !== undefined && (options.replying?.() ?? false);
    return out;
  }

  /** The anchor of the top row while following, for a viewport `height` tall. */
  function followAnchor(width: number, height: number): Anchor | undefined {
    const list = entries();
    let remaining = height;
    for (let index = list.length - 1; index >= 0; index--) {
      const entry = list[index];
      if (entry === undefined) continue;
      const rows = rowsOf(entry, width);
      if (rows >= remaining)
        return { entryId: entry.id, rowOffset: rows - remaining };
      remaining -= rows;
    }
    const first = list[0];
    return first === undefined
      ? undefined
      : { entryId: first.id, rowOffset: 0 };
  }

  /** Rows from `from` to the end, stopping once past `limit`. */
  function rowsBelow(from: Anchor, width: number, limit: number): number {
    const list = entries();
    const start = list.findIndex((entry) => entry.id === from.entryId);
    if (start < 0) return 0;
    let total = -from.rowOffset;
    for (let index = start; index < list.length && total <= limit; index++) {
      const entry = list[index];
      if (entry !== undefined) total += rowsOf(entry, width);
    }
    return total;
  }

  /**
   * What the agent of a log thinks right now, while its reply streams and
   * thinking is hidden. A chat has a working line of its own for it.
   */
  function thought(): string | undefined {
    if (options.chat || !hideThinking) return undefined;
    const reply = agent.transcript.entries.findLast(
      (entry) => entry.kind === "assistant",
    );
    return reply?.kind === "assistant" && reply.streaming
      ? currentThought(reply.message.content)
      : undefined;
  }

  /** The log, and on its last row the current thought, where both have room. */
  function render(width: number, height: number, frameTheme: Theme): string[] {
    const now = height > 1 && width > 1 ? thought() : undefined;
    if (disposed || now === undefined) return body(width, height, frameTheme);
    return [
      ...body(width, height - 1, frameTheme),
      frameTheme.fg("thinkingText", ` ${fitThought(now, width - 1)}`),
    ];
  }

  function body(width: number, height: number, frameTheme: Theme): string[] {
    if (disposed || width <= 0 || height <= 0) return [];
    const drawnWith = inks(frameTheme);
    const changed = theme !== undefined && themeInks !== drawnWith;
    theme = frameTheme;
    themeInks = drawnWith;
    if (changed) invalidate();
    lastWidth = width;
    lastHeight = height;
    const list = entries();
    const joined = anchor && drawnBy.get(anchor.entryId);
    const drawn = anchor && slots.get(anchor.entryId)?.rows?.lines.length;
    sweep(list);

    if (anchor !== undefined) {
      if (joined !== undefined) {
        // Its call has since joined the one before it, whose row ends as its
        // own did: as much of that as was in view keeps all below in place.
        if (drawn !== undefined)
          anchor.rowOffset += linesOf(hydrate(joined), width).length - drawn;
        anchor.rowOffset = Math.max(0, anchor.rowOffset);
        anchor.entryId = joined.id;
      }
      const start = list.findIndex((entry) => entry.id === anchor?.entryId);
      if (start < 0) anchor = undefined;
      else {
        const top = list[start];
        if (top !== undefined) {
          const rows = rowsOf(top, width);
          anchor.rowOffset = Math.max(0, Math.min(anchor.rowOffset, rows - 1));
        }
        // Nothing left to scroll to below: back to following.
        if (rowsBelow(anchor, width, height) <= height) anchor = undefined;
      }
    }

    inFrame.clear();
    if (anchor === undefined) {
      const parts: (readonly string[])[] = [];
      let count = 0;
      for (let index = list.length - 1; index >= 0; index--) {
        const entry = list[index];
        if (entry === undefined) continue;
        // Never more than a frame: a row can be tens of thousands of lines.
        const lines = unseen(entry)
          ? []
          : linesOf(slotFor(entry), width).slice(-height);
        // Many entries draw nothing: gathered from the end, turned around once.
        parts.push(lines);
        // As much of it as the frame still has room for, from its end.
        if (worded(lines.slice(count - height))) inFrame.add(entry.id);
        count += lines.length;
        if (count >= height) break;
      }
      return parts.reverse().flat().slice(-height);
    }

    const start = list.findIndex((entry) => entry.id === anchor?.entryId);
    const out: string[] = [];
    for (let index = start; index < list.length; index++) {
      const entry = list[index];
      if (entry === undefined) continue;
      const lines = unseen(entry) ? [] : linesOf(slotFor(entry), width);
      const from = index === start ? anchor.rowOffset : 0;
      const rows = lines.slice(from, from + height - out.length);
      if (worded(rows)) inFrame.add(entry.id);
      out.push(...rows);
      if (out.length >= height) break;
    }
    return out.slice(0, height);
  }

  function scrollBy(delta: number): void {
    const width = lastWidth;
    if (width === undefined || delta === 0 || disposed) return;
    const list = entries();
    let current = anchor ?? followAnchor(width, lastHeight);
    if (current === undefined) return;
    let index = list.findIndex((entry) => entry.id === current?.entryId);
    if (index < 0) return;
    let offset = current.rowOffset + Math.trunc(delta);
    while (offset < 0) {
      if (index === 0) {
        offset = 0;
        break;
      }
      index--;
      const previous = list[index];
      offset += previous === undefined ? 0 : rowsOf(previous, width);
    }
    while (true) {
      const entry = list[index];
      if (entry === undefined) break;
      const rows = rowsOf(entry, width);
      if (offset < rows || index === list.length - 1) break;
      offset -= rows;
      index++;
    }
    const entry = list[index];
    if (entry === undefined) return;
    current = { entryId: entry.id, rowOffset: offset };
    // Scrolling to (or past) the bottom resumes following.
    anchor =
      rowsBelow(current, width, lastHeight) <= lastHeight ? undefined : current;
  }

  function invalidate(): void {
    epoch++;
    syncing = true;
    try {
      for (const slot of slots.values()) {
        const made = remade(slot.entry);
        if (made !== undefined) slot.component = made;
        else slot.component.invalidate();
      }
    } finally {
      syncing = false;
    }
  }

  return {
    render,
    scrollBy,
    follow() {
      anchor = undefined;
    },
    toStart() {
      const first = entries()[0];
      if (first !== undefined && !disposed)
        anchor = { entryId: first.id, rowOffset: 0 };
    },
    get following() {
      return anchor === undefined;
    },
    drew: (id) => inFrame.has(id),
    setToolsExpanded(expanded) {
      if (expanded === toolsExpanded) return;
      toolsExpanded = expanded;
      epoch++;
      syncing = true;
      try {
        for (const slot of slots.values()) {
          if (slot.component instanceof ToolExecutionComponent)
            slot.component.setExpanded(expanded);
          else slot.component = remade(slot.entry) ?? slot.component;
        }
      } finally {
        syncing = false;
      }
    },
    setHideThinking(hide) {
      if (hide === hideThinking) return;
      hideThinking = hide;
      epoch++;
      for (const slot of slots.values()) {
        if (slot.component instanceof AssistantMessageComponent)
          slot.component.setHideThinkingBlock(hide);
      }
    },
    invalidate,
    dispose() {
      disposed = true;
      for (const slot of slots.values()) release(slot);
      slots.clear();
      kindRows.clear();
      anchor = undefined;
    },
  };
}
