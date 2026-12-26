import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  CURSOR_MARKER,
  fuzzyFilter,
  matchesKey,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { beginQuit } from "../execution/api.ts";
import { errorMessage } from "../notice/api.ts";
import {
  type CustomModeColor,
  type Ink,
  ONE_DARK,
  paint,
  themeColor,
} from "../theme/api.ts";
import { tell } from "./pick.ts";
import { commandByName, modalRegistry } from "./registry.ts";
import {
  currentRoom,
  giveBack,
  leaveRoom,
  quitPi,
  type Target,
} from "./room.ts";
import { pastedLine, pasteOf } from "./router.ts";
import type {
  CommandDefinition,
  ModeContext,
  ModeDefinition,
  ModeMenu,
  VerbTable,
} from "./types.ts";

/** True for a single in-band printable char (space through ~, plus non-ASCII). */
function isPrintable(data: string): boolean {
  if (data.length !== 1) return false;
  const code = data.charCodeAt(0);
  return code >= 32 && code !== 127;
}

/** Report either failure path of a fire-and-forget dispatch as a notification. */
function reportFailure(mode: ModeContext, error: unknown): void {
  tell(mode.ctx, errorMessage(error), "error");
}

/** Whether `typed` is pi's bash line rather than a command line. */
function isBashLine(typed: string): boolean {
  return typed.startsWith("!");
}

/**
 * The color of a recognized command or verb token on the command line: blue,
 * else pi's accent. Private to this module, which is the only place that
 * draws it.
 */
const COMMAND_COLOR: CustomModeColor = {
  hue: ONE_DARK.blue,
  fallback: "accent",
};

/**
 * The line the provider is shown for `typed`. A command line goes as `/` +
 * `typed`. A bash line goes as the text after its `!`, with no `/` in front,
 * so the provider's command branch can never answer for it.
 */
function providerLine(typed: string): string {
  return isBashLine(typed) ? typed.slice(1) : `/${typed}`;
}

/** The inverse of `providerLine`, for a line the provider completed. */
function typedLine(line: string, bash: boolean): string {
  return bash ? `!${line}` : line.slice(1);
}

/**
 * Whether `text` ends in an `@` token, by the rule pi's completer uses
 * (`extractAtPrefix`): an unclosed `@"…` at a token boundary, or a last token
 * that starts with `@`.
 */
function endsInMention(text: string): boolean {
  return /(?:^|[ \t"'=])@(?:"[^"]*|[^ \t"'=]*)$/.test(text);
}

/**
 * Ask pi's provider what it offers for `query` with the cursor at the end.
 * Its command branch does no I/O, so for a command name this settles in a
 * microtask; files and argument completions may take as long as they need.
 */
function askProvider(
  provider: AutocompleteProvider,
  query: string,
  signal: AbortSignal,
): Promise<AutocompleteSuggestions | null> {
  const line = providerLine(query);
  return provider.getSuggestions([line], 0, line.length, { signal });
}

/**
 * Pop to normal, then parse `name[ args]` and dispatch. In order: an empty
 * line just pops; a `!` line is pi's bash line and goes to pi verbatim, so
 * `:!!cmd` keeps its excluded-from-context meaning; a name in the command-line registry
 * runs from there, shadowing any pi command of the same name (the seeded
 * `/quit` and `/abort` rely on this); any other name is validated against pi's
 * autocomplete provider — the only source that lists builtins — and sent to
 * pi as `/name args` when it lists the name exactly. In a room
 * (`room.ts`) such a line is the room's, and a registry command that does not
 * heed rooms is refused. Dispatch is
 * fire-and-forget: an async command keeps running, and
 * either failure path surfaces as an error notification rather than an
 * unhandled rejection.
 */
function executeLine(buffer: string, mode: ModeContext): void {
  const line = buffer.trim();
  // Checking the line takes its time, and the user may be elsewhere by then.
  const pressed = mode.target;
  const room = currentRoom();
  const space = line.indexOf(" ");
  const name = space === -1 ? line : line.slice(0, space);
  const args = space === -1 ? "" : line.slice(space + 1).trim();
  const slash = args === "" ? `/${name}` : `/${name} ${args}`;
  // What was typed with words and the room refused goes back to its input,
  // as a refused line of that does: here, for whatever hands the line on.
  const worded = line.startsWith("!") || args !== "";
  const target: Target =
    room && worded
      ? {
          deliver: (text, how, toHub) =>
            pressed.deliver(text, how, toHub).then((taken) => {
              if (!taken) giveBack(room, text);
              return taken;
            }),
        }
      : pressed;
  // First, so what the line opens stays open.
  mode.switchTo("normal");
  if (line === "" || line === "!") return;

  if (line.startsWith("!")) {
    void target.deliver(line);
    return;
  }

  const command = commandByName(name);
  if (command !== undefined) {
    if (room && !command.inRoom) {
      mode.ctx.ui.notify(
        `/${name} works in the hub only: esc goes there`,
        "warning",
      );
      return;
    }
    try {
      // Promise.resolve adopts any thenable, including promises from another
      // realm that `instanceof Promise` would miss and leave unhandled.
      Promise.resolve(command.execute(args, mode.ctx, target)).catch(
        (error: unknown) => {
          reportFailure(mode, error);
        },
      );
    } catch (error) {
      reportFailure(mode, error);
    }
    return;
  }
  if (room) {
    // It knows its own commands, and says why it takes no other.
    void target.deliver(slash);
    return;
  }

  const unknown = () => {
    tell(mode.ctx, `unknown command: /${name}`, "error");
  };
  const provider = mode.autocomplete;
  if (provider === undefined) {
    unknown();
    return;
  }
  askProvider(provider, name, new AbortController().signal).then(
    (result) => {
      if (result?.items.some((item) => item.value === name) === true) {
        void target.deliver(slash);
      } else {
        unknown();
      }
    },
    (error: unknown) => {
      reportFailure(mode, error);
    },
  );
}

/**
 * Grapheme segmenter, mirroring how pi-tui measures width: clipping walks whole
 * clusters so a base char and its combining marks are kept or dropped together.
 */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Keep the rightmost part of `text` that fits `width` visible columns. A wide
 * cluster straddling the boundary is dropped whole, leaving the line one column
 * short rather than half a glyph or an orphaned combining mark.
 */
function clipToTail(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  const clusters = Array.from(
    graphemes.segment(text),
    (piece) => piece.segment,
  );
  const tail: string[] = [];
  let used = 0;
  for (let i = clusters.length - 1; i >= 0; i--) {
    const cluster = clusters[i] as string;
    const clusterWidth = visibleWidth(cluster);
    if (used + clusterWidth > width) break;
    tail.unshift(cluster);
    used += clusterWidth;
  }
  // A cluster that occupies no column of its own would attach to whatever the
  // terminal drew before it, so the tail never starts with one.
  while (tail.length > 0 && visibleWidth(tail[0] as string) === 0) tail.shift();
  return tail.join("");
}

/** A `[start, end)` range of character offsets in the displayed line. */
interface Span {
  start: number;
  end: number;
}

/**
 * A token of the displayed line, with its span, cut by the dispatcher's
 * rules so a highlight never disagrees with Enter: the line's leading and
 * trailing Unicode whitespace is ignored (`executeLine` trims), the name
 * token ends at the first ASCII space (`executeLine` and pi's provider
 * split there), and the words after it are maximal runs of non-whitespace
 * (`defineCommand`'s `words()` splits them on `/\s+/`).
 */
interface Token extends Span {
  word: string;
}

/**
 * Every token of `line`, left to right: the name first, then the words
 * after it; none for a blank line. Offsets are into `line` itself,
 * untrimmed, so a highlight lands where the character was typed.
 */
function tokensOf(line: string): Token[] {
  // What `String.prototype.trim` strips: `\s` is the same character set.
  const start = /^\s*/.exec(line)?.[0].length ?? 0;
  const stop = line.length - (/\s*$/.exec(line)?.[0].length ?? 0);
  if (start >= stop) return [];
  // The name ends at the first ASCII space of the trimmed line; any other
  // whitespace inside it is part of the name, as `executeLine` sees it.
  const space = line.indexOf(" ", start);
  const nameEnd = space === -1 || space >= stop ? stop : space;
  const out: Token[] = [
    { word: line.slice(start, nameEnd), start, end: nameEnd },
  ];
  for (const match of line.slice(nameEnd, stop).matchAll(/\S+/g)) {
    const from = nameEnd + match.index;
    out.push({ word: match[0], start: from, end: from + match[0].length });
  }
  return out;
}

/**
 * The spans of the verb tokens `table` recognizes among `args`, the tokens
 * after the command name (R4): the first of them, or the second when the
 * table says the first is a leading argument (`/git pr #123 show`'s `#123`),
 * and after a verb that is a command of its own, that one's verb by its
 * table (`under`). None when there is no argument, since the predicate is
 * never asked about no word, or when the candidate is not one of the
 * table's names.
 */
function verbSpans(
  table: VerbTable | undefined,
  args: readonly Token[],
): Span[] {
  const [lead] = args;
  if (table === undefined || lead === undefined) return [];
  const i = table.leadingArgument?.(lead.word) === true ? 1 : 0;
  const candidate = args[i];
  if (candidate === undefined || !table.names.includes(candidate.word)) {
    return [];
  }
  const under = table.under;
  return [
    { start: candidate.start, end: candidate.end },
    ...(under !== undefined && Object.hasOwn(under, candidate.word)
      ? verbSpans(under[candidate.word], args.slice(i + 1))
      : []),
  ];
}

/**
 * Draw `tail`, the clipped suffix of a displayed line that starts `offset`
 * characters into it: each recognized span, intersected with the tail, in
 * `command`; every maximal run of the rest — whitespace included — in `text`.
 * Nothing is emitted for an empty run, so an empty tail draws nothing.
 * `spans` are ascending and non-overlapping.
 */
function styleTail(
  tail: string,
  spans: readonly Span[],
  offset: number,
  theme: Theme,
  command: Ink,
): string {
  let out = "";
  let from = 0;
  const plain = (to: number) => {
    if (to > from) out += theme.fg("text", tail.slice(from, to));
    from = to;
  };
  for (const span of spans) {
    const start = Math.max(0, span.start - offset);
    const end = Math.min(tail.length, span.end - offset);
    if (end <= start) continue;
    plain(start);
    out += paint(theme, command, tail.slice(start, end));
    from = end;
  }
  plain(tail.length);
  return out;
}

/** The command-line registry as completion items, in registration order. */
function registryItems(): AutocompleteItem[] {
  return [...modalRegistry().commands.values()]
    .filter((command) =>
      currentRoom() ? command.inRoom : command.inRoom !== "only",
    )
    .map((command) => ({
      value: command.name,
      label: command.name,
      ...(command.description !== undefined && {
        description: command.description,
      }),
    }));
}

/** What the provider last answered, merged with the command-line registry. */
interface Suggestions {
  items: AutocompleteItem[];
  /** The provider's prefix, which `applyCompletion` needs for an argument. */
  prefix: string;
  /**
   * Whether the rows answer a naming request — a non-bash line without a
   * space, whose every row is a command name — rather than an argument or
   * `@` file request. Rows outlive the request that produced them, so what
   * it asked for is recorded here, not inferred from the current `typed`.
   */
  naming: boolean;
}

const NO_SUGGESTIONS: Suggestions = { items: [], prefix: "", naming: false };

/** Whether the suggestions are the provider's `@` file matches. */
function areFiles(suggestions: Suggestions): boolean {
  return suggestions.items.length > 0 && suggestions.prefix.startsWith("@");
}

/** What sets one line mode apart from another: its identity and fixed prefix. */
interface LineModeSpec {
  name: string;
  entryKey: string;
  color: ModeDefinition["color"];
  /**
   * Leading text every line starts with and backspace cannot delete; it is
   * never drawn, the mode box standing in for it. Empty for the command line,
   * which `/` opens and whose lines are typed without it.
   */
  prefix: string;
}

/**
 * The command-line command line. Buffer state lives in the returned instance's closure,
 * so each created mode is independent, and `onEnter` clears it — re-entering
 * after a cancel always starts from an empty line. Esc is not handled here: the
 * editor pops to normal before a mode ever sees it.
 *
 * Two strings matter: `typed`, what the user has entered, and the displayed
 * line, which is `typed` with the selected suggestion applied. Every change to
 * `typed` asks pi's provider for `/` + `typed` and merges the command-line registry in
 * front (fuzzy-filtered by the same function, registry names shadowing pi's,
 * and only while no argument has been started). A `!` line is pi's bash line
 * and asks only while its last token is an `@` file reference. The rows and
 * the selection are published through `menu()` for the editor to float above
 * the input.
 *
 * `@` files differ from every other suggestion in how they are picked: pi
 * sorts them by score, so the first is preselected and Tab accepts it —
 * continuing into a directory — rather than cycling. A command argument keeps
 * the `@` pi's completion produces, as pi's own editor would have sent it; a
 * bash line drops it, bash having no equivalent of pi's `@` stripping.
 *
 * `render` returns one content line — the displayed line + the cursor
 * cell — drawn inside the editor's own chrome, an input-box look-alike. The
 * real editor buffer is never touched: nothing here reads or writes the
 * editor's text, so a draft survives the whole cmd round-trip and simply
 * reappears when the surface stops being drawn. On the command line a first
 * token naming a registry command, or a pi command the provider has confirmed
 * for it (and keeps while that token stands), or a name row previewed by the
 * selection, is drawn in `COMMAND_COLOR`, as is the one verb token a
 * registry command's verb table recognizes after it; the rest in `text`; the
 * shell line and a `!` line are drawn unstyled.
 */
export function createCmdMode(): ModeDefinition {
  return createLineMode({
    name: "cmd",
    entryKey: "/",
    // Red, else pi's error red.
    color: { hue: ONE_DARK.red, fallback: "error" },
    prefix: "",
  });
}

/**
 * The `!` shell line: cmd mode's line with a hidden `!` in front, so every
 * line it runs is pi's bash line — `ls` runs `!ls`, and `!ls` keeps pi's
 * excluded-from-context `!!ls`. Only `@` file references are suggested.
 */
export function createShellMode(): ModeDefinition {
  return createLineMode({
    name: "sh",
    entryKey: "!",
    // Yellow, else pi's warning yellow: pi's `bashMode` is green, normal
    // mode's color.
    color: { hue: ONE_DARK.yellow, fallback: "warning" },
    prefix: "!",
  });
}

function createLineMode(spec: LineModeSpec): ModeDefinition {
  const { prefix } = spec;
  let typed = prefix;
  let suggestions = NO_SUGGESTIONS;
  let selected = -1;
  /**
   * Whether the user moved the selection. A preselected file that was never
   * moved to is dropped by an edit rather than folded into `typed`.
   */
  let moved = false;
  /** The context of the last keypress, for `render`, which is handed none. */
  let host: ModeContext | undefined;
  /** Provider of the pending request, so a newer `typed` can abort it. */
  let pending: AbortController | undefined;
  /** Bumped per request; a response carrying an older id is dropped. */
  let requestId = 0;
  /**
   * The pi command name confirmed for the current first token (R2): set when a
   * naming request's answer lists `typed` exactly, or when a previewed name
   * row is committed into `typed`; cleared when the first token changes. A
   * registry name never needs it — R1 reads the registry directly.
   */
  let confirmedName: string | undefined;

  const cancelRequest = () => {
    requestId++;
    pending?.abort();
    pending = undefined;
  };

  const publish = (next: Suggestions) => {
    suggestions = next;
    selected = areFiles(next) ? 0 : -1;
    moved = false;
  };

  /**
   * Refresh the suggestions for `typed`. Without a provider the registry is
   * all there is and lands synchronously, inside the caller's own render
   * request. With one, the rows on screen stay until its answer lands and
   * requests a render of its own: pi-tui draws the keystroke's frame on
   * `process.nextTick`, ahead of the microtask the answer arrives in, so any
   * interim list — the registry alone, often empty — would be drawn for one
   * frame and replaced on the next, a visible flicker on every keystroke.
   */
  const request = (mode: ModeContext) => {
    cancelRequest();
    // A confirmation is for one first token; it survives a request whose
    // first token is still that name, whatever the provider answers for
    // the arguments, and goes when the token changes.
    const [head] = tokensOf(typed);
    if (head?.word !== confirmedName) confirmedName = undefined;
    const id = requestId;
    const query = typed;
    const bash = isBashLine(query);
    if (bash && !endsInMention(query.slice(1))) {
      publish(NO_SUGGESTIONS);
      return;
    }
    const naming = !bash && !query.includes(" ");
    const registry = naming
      ? fuzzyFilter(registryItems(), query, (item) => item.value)
      : [];
    const provider = mode.autocomplete;
    if (provider === undefined) {
      publish({ items: registry, prefix: `/${query}`, naming });
      return;
    }
    selected = -1;
    moved = false;
    const controller = new AbortController();
    pending = controller;
    const settle = (answer: AutocompleteSuggestions | null) => {
      if (id !== requestId) return;
      pending = undefined;
      // The same exact-value test `executeLine` validates a pi name with:
      // the provider listed `typed` itself, not a fuzzy match for it.
      if (
        naming &&
        answer?.items.some((item) => item.value === query) === true
      ) {
        confirmedName = query;
      }
      // The provider answers an `@` token before anything else. Where a
      // command name is being typed a file would be applied as the name, and
      // a bash line takes nothing but files.
      const files = answer?.prefix.startsWith("@") === true;
      const result = (naming && files) || (bash && !files) ? null : answer;
      const names = new Set(registry.map((item) => item.value));
      const theirs = (result?.items ?? []).filter(
        (item) => !names.has(item.value),
      );
      publish({
        items: [...registry, ...theirs],
        prefix: result?.prefix ?? `/${query}`,
        naming,
      });
      mode.requestRender();
    };
    askProvider(provider, query, controller.signal).then(settle, () =>
      settle(null),
    );
  };

  /**
   * `typed` with the selected suggestion applied, or `typed` itself. With
   * `toCursor` the line ends where the provider left the cursor, which for a
   * quoted directory is inside the closing quote, so typing continues the path.
   */
  const displayedLine = (toCursor = false): string => {
    const item = suggestions.items[selected];
    if (item === undefined) return typed;
    const files = areFiles(suggestions);
    if (!files && !typed.includes(" ")) {
      // A command name; built locally, so registry commands need no provider.
      return `${item.value} `;
    }
    const provider = host?.autocomplete;
    if (provider === undefined) return typed;
    const bash = isBashLine(typed);
    const line = providerLine(typed);
    const applied = provider.applyCompletion(
      [line],
      0,
      line.length,
      // Bash has no equivalent of pi's `@` stripping, so its token goes in bare.
      bash && files ? { ...item, value: item.value.slice(1) } : item,
      suggestions.prefix,
    );
    const completed = applied.lines[0] ?? line;
    return typedLine(
      toCursor ? completed.slice(0, applied.cursorCol) : completed,
      bash,
    );
  };

  /**
   * The spans of `line` — the displayed line — drawn in the command color.
   * The first token is recognized when, in this order: (R1) it names a `:`
   * registry command; (R2) it is the pi name the provider confirmed for it;
   * (R3) it is the selected row of a naming answer, previewed in the line.
   * (R4) Under R1 alone, a registry command whose definition exposes a verb
   * table also has its verb tokens recognized — the table is read on
   * every frame, so an alias sees its live table. Only exact, whole tokens
   * are ever recognized; nothing else is.
   */
  const recognize = (line: string): Span[] => {
    const [first, ...args] = tokensOf(line);
    if (first === undefined) return [];
    const name: Span = { start: first.start, end: first.end };
    const registered = commandByName(first.word);
    if (registered !== undefined) {
      return [name, ...verbSpans(registered.verbs?.(), args)];
    }
    if (first.word === confirmedName) return [name];
    const row = suggestions.items[selected];
    if (selected >= 0 && suggestions.naming && first.word === row?.value) {
      return [name];
    }
    return [];
  };

  /**
   * Fold the selection into `typed` ahead of an edit. A preselected file the
   * user never moved to is dropped instead: folding it would put a path in
   * front of every keystroke of the query. A folded name row counts as
   * confirmed only when it was applied where a name goes — `typed` has no
   * ASCII space yet, the same test `displayedLine` uses to preview a row as
   * `${name} ` rather than send it through `applyCompletion` as an argument.
   * Both gates are needed: `suggestions.naming` rejects an argument row
   * previewed in the name position, and the name-position test rejects a
   * naming row folded in after a space, which neither confirms nor clears
   * anything — the first token's own confirmation stands.
   */
  const commit = () => {
    if (selected >= 0 && moved) {
      const row = suggestions.items[selected];
      if (suggestions.naming && !typed.includes(" ") && row !== undefined) {
        confirmedName = row.value;
      }
      typed = displayedLine();
    }
    selected = -1;
    moved = false;
  };

  /** Tab on `@` files: fold the selected one into `typed` and ask again. */
  const accept = (mode: ModeContext) => {
    typed = displayedLine(true);
    request(mode);
    mode.requestRender();
  };

  const select = (mode: ModeContext, step: 1 | -1) => {
    const count = suggestions.items.length;
    if (count === 0) return;
    if (step === 1) {
      selected = selected >= count - 1 ? 0 : selected + 1;
    } else {
      selected = selected <= 0 ? count - 1 : selected - 1;
    }
    moved = true;
    mode.requestRender();
  };

  return {
    name: spec.name,
    textInput: true,
    inRoom: true,
    entryKey: spec.entryKey,
    color: spec.color,
    onEnter(mode) {
      host = mode;
      typed = prefix;
      suggestions = NO_SUGGESTIONS;
      selected = -1;
      moved = false;
      confirmedName = undefined;
      request(mode);
      mode.requestRender();
    },
    handleInput(data, mode) {
      host = mode;
      if (matchesKey(data, "enter")) {
        cancelRequest();
        const line = displayedLine().slice(prefix.length).trimStart();
        executeLine(prefix + line, mode);
        return;
      }
      if (matchesKey(data, "tab") && areFiles(suggestions) && selected >= 0) {
        accept(mode);
        return;
      }
      if (matchesKey(data, "down") || matchesKey(data, "tab")) {
        select(mode, 1);
        return;
      }
      if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) {
        select(mode, -1);
        return;
      }
      if (matchesKey(data, "backspace")) {
        commit();
        if (typed.length > prefix.length) {
          // A whole cluster: a paste brings what no single key types.
          const last = [...graphemes.segment(typed.slice(prefix.length))].at(
            -1,
          );
          typed = typed.slice(0, -(last?.segment.length ?? 1));
          request(mode);
          mode.requestRender();
        }
        return;
      }
      if (isPrintable(data)) {
        commit();
        // The mode's box stands for the `/` that opened the line: a second
        // one at its start would be no part of any command's name.
        if (data === "/" && prefix === "" && typed === "") return;
        typed += data;
        request(mode);
        mode.requestRender();
        return;
      }
      // A paste is typed text at the cursor, the line's end: one line, which
      // only enter runs. A whole command line pasted into the empty one
      // brings its `/` along.
      const pasted = pasteOf(data);
      if (pasted !== undefined) {
        const line = pastedLine(pasted);
        // Nothing to type changes nothing, a previewed completion included.
        if (line === "") return;
        commit();
        const rest = line.trimStart();
        typed +=
          prefix === "" && typed === "" && rest.startsWith("/")
            ? rest.replace(/^\/+/, "")
            : line;
        request(mode);
        mode.requestRender();
      }
      // Anything else (escape sequences, control chords) is swallowed.
    },
    render(width, theme) {
      // One column is reserved for the cursor; on overflow the head of the
      // line is clipped so the most recent input stays visible. The modal
      // editor replaces the fallback cell with the focused hardware cursor.
      const line = displayedLine().slice(prefix.length);
      const tail = clipToTail(line, Math.max(0, width - 1));
      const cursor = CURSOR_MARKER + theme.inverse(" ");
      // Only the command line is styled; the shell line and pi's `!` bash line
      // are drawn raw, so neither ever goes through `theme.fg`.
      if (prefix !== "" || isBashLine(line)) return [tail + cursor];
      // Clipping happened on plain text, so the tail is a suffix of `line`
      // and the spans shift by what was cut off its head.
      const offset = line.length - tail.length;
      return [
        styleTail(
          tail,
          recognize(line),
          offset,
          theme,
          themeColor(theme, COMMAND_COLOR),
        ) + cursor,
      ];
    },
    menu(): ModeMenu {
      return {
        items: suggestions.items.map((item) => ({
          label: item.label,
          ...(item.description !== undefined && {
            description: item.description,
          }),
        })),
        selected,
      };
    },
  };
}

/**
 * The substrate's seed commands. A fresh array every call; registering them is
 * the wiring item's job, not this module's.
 */
export function builtinCommands(): CommandDefinition[] {
  return [
    {
      name: "abort",
      description: "Abort the current agent operation",
      inRoom: true,
      execute: async (_args, ctx) => {
        const room = currentRoom();
        if (!room) {
          ctx.abort();
          return;
        }
        const text = await room.act("app.interrupt");
        if (text) giveBack(room, text);
      },
    },
    {
      name: "quit",
      description: "Quit pi now, stopping whatever runs",
      inRoom: true,
      execute: (_args, ctx) => {
        if (quitPi()) return;
        // No editor of ours: Pi shuts down only once it is idle. The turn
        // is aborted before anything is told to stop, as in the editor.
        beginQuit({ abort: () => ctx.abort() });
        ctx.shutdown();
      },
    },
    {
      name: "hub",
      description:
        "Go out to the hub, Pi's own conversation (esc in normal mode)",
      inRoom: "only",
      execute: (_args, ctx) => {
        if (currentRoom()) leaveRoom();
        else ctx.ui.notify("This is the hub", "info");
      },
    },
  ];
}
