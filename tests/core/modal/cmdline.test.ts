import { runInNewContext } from "node:vm";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  CombinedAutocompleteProvider,
  CURSOR_MARKER,
  type SlashCommand,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineCommand } from "../../../src/core/command/api.ts";
import {
  builtinCommands,
  createCmdMode,
  createShellMode,
} from "../../../src/core/modal/cmdline.ts";
import { registerCommand } from "../../../src/core/modal/registry.ts";
import type { ModeContext } from "../../../src/core/modal/types.ts";

const ENTER = "\r";
const BACKSPACE = "\x7f";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";

/** Lets every pending microtask and timer-less continuation run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const theme = { inverse: (text: string) => text } as unknown as Theme;

/** Cursor position plus the fallback cell used when the editor is unfocused. */
const CURSOR = `${CURSOR_MARKER}\x1b[7m \x1b[0m`;

/** A spied ExtensionContext exposing only what cmd mode touches. */
function spiedCtx() {
  return {
    ui: { notify: vi.fn() },
    abort: vi.fn(),
    shutdown: vi.fn(),
  };
}

type SpiedCtx = ReturnType<typeof spiedCtx>;

/** A ModeContext recording what the mode asked the editor to do. */
function modeContext(provider?: AutocompleteProvider): ModeContext & {
  spy: SpiedCtx;
  switched: string[];
  forwarded: string[];
  submitted: string[];
  renders: number;
} {
  const spy = spiedCtx();
  const switched: string[] = [];
  const forwarded: string[] = [];
  const submitted: string[] = [];
  let renders = 0;
  return {
    ctx: spy as unknown as ExtensionContext,
    spy,
    switched,
    forwarded,
    submitted,
    get renders() {
      return renders;
    },
    switchTo: (name) => {
      switched.push(name);
    },
    passthrough: (data) => {
      forwarded.push(data);
    },
    requestRender: () => {
      renders++;
    },
    submit: (text) => {
      submitted.push(text);
    },
    autocomplete: provider,
  };
}

/**
 * Pi's own provider over a handful of commands, as `interactive-mode.js`
 * builds it: the command branch is the code cmd mode validates against.
 */
function piProvider(
  commands: SlashCommand[] = piCommands(),
): AutocompleteProvider {
  return new CombinedAutocompleteProvider(commands, process.cwd());
}

const piCommands = (): SlashCommand[] => [
  { name: "reload", description: "Reload extensions" },
  {
    name: "model",
    description: "Switch model",
    getArgumentCompletions: (prefix) =>
      [
        {
          value: "anthropic/sonnet",
          label: "sonnet",
          description: "anthropic",
        },
        { value: "anthropic/opus", label: "opus", description: "anthropic" },
      ].filter((item) => item.label.startsWith(prefix)),
  },
  { name: "quit", description: "pi's quit" },
];

/** A provider whose answers are settled by hand, for ordering tests. */
function deferredProvider() {
  const pending: Array<{
    signal: AbortSignal;
    resolve: (value: AutocompleteSuggestions | null) => void;
  }> = [];
  const provider: AutocompleteProvider = {
    getSuggestions: vi.fn(
      (_lines, _line, _col, options) =>
        new Promise<AutocompleteSuggestions | null>((resolve) => {
          pending.push({ signal: options.signal, resolve });
        }),
    ),
    applyCompletion: (lines, cursorLine, cursorCol) => ({
      lines,
      cursorLine,
      cursorCol,
    }),
  };
  return { provider, pending };
}

const item = (value: string): AutocompleteItem => ({ value, label: value });

/** The labels of the rows the mode currently floats. */
const labels = (mode: ReturnType<typeof createCmdMode>): string[] =>
  (mode.menu?.()?.items ?? []).map((row) => row.label);

/**
 * Evaluate `source` in a fresh realm, mimicking a command shipped by an
 * extension that pi loaded through its own jiti instance.
 */
function inOtherRealm(source: string): Promise<void> {
  return runInNewContext(source) as Promise<void>;
}

/** Feed a string to the mode one character at a time, as a terminal would. */
function type(
  mode: ReturnType<typeof createCmdMode>,
  text: string,
  mc: ModeContext,
): void {
  for (const char of text) mode.handleInput(char, mc);
}

// The registry outlives module reloads, so commands registered by one test leak
// into the next unless the globalThis anchor itself is cleared.
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/modal-registry")
  ];
});

describe("createCmdMode", () => {
  it('is named "cmd" and is entered with ":"', () => {
    const mode = createCmdMode();

    expect(mode.name).toBe("cmd");
    expect(mode.entryKey).toBe(":");
  });

  it('declares the "error" theme color for its mode box', () => {
    expect(createCmdMode().color).toBe("error");
  });

  it("renders typed text without a command prefix", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "abc", mc);

    expect(mode.render?.(80, theme)).toEqual([`abc${CURSOR}`]);
    // One for onEnter plus one per keypress.
    expect(mc.renders).toBe(4);
    expect(mc.switched).toEqual([]);
  });

  it("renders exactly one line with the cursor as the last visible cell", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    expect(mode.render?.(80, theme)).toEqual([CURSOR]);

    type(mode, "abc", mc);
    // visibleWidth("abc") + 1 is exactly enough for text plus cursor.
    expect(mode.render?.(4, theme)).toEqual([`abc${CURSOR}`]);
    // One column narrower, the reserved cursor column forces head-clipping
    // even though "abc" alone would fit.
    expect(mode.render?.(3, theme)).toEqual([`bc${CURSOR}`]);
  });

  it("clips the head of a long buffer, keeping the most recent input", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "abcdefghij", mc);

    const lines = mode.render?.(5, theme) ?? [];
    expect(lines).toEqual([`ghij${CURSOR}`]);
    expect(visibleWidth(lines[0] ?? "")).toBe(5);
    const text = stripTerminalSequences(lines[0] ?? "");
    expect(text).not.toContain(":");
    expect(text).not.toContain("a");
  });

  it("counts columns, not chars, when clipping wide characters", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "日本", mc);

    // Budget is 3 columns, so the straddling 日 is dropped whole.
    expect(mode.render?.(4, theme)).toEqual([`本${CURSOR}`]);
  });

  it("clips whole grapheme clusters, never orphaning a combining mark", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    // "áb" typed as a base char, its combining acute, then "b" — each a single
    // printable, exactly as a terminal delivers them.
    type(mode, "áb", mc);

    // Budget is 1 column: the whole "á" cluster drops, mark included, rather
    // than the accent surviving to render over the unrelated "b".
    const lines = mode.render?.(2, theme) ?? [];
    expect(lines).toEqual([`b${CURSOR}`]);
    expect(visibleWidth(lines[0] ?? "")).toBe(2);
    expect(lines[0]).not.toContain("́");
  });

  it("never starts the clipped tail with a zero-width cluster", () => {
    const mode = createCmdMode();
    const mc = modeContext();
    const zeroWidthSpace = "​";

    mode.onEnter?.(mc);
    type(mode, `x${zeroWidthSpace}ab`, mc);

    // The zero-width cluster costs no column, so a naive walk keeps it at the
    // head of the tail where it would attach to the chrome instead of text.
    const lines = mode.render?.(3, theme) ?? [];
    expect(lines).toEqual([`ab${CURSOR}`]);
    expect(lines[0]).not.toContain(zeroWidthSpace);
  });

  it("keeps the cursor visible at width 1", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "abc", mc);

    expect(mode.render?.(1, theme)).toEqual([CURSOR]);
  });

  it("edits through requestRender alone", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "ab", mc);
    mode.handleInput("\x7f", mc);

    // Nothing reaches the real editor: no passthrough, no mode switch.
    expect(mc.forwarded).toEqual([]);
    expect(mc.switched).toEqual([]);
    // onEnter, two keypresses, one backspace — and nothing else.
    expect(mc.renders).toBe(4);
  });

  it("deletes the last char on backspace", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "ab", mc);
    mode.handleInput("\x7f", mc);

    expect(mode.render?.(80, theme)).toEqual([`a${CURSOR}`]);
  });

  it("ignores backspace on an empty buffer", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    const before = mc.renders;
    mode.handleInput("\x7f", mc);

    expect(mode.render?.(80, theme)).toEqual([CURSOR]);
    expect(mc.renders).toBe(before);
    expect(mc.switched).toEqual([]);
  });

  it("clears the buffer on re-entry", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "quit", mc);
    mode.onEnter?.(mc);

    expect(mode.render?.(80, theme)).toEqual([CURSOR]);
  });

  it("keeps two instances independent", () => {
    const first = createCmdMode();
    const second = createCmdMode();
    const mc = modeContext();

    first.onEnter?.(mc);
    second.onEnter?.(mc);
    type(first, "one", mc);

    expect(first.render?.(80, theme)).toEqual([`one${CURSOR}`]);
    expect(second.render?.(80, theme)).toEqual([CURSOR]);
  });
});

describe("cmd mode execution", () => {
  it("parses name and args on enter, then pops to normal", () => {
    const execute = vi.fn();
    registerCommand({ name: "greet", execute });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "greet hello world", mc);
    mode.handleInput("\r", mc);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith("hello world", mc.ctx);
    expect(mc.switched).toEqual(["normal"]);
  });

  it("passes empty args for a bare command name", () => {
    const execute = vi.fn();
    registerCommand({ name: "greet", execute });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "greet", mc);
    mode.handleInput("\r", mc);

    expect(execute).toHaveBeenCalledWith("", mc.ctx);
    expect(mc.switched).toEqual(["normal"]);
  });

  it("trims surrounding whitespace off the line and the args", () => {
    const execute = vi.fn();
    registerCommand({ name: "greet", execute });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "  greet  hi  ", mc);
    mode.handleInput("\r", mc);

    expect(execute).toHaveBeenCalledWith("hi", mc.ctx);
  });

  it("notifies an error and pops to normal for an unknown command", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "nope", mc);

    expect(() => {
      mode.handleInput("\r", mc);
    }).not.toThrow();
    expect(mc.spy.ui.notify).toHaveBeenCalledTimes(1);
    expect(mc.spy.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("nope"),
      "error",
    );
    expect(mc.switched).toEqual(["normal"]);
  });

  it("pops to normal silently on an empty line", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    mode.handleInput("\r", mc);

    expect(mc.spy.ui.notify).not.toHaveBeenCalled();
    expect(mc.switched).toEqual(["normal"]);
  });

  it("notifies and still pops when a command throws synchronously", () => {
    registerCommand({
      name: "boom",
      execute: () => {
        throw new Error("boom");
      },
    });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "boom", mc);
    mode.handleInput("\r", mc);

    expect(mc.spy.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("boom"),
      "error",
    );
    expect(mc.switched).toEqual(["normal"]);
  });

  it("notifies when a command's promise rejects, having popped already", async () => {
    registerCommand({
      name: "boom",
      execute: () => Promise.reject(new Error("boom")),
    });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "boom", mc);
    mode.handleInput("\r", mc);

    expect(mc.switched).toEqual(["normal"]);
    await vi.waitFor(() => {
      expect(mc.spy.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("boom"),
        "error",
      );
    });
  });

  it("notifies when a cross-realm promise rejects", async () => {
    // A command from another realm returns a real promise that nonetheless
    // fails `instanceof Promise`, so the dispatcher must adopt it, not test it.
    const foreign = inOtherRealm("Promise.reject(new Error('boom'))");
    expect(foreign instanceof Promise).toBe(false);
    registerCommand({ name: "boom", execute: () => foreign });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "boom", mc);
    mode.handleInput("\r", mc);

    expect(mc.switched).toEqual(["normal"]);
    await vi.waitFor(() => {
      expect(mc.spy.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("boom"),
        "error",
      );
    });
  });

  it("notifies when a foreign thenable throws while being adopted", async () => {
    const foreign = inOtherRealm("({ then() { throw new Error('boom'); } })");
    registerCommand({ name: "boom", execute: () => foreign });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "boom", mc);
    mode.handleInput("\r", mc);

    expect(mc.switched).toEqual(["normal"]);
    await vi.waitFor(() => {
      expect(mc.spy.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("boom"),
        "error",
      );
    });
  });
});

describe("cmd mode swallowing", () => {
  it.each([
    ["an arrow key", "\x1b[A"],
    ["a multi-char printable run", "hello"],
    ["bracketed paste data", "\x1b[200~x\x1b[201~"],
    ["a control chord", "\x01"],
  ])("ignores %s", (_label, data) => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "ab", mc);
    const before = mc.renders;
    mode.handleInput(data, mc);

    expect(mode.render?.(80, theme)).toEqual([`ab${CURSOR}`]);
    expect(mc.renders).toBe(before);
    expect(mc.switched).toEqual([]);
    expect(mc.forwarded).toEqual([]);
  });
});

describe("builtinCommands", () => {
  it("ships abort and quit with descriptions", () => {
    expect(builtinCommands().map((command) => command.name)).toEqual([
      "abort",
      "quit",
    ]);
    for (const command of builtinCommands()) {
      expect(command.description).toBeTypeOf("string");
    }
  });

  it("returns a fresh, unregistered array each call", () => {
    const first = builtinCommands();
    const second = builtinCommands();

    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
  });

  it("runs ctx.abort() for abort and nothing else", () => {
    const spy = spiedCtx();
    const abort = builtinCommands().find((command) => command.name === "abort");

    abort?.execute("", spy as unknown as ExtensionContext);

    expect(spy.abort).toHaveBeenCalledTimes(1);
    expect(spy.shutdown).not.toHaveBeenCalled();
  });

  it("runs ctx.shutdown() for quit and nothing else", () => {
    const spy = spiedCtx();
    const quit = builtinCommands().find((command) => command.name === "quit");

    quit?.execute("", spy as unknown as ExtensionContext);

    expect(spy.shutdown).toHaveBeenCalledTimes(1);
    expect(spy.abort).not.toHaveBeenCalled();
  });

  it("dispatches through the registry from the command line", () => {
    for (const command of builtinCommands()) registerCommand(command);
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "quit", mc);
    mode.handleInput("\r", mc);

    expect(mc.spy.shutdown).toHaveBeenCalledTimes(1);
    expect(mc.spy.ui.notify).not.toHaveBeenCalled();
    expect(mc.switched).toEqual(["normal"]);
  });
});

describe("cmd mode falling through to pi", () => {
  it("submits a `!` line verbatim, so `!!` keeps its meaning", () => {
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    type(mode, "!git status", mc);
    mode.handleInput(ENTER, mc);
    mode.onEnter?.(mc);
    type(mode, "!!ls", mc);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual(["!git status", "!!ls"]);
    expect(mc.switched).toEqual(["normal", "normal"]);
    expect(mc.spy.ui.notify).not.toHaveBeenCalled();
  });

  it("submits `/name args` for a name pi's provider lists", async () => {
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    type(mode, "reload", mc);
    mode.handleInput(ENTER, mc);
    expect(mc.switched).toEqual(["normal"]);
    await flush();

    mode.onEnter?.(mc);
    type(mode, "model  anthropic/opus ", mc);
    mode.handleInput(ENTER, mc);
    await flush();

    expect(mc.submitted).toEqual(["/reload", "/model anthropic/opus"]);
    expect(mc.spy.ui.notify).not.toHaveBeenCalled();
  });

  it("reports a name the provider does not list, submitting nothing", async () => {
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    // A fuzzy match is not enough: pi would send `/rel` to the model.
    type(mode, "rel", mc);
    mode.handleInput(ENTER, mc);
    await flush();

    expect(mc.submitted).toEqual([]);
    expect(mc.spy.ui.notify).toHaveBeenCalledWith(
      "unknown command: rel",
      "error",
    );
    expect(mc.switched).toEqual(["normal"]);
  });

  it("reports every unknown name while pi has installed no provider", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "reload", mc);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual([]);
    expect(mc.spy.ui.notify).toHaveBeenCalledWith(
      "unknown command: reload",
      "error",
    );
  });

  it("reports a provider that fails while validating", async () => {
    const provider: AutocompleteProvider = {
      getSuggestions: () => Promise.reject(new Error("boom")),
      applyCompletion: (lines, cursorLine, cursorCol) => ({
        lines,
        cursorLine,
        cursorCol,
      }),
    };
    const mode = createCmdMode();
    const mc = modeContext(provider);

    mode.onEnter?.(mc);
    type(mode, "reload", mc);
    mode.handleInput(ENTER, mc);
    await flush();

    expect(mc.submitted).toEqual([]);
    expect(mc.spy.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("boom"),
      "error",
    );
  });

  it("runs a registry command instead of a pi command of the same name", async () => {
    const execute = vi.fn();
    registerCommand({ name: "quit", execute });
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    type(mode, "quit now", mc);
    mode.handleInput(ENTER, mc);
    await flush();

    expect(execute).toHaveBeenCalledWith("now", mc.ctx);
    expect(mc.submitted).toEqual([]);
  });
});

describe("cmd mode suggestions", () => {
  it("lists the registry first, then pi's commands, on entry", async () => {
    for (const command of builtinCommands()) registerCommand(command);
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    // Nothing interim: the rows land together, in one frame.
    expect(labels(mode)).toEqual([]);
    await flush();

    // The registry's `quit` shadows pi's.
    expect(labels(mode)).toEqual(["abort", "quit", "reload", "model"]);
    expect(mode.menu?.()?.items[1]?.description).toBe(
      "Gracefully shut down pi",
    );
    expect(mode.menu?.()?.selected).toBe(-1);
  });

  it("narrows both lists as the name is typed", async () => {
    for (const command of builtinCommands()) registerCommand(command);
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    await flush();
    type(mode, "re", mc);
    // The previous rows stay up until pi answers, so the box never blinks
    // through an empty registry match on its way to the new rows.
    expect(labels(mode)).toEqual(["abort", "quit", "reload", "model"]);
    expect(mode.menu?.()?.selected).toBe(-1);
    await flush();

    expect(labels(mode)).toEqual(["reload"]);

    type(mode, "x", mc);
    await flush();
    expect(labels(mode)).toEqual([]);
  });

  it("lists the registry alone without a provider, synchronously", () => {
    for (const command of builtinCommands()) registerCommand(command);
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    expect(labels(mode)).toEqual(["abort", "quit"]);

    type(mode, "q", mc);
    expect(labels(mode)).toEqual(["quit"]);
  });

  it("drops a stale answer and aborts the request it belonged to", async () => {
    const { provider, pending } = deferredProvider();
    const mode = createCmdMode();
    const mc = modeContext(provider);

    mode.onEnter?.(mc);
    type(mode, "r", mc);
    const [first, second] = pending;
    expect(first?.signal.aborted).toBe(true);
    expect(second?.signal.aborted).toBe(false);

    second?.resolve({ items: [item("reload")], prefix: "/r" });
    await flush();
    const rendersAfterSecond = mc.renders;
    first?.resolve({ items: [item("stale")], prefix: "/" });
    await flush();

    expect(labels(mode)).toEqual(["reload"]);
    expect(mc.renders).toBe(rendersAfterSecond);
  });

  it("switches to the command's argument completions after a space", async () => {
    for (const command of builtinCommands()) registerCommand(command);
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    type(mode, "model so", mc);
    await flush();

    expect(labels(mode)).toEqual(["sonnet"]);
  });

  it("never asks for a `!` line", async () => {
    const provider = piProvider();
    const ask = vi.spyOn(provider, "getSuggestions");
    const mode = createCmdMode();
    const mc = modeContext(provider);

    mode.onEnter?.(mc);
    await flush();
    const asked = ask.mock.calls.length;
    type(mode, "!ls", mc);
    await flush();

    expect(ask.mock.calls.length).toBe(asked);
    expect(labels(mode)).toEqual([]);
  });

  it("starts fresh on re-entry", async () => {
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    type(mode, "re", mc);
    await flush();
    mode.handleInput(TAB, mc);
    mode.onEnter?.(mc);

    expect(mode.render?.(80, theme)).toEqual([CURSOR]);
    expect(mode.menu?.()?.selected).toBe(-1);
  });
});

describe("cmd mode keys", () => {
  /** A mode entered with the registry seeded and pi's rows already merged. */
  async function entered(provider = piProvider()) {
    for (const command of builtinCommands()) registerCommand(command);
    const mode = createCmdMode();
    const mc = modeContext(provider);
    mode.onEnter?.(mc);
    await flush();
    return { mode, mc };
  }

  it("cycles the selection with wrap in both directions", async () => {
    const { mode, mc } = await entered();
    const selected = () => mode.menu?.()?.selected;

    mode.handleInput(DOWN, mc);
    expect(selected()).toBe(0);
    mode.handleInput(DOWN, mc);
    mode.handleInput(DOWN, mc);
    mode.handleInput(DOWN, mc);
    expect(selected()).toBe(3);
    mode.handleInput(DOWN, mc);
    expect(selected()).toBe(0);
    mode.handleInput(UP, mc);
    expect(selected()).toBe(3);

    // Tab and Shift+Tab are the same two moves; Up from no selection wraps.
    mode.handleInput(TAB, mc);
    expect(selected()).toBe(0);
    mode.handleInput(SHIFT_TAB, mc);
    expect(selected()).toBe(3);
    mode.onEnter?.(mc);
    await flush();
    mode.handleInput(UP, mc);
    expect(selected()).toBe(3);
  });

  it("displays the selected command with a trailing space", async () => {
    const { mode, mc } = await entered();

    mode.handleInput(TAB, mc);

    expect(mode.render?.(80, theme)).toEqual([`abort ${CURSOR}`]);
  });

  it("applies an argument completion through pi's own applyCompletion", async () => {
    const { mode, mc } = await entered();

    type(mode, "model o", mc);
    await flush();
    mode.handleInput(TAB, mc);

    expect(mode.render?.(80, theme)).toEqual([`model anthropic/opus${CURSOR}`]);
  });

  it("applies a core/command verb completion to the : line", async () => {
    const command = defineCommand<unknown>({
      name: "x",
      description: "verbs",
      verbs: {
        merge: {
          usage: "<name> [into <name>]",
          description: "merge",
          run: () => {},
          complete: (_done, word) =>
            ["main", "feature"]
              .filter((name) => name.startsWith(word))
              .map((name) => ({ value: name, label: name })),
        },
      },
      help: () => {},
    });
    const provider = piProvider([
      { name: "x", getArgumentCompletions: command.getArgumentCompletions },
    ]);
    const { mode, mc } = await entered(provider);

    type(mode, "x merge feature into ma", mc);
    await flush();
    expect(labels(mode)).toEqual(["main"]);
    mode.handleInput(TAB, mc);

    expect(mode.render?.(80, theme)).toEqual([
      `x merge feature into main${CURSOR}`,
    ]);
    mode.handleInput(ENTER, mc);
    await flush();
    expect(mc.submitted).toEqual(["/x merge feature into main"]);
  });

  it("commits the displayed line before a printable edits it", async () => {
    const { mode, mc } = await entered();

    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);
    type(mode, "x", mc);
    await flush();

    expect(mode.render?.(80, theme)).toEqual([`reload x${CURSOR}`]);
    expect(mode.menu?.()?.selected).toBe(-1);
  });

  it("commits the displayed line before backspace edits it", async () => {
    const { mode, mc } = await entered();

    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);
    mode.handleInput(BACKSPACE, mc);
    await flush();

    expect(mode.render?.(80, theme)).toEqual([`quit${CURSOR}`]);
    expect(labels(mode)).toEqual(["quit"]);
  });

  it("executes the displayed line on Enter", async () => {
    const { mode, mc } = await entered();

    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);
    mode.handleInput(ENTER, mc);
    await flush();

    expect(mc.submitted).toEqual(["/reload"]);
    expect(mc.switched).toEqual(["normal"]);
  });

  it("does nothing on a move with no rows", async () => {
    const { mode, mc } = await entered();
    type(mode, "zzz", mc);
    await flush();
    const before = mc.renders;

    mode.handleInput(DOWN, mc);
    mode.handleInput(TAB, mc);

    expect(mc.renders).toBe(before);
    expect(mode.menu?.()?.selected).toBe(-1);
  });

  it("mirrors the rows and the selection through menu()", async () => {
    const { mode, mc } = await entered();

    mode.handleInput(DOWN, mc);
    mode.handleInput(DOWN, mc);

    expect(mode.menu?.()).toEqual({
      items: [
        { label: "abort", description: "Abort the current agent operation" },
        { label: "quit", description: "Gracefully shut down pi" },
        { label: "reload", description: "Reload extensions" },
        { label: "model", description: "Switch model" },
      ],
      selected: 1,
    });
  });
});

describe("cmd mode @ files", () => {
  const PATHS = ["src/", "src/index.ts", "src/other.ts", "my file.ts"];

  /**
   * Pi's provider with its `@` branch answered from `PATHS` instead of `fd`,
   * in pi's own item shape; every other branch, and `applyCompletion`, is
   * pi's.
   */
  class FilesProvider extends CombinedAutocompleteProvider {
    readonly asked: string[] = [];

    override async getSuggestions(
      lines: string[],
      cursorLine: number,
      cursorCol: number,
      options: { signal: AbortSignal; force?: boolean },
    ): Promise<AutocompleteSuggestions | null> {
      const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
      this.asked.push(before);
      const prefix = /(?:^|[ \t"'=])(@(?:"[^"]*|[^ \t"'=]*))$/.exec(
        before,
      )?.[1];
      if (prefix === undefined) {
        return super.getSuggestions(lines, cursorLine, cursorCol, options);
      }
      const quoted = prefix.startsWith('@"');
      const raw = prefix.slice(quoted ? 2 : 1);
      const items = PATHS.filter((path) => path.includes(raw)).map((path) => ({
        value: quoted || path.includes(" ") ? `@"${path}"` : `@${path}`,
        label: path.endsWith("/") ? path : (path.split("/").pop() ?? path),
        description: path,
      }));
      return items.length === 0 ? null : { items, prefix };
    }
  }

  async function typing(text: string, create = createCmdMode) {
    const provider = new FilesProvider(piCommands(), process.cwd());
    const mode = create();
    const mc = modeContext(provider);
    mode.onEnter?.(mc);
    type(mode, text, mc);
    await flush();
    const line = () => (mode.render?.(80, theme)[0] ?? "").replace(CURSOR, "");
    return { mode, mc, provider, line };
  }

  it("offers no files where a command name goes", async () => {
    const { mode, line } = await typing("@src");

    expect(labels(mode)).toEqual([]);
    expect(mode.menu?.()?.selected).toBe(-1);
    expect(line()).toBe("@src");
  });

  it("preselects the first file of a command argument, and Tab accepts it", async () => {
    const { mode, mc, line } = await typing("model @ind");

    expect(labels(mode)).toEqual(["index.ts"]);
    expect(mode.menu?.()?.selected).toBe(0);
    expect(line()).toBe("model @src/index.ts ");

    mode.handleInput(TAB, mc);
    await flush();

    // Folded into the line, `@` kept as pi's own editor would have sent it.
    expect(line()).toBe("model @src/index.ts ");
    expect(mode.menu?.()?.selected).toBe(-1);
    mode.handleInput(ENTER, mc);
    await flush();
    expect(mc.submitted).toEqual(["/model @src/index.ts"]);
  });

  it("runs the line with the preselected file applied on Enter", async () => {
    const { mode, mc } = await typing("model @ind");

    mode.handleInput(ENTER, mc);
    await flush();

    expect(mc.submitted).toEqual(["/model @src/index.ts"]);
  });

  it("continues into a directory: no trailing space, and asks again", async () => {
    const { mode, mc, provider, line } = await typing("model @sr");
    expect(labels(mode)).toEqual(["src/", "index.ts", "other.ts"]);

    mode.handleInput(TAB, mc);
    await flush();

    expect(provider.asked.at(-1)).toBe("/model @src/");
    expect(labels(mode)).toEqual(["src/", "index.ts", "other.ts"]);
    expect(mode.menu?.()?.selected).toBe(0);
    mode.handleInput(DOWN, mc);
    expect(line()).toBe("model @src/index.ts ");
  });

  it("still moves the selection with Up and Down", async () => {
    const { mode, mc, line } = await typing("model @sr");

    mode.handleInput(DOWN, mc);
    expect(mode.menu?.()?.selected).toBe(1);
    mode.handleInput(UP, mc);
    mode.handleInput(UP, mc);
    expect(mode.menu?.()?.selected).toBe(2);
    expect(line()).toBe("model @src/other.ts ");
  });

  it("drops a preselection on an edit instead of folding it in", async () => {
    const { mode, mc, line } = await typing("model @sr");

    type(mode, "c", mc);
    expect(line()).toBe("model @src");
    mode.handleInput(BACKSPACE, mc);
    expect(line()).toBe("model @sr");
    await flush();

    // A selection the user moved to is folded, as any other is.
    mode.handleInput(DOWN, mc);
    type(mode, "x", mc);
    expect(line()).toBe("model @src/index.ts x");
  });

  it("completes a bash line's file to a bare path", async () => {
    const { mode, mc, provider, line } = await typing("!cat @ind");

    // Asked for the text after `!`, with no `/` for the command branch.
    expect(provider.asked.at(-1)).toBe("cat @ind");
    expect(mode.menu?.()?.selected).toBe(0);

    mode.handleInput(TAB, mc);
    await flush();

    expect(line()).toBe("!cat src/index.ts ");
    mode.handleInput(ENTER, mc);
    expect(mc.submitted).toEqual(["!cat src/index.ts"]);
  });

  it("keeps the quotes of a bash path that needs them", async () => {
    const { mode, mc, line } = await typing("!cat @my");

    mode.handleInput(TAB, mc);
    await flush();

    expect(line()).toBe('!cat "my file.ts" ');
  });

  it("never asks for a bash line whose last token has no @", async () => {
    const { mode, provider } = await typing("!cat @ind x");

    expect(provider.asked.filter((line) => line.endsWith(" x"))).toEqual([]);
    expect(labels(mode)).toEqual([]);

    const plain = await typing("!ls src");
    expect(plain.provider.asked.filter((line) => line !== "/")).toEqual([]);
  });

  it("completes a file on the shell line, drawn without its `!`", async () => {
    const { mode, mc, provider, line } = await typing(
      "cat @ind",
      createShellMode,
    );

    expect(provider.asked.at(-1)).toBe("cat @ind");
    mode.handleInput(TAB, mc);
    await flush();

    expect(line()).toBe("cat src/index.ts ");
    mode.handleInput(ENTER, mc);
    expect(mc.submitted).toEqual(["!cat src/index.ts"]);
  });
});

describe("createShellMode", () => {
  it('is named "sh", entered with "!", and colored "warning"', () => {
    const mode = createShellMode();

    expect(mode.name).toBe("sh");
    expect(mode.entryKey).toBe("!");
    expect(mode.color).toBe("warning");
  });

  it("renders the typed command without its `!`", () => {
    const mode = createShellMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    expect(mode.render?.(80, theme)).toEqual([CURSOR]);
    type(mode, "ls -la", mc);

    expect(mode.render?.(80, theme)).toEqual([`ls -la${CURSOR}`]);
  });

  it("submits the line to pi as a bash line, then pops to normal", () => {
    const mode = createShellMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    type(mode, "  git status ", mc);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual(["!git status"]);
    expect(mc.switched).toEqual(["normal"]);
  });

  it("keeps `!` typed in front as pi's excluded-from-context `!!`", () => {
    const mode = createShellMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "!ls", mc);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual(["!!ls"]);
  });

  it("pops silently on an empty line", () => {
    const mode = createShellMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "  ", mc);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual([]);
    expect(mc.spy.ui.notify).not.toHaveBeenCalled();
    expect(mc.switched).toEqual(["normal"]);
  });

  it("never lets backspace delete the hidden `!`", () => {
    const mode = createShellMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "l", mc);
    mode.handleInput(BACKSPACE, mc);
    mode.handleInput(BACKSPACE, mc);
    type(mode, "ls", mc);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual(["!ls"]);
  });

  it("suggests no commands", async () => {
    const mode = createShellMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    type(mode, "re", mc);
    await flush();

    expect(labels(mode)).toEqual([]);
  });
});
