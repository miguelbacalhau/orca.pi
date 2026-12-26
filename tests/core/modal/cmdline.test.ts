import { runInNewContext } from "node:vm";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  CombinedAutocompleteProvider,
  CURSOR_MARKER,
  type SlashCommand,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineCommand } from "../../../src/core/command/api.ts";
import { quitting } from "../../../src/core/execution/api.ts";
import {
  builtinCommands,
  createCmdMode,
  createShellMode,
} from "../../../src/core/modal/cmdline.ts";
import { registerCommand } from "../../../src/core/modal/registry.ts";
import type { ModeContext, VerbTable } from "../../../src/core/modal/types.ts";
import { styleThrough } from "../theme/stub.ts";

const ENTER = "\r";
const BACKSPACE = "\x7f";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";

/** Lets every pending microtask and timer-less continuation run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * SGR codes per role. Each wraps text in `ESC[<n>m … ESC[39m`, which
 * pi-tui's `visibleWidth` counts as zero columns, so width assertions hold
 * and every assertion can name the role it expects.
 */
const SGR: Record<string, string> = {
  blue: "34",
  accent: "36",
  text: "37",
};

const fg = vi.fn((color: string, text: string): string => {
  const code = SGR[color];
  // The real theme throws on a key it lacks; so does the stub.
  if (code === undefined) throw new Error(`unknown theme key: ${color}`);
  return `\x1b[${code}m${text}\x1b[39m`;
});

/** A dark theme, the one a mode's own hue draws under. */
const theme = {
  fg,
  style: styleThrough(fg),
  inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
} as unknown as Theme;

/** A light theme, under which a mode's own color is its pi fallback. */
const lightTheme = { ...theme, appearance: "light" } as Theme;

/** `text` as the stub draws a recognized command (One Dark's blue). */
const command = (text: string) => `\x1b[34m${text}\x1b[39m`;
/** `text` as the stub draws everything else (the `text` role). */
const plain = (text: string) => `\x1b[37m${text}\x1b[39m`;

/** Cursor position plus the fallback cell used when the editor is unfocused. */
const CURSOR = `${CURSOR_MARKER}\x1b[7m \x1b[27m`;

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
    target: {
      deliver: async (text) => {
        submitted.push(text);
        return true;
      },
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
  fg.mockClear();
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("orca.pi/modal-registry")
  ];
});

describe("createCmdMode", () => {
  it("renders exactly one line with the cursor as the last visible cell", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    expect(mode.render?.(80, theme)).toEqual([CURSOR]);
    expect(fg).not.toHaveBeenCalled();

    type(mode, "abc", mc);
    // No `:` prefix: the text alone, then the cursor.
    expect(mode.render?.(80, theme)).toEqual([`${plain("abc")}${CURSOR}`]);
    // visibleWidth("abc") + 1 is exactly enough for text plus cursor.
    expect(mode.render?.(4, theme)).toEqual([`${plain("abc")}${CURSOR}`]);
    // One column narrower, the reserved cursor column forces head-clipping
    // even though "abc" alone would fit: the most recent input stays.
    expect(mode.render?.(3, theme)).toEqual([`${plain("bc")}${CURSOR}`]);
  });

  it.each([
    // Budget 3 columns: the straddling 日 is dropped whole.
    ["counts columns, not chars, for wide characters", "日本", 4, "本"],
    // Budget 1 column: the whole "á" cluster drops, mark included, rather than
    // the accent surviving to render over the unrelated "b". Typed as a base
    // char, its combining acute, then "b", as a terminal delivers them.
    [
      "clips whole grapheme clusters, never orphaning a mark",
      "a\u0301b",
      2,
      "b",
    ],
    // A zero-width cluster costs no column, so a naive walk keeps it at the
    // head of the tail where it would attach to the chrome instead of text.
    ["never starts the tail with a zero-width cluster", "x\u200bab", 3, "ab"],
    ["keeps the cursor visible at width 1", "abc", 1, ""],
  ])("%s", (_label, typed, width, shown) => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, typed, mc);

    const lines = mode.render?.(width, theme) ?? [];
    expect(lines).toEqual([shown === "" ? CURSOR : `${plain(shown)}${CURSOR}`]);
    expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(width);
  });

  it("deletes the last char on backspace, and ignores it on an empty buffer", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "ab", mc);
    mode.handleInput(BACKSPACE, mc);
    expect(mode.render?.(80, theme)).toEqual([`${plain("a")}${CURSOR}`]);

    mode.handleInput(BACKSPACE, mc);
    const before = mc.renders;
    mode.handleInput(BACKSPACE, mc);

    expect(mode.render?.(80, theme)).toEqual([CURSOR]);
    expect(mc.renders).toBe(before);
    expect(mc.switched).toEqual([]);
    expect(mc.forwarded).toEqual([]);
  });
});

describe("cmd mode highlighting", () => {
  /** Seed the registry with `abort` and `quit`, as the substrate does. */
  const registerBuiltins = () => {
    for (const builtin of builtinCommands()) registerCommand(builtin);
  };

  /** A cmd mode entered with `text` typed into it. */
  function typedMode(text: string, provider?: AutocompleteProvider) {
    const mode = createCmdMode();
    const mc = modeContext(provider);
    mode.onEnter?.(mc);
    type(mode, text, mc);
    return { mode, mc };
  }

  it("draws a registry command name in the command color and the rest in text", () => {
    registerBuiltins();
    const { mode } = typedMode("abort x");

    expect(mode.render?.(80, theme)).toEqual([
      `${command("abort")}${plain(" x")}${CURSOR}`,
    ]);
    expect(fg).toHaveBeenCalledWith("blue", "abort");
  });

  it("draws a partial or unregistered name wholly in text", () => {
    const partial = typedMode("abor");
    expect(partial.mode.render?.(80, theme)).toEqual([
      `${plain("abor")}${CURSOR}`,
    ]);

    const unregistered = typedMode("abort");
    expect(unregistered.mode.render?.(80, theme)).toEqual([
      `${plain("abort")}${CURSOR}`,
    ]);
    expect(fg.mock.calls.every(([role]) => role === "text")).toBe(true);
  });

  it("draws a partial registry name wholly in text", () => {
    registerBuiltins();
    const { mode } = typedMode("abor");

    expect(mode.render?.(80, theme)).toEqual([`${plain("abor")}${CURSOR}`]);
  });

  it("styles whitespace as text, one call per maximal run", () => {
    registerBuiltins();
    // Dispatch trims the same line, so the highlight agrees with what Enter
    // runs.
    const { mode } = typedMode(" abort  x");

    expect(mode.render?.(80, theme)).toEqual([
      `${plain(" ")}${command("abort")}${plain("  x")}${CURSOR}`,
    ]);
  });

  it("highlights the previewed name a Tab selects", async () => {
    registerBuiltins();
    const { mode, mc } = typedMode("", piProvider());
    await flush();

    mode.handleInput(TAB, mc);

    expect(mode.render?.(80, theme)).toEqual([
      `${command("abort")}${plain(" ")}${CURSOR}`,
    ]);
  });

  it("clips the plain line first, then highlights what survives", () => {
    registerBuiltins();
    const { mode } = typedMode("abort x");

    // Budget 4 columns: the tail is `rt x`, the surviving part of `abort`.
    const narrow = mode.render?.(5, theme) ?? [];
    expect(narrow).toEqual([`${command("rt")}${plain(" x")}${CURSOR}`]);
    expect(visibleWidth(narrow[0] ?? "")).toBeLessThanOrEqual(5);

    // Budget 1 column: the name is clipped away entirely, so nothing is
    // drawn in the command color.
    fg.mockClear();
    const narrowest = mode.render?.(2, theme) ?? [];
    expect(narrowest).toEqual([`${plain("x")}${CURSOR}`]);
    expect(visibleWidth(narrowest[0] ?? "")).toBeLessThanOrEqual(2);
    expect(fg.mock.calls.every(([role]) => role === "text")).toBe(true);
  });

  it("falls back to pi's accent under a light theme", () => {
    registerBuiltins();
    const { mode } = typedMode("abort x");

    expect(mode.render?.(80, lightTheme)).toEqual([
      `\x1b[36mabort\x1b[39m${plain(" x")}${CURSOR}`,
    ]);
    expect(fg).toHaveBeenCalledWith("accent", "abort");
    expect(fg).not.toHaveBeenCalledWith("blue", expect.anything());
  });

  it("never styles a `!` line in cmd mode", () => {
    for (const line of ["!ls", "!!ls"]) {
      const { mode } = typedMode(line, piProvider());
      fg.mockClear();

      expect(mode.render?.(80, theme)).toEqual([`${line}${CURSOR}`]);
      expect(mode.render?.(3, theme)).toEqual([`ls${CURSOR}`]);
      expect(fg).not.toHaveBeenCalled();
    }
  });

  it("never styles the shell line, even for a registry name", () => {
    registerBuiltins();
    const mode = createShellMode();
    const mc = modeContext();
    mode.onEnter?.(mc);
    type(mode, "abort x", mc);
    fg.mockClear();

    expect(mode.render?.(80, theme)).toEqual([`abort x${CURSOR}`]);
    // Budget 3 columns: clipped exactly as before, still unstyled.
    expect(mode.render?.(4, theme)).toEqual([`t x${CURSOR}`]);
    expect(fg).not.toHaveBeenCalled();
  });

  it("keeps clipping wide characters by column with styling applied", () => {
    registerCommand({ name: "日本", execute: vi.fn() });
    const { mode } = typedMode("日本 x");

    expect(mode.render?.(80, theme)).toEqual([
      `${command("日本")}${plain(" x")}${CURSOR}`,
    ]);
    // Budget 4 columns: the straddling 日 is dropped whole, and what is
    // left of the name keeps its color.
    const lines = mode.render?.(5, theme) ?? [];
    expect(lines).toEqual([`${command("本")}${plain(" x")}${CURSOR}`]);
    expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(5);
  });

  /**
   * U+00A0, a Unicode space `isPrintable` admits and `\s` matches. Built from
   * its code point because the formatter unescapes an escape sequence for it
   * into an invisible character.
   */
  const NBSP = String.fromCodePoint(0xa0);

  it("never recognizes a name a Unicode space glues to its argument", () => {
    registerBuiltins();
    // Enter cuts the name at the first ASCII space only, so `abort<NBSP>x`
    // is one name, which `executeLine` reports as unknown.
    const { mode } = typedMode(`abort${NBSP}x`);

    expect(mode.render?.(80, theme)).toEqual([
      `${plain(`abort${NBSP}x`)}${CURSOR}`,
    ]);
    expect(fg.mock.calls.every(([role]) => role === "text")).toBe(true);
  });

  it("ignores Unicode whitespace at either end, as Enter's trim does", () => {
    registerBuiltins();
    const leading = typedMode(`${NBSP}abort`);
    expect(leading.mode.render?.(80, theme)).toEqual([
      `${plain(NBSP)}${command("abort")}${CURSOR}`,
    ]);

    const trailing = typedMode(`abort${NBSP}`);
    expect(trailing.mode.render?.(80, theme)).toEqual([
      `${command("abort")}${plain(NBSP)}${CURSOR}`,
    ]);
  });

  it("splits the words after the name on any whitespace, as a verb table's dispatcher does", () => {
    // `defineCommand`'s `words()` splits arguments on `/\s+/`, so
    // `switch<NBSP>main` dispatches the verb `switch`.
    registerCommand({
      name: "x",
      execute: vi.fn(),
      verbs: () => ({ names: ["switch", "help"] }),
    });
    const { mode } = typedMode(`x switch${NBSP}main`);

    expect(mode.render?.(80, theme)).toEqual([
      `${command("x")}${plain(" ")}${command("switch")}${plain(`${NBSP}main`)}${CURSOR}`,
    ]);
    expect(fg).toHaveBeenCalledWith("blue", "switch");
  });
});

describe("cmd mode pi-name highlighting", () => {
  /** A cmd mode entered with `text` typed into it. */
  function typedMode(text: string, provider?: AutocompleteProvider) {
    const mode = createCmdMode();
    const mc = modeContext(provider);
    mode.onEnter?.(mc);
    type(mode, text, mc);
    return { mode, mc };
  }

  const render = (mode: ReturnType<typeof createCmdMode>) =>
    mode.render?.(80, theme);

  it("draws a pi name in text until the provider confirms it, then in the command color", async () => {
    const { mode } = typedMode("reload", piProvider());

    expect(render(mode)).toEqual([`${plain("reload")}${CURSOR}`]);
    await flush();
    expect(render(mode)).toEqual([`${command("reload")}${CURSOR}`]);
    expect(fg).toHaveBeenCalledWith("blue", "reload");
  });

  it("keeps a confirmed name highlighted after a space and through its arguments", async () => {
    const { mode, mc } = typedMode("reload", piProvider());
    await flush();

    type(mode, " ", mc);
    await flush();
    // `/reload ` has no argument completions: the answer is null and the
    // request was not a naming one, yet the first token still stands.
    expect(render(mode)).toEqual([
      `${command("reload")}${plain(" ")}${CURSOR}`,
    ]);

    type(mode, "x", mc);
    await flush();
    expect(render(mode)).toEqual([
      `${command("reload")}${plain(" x")}${CURSOR}`,
    ]);
  });

  it("drops the confirmation as soon as the first token changes", async () => {
    const { mode, mc } = typedMode("reload", piProvider());
    await flush();

    mode.handleInput(BACKSPACE, mc);
    await flush();
    // `/reloa` lists `reload` as a fuzzy match, which is not a confirmation.
    expect(render(mode)).toEqual([`${plain("reloa")}${CURSOR}`]);

    type(mode, "d", mc);
    await flush();
    expect(render(mode)).toEqual([`${command("reload")}${CURSOR}`]);

    type(mode, "x", mc);
    await flush();
    expect(render(mode)).toEqual([`${plain("reloadx")}${CURSOR}`]);
  });

  it("needs a fresh confirmation once the first token has changed, or the line is re-entered", async () => {
    const { provider, pending } = deferredProvider();
    const { mode, mc } = typedMode("reload", provider);
    pending.at(-1)?.resolve({ items: [item("reload")], prefix: "/reload" });
    await flush();
    expect(render(mode)).toEqual([`${command("reload")}${CURSOR}`]);

    // The token changes and comes back before any answer lands: the old
    // confirmation is gone, so nothing lights until the provider says so.
    type(mode, "x", mc);
    mode.handleInput(BACKSPACE, mc);
    expect(render(mode)).toEqual([`${plain("reload")}${CURSOR}`]);
    pending.at(-1)?.resolve({ items: [item("reload")], prefix: "/reload" });
    await flush();
    expect(render(mode)).toEqual([`${command("reload")}${CURSOR}`]);

    // Re-entering starts from nothing, even for the same name.
    mode.onEnter?.(mc);
    type(mode, "reload", mc);
    expect(render(mode)).toEqual([`${plain("reload")}${CURSOR}`]);
  });

  it("never highlights a fuzzy match", async () => {
    const { mode } = typedMode("rel", piProvider());
    await flush();

    expect(labels(mode)).toEqual(["reload"]);
    expect(render(mode)).toEqual([`${plain("rel")}${CURSOR}`]);
    expect(fg).not.toHaveBeenCalledWith("blue", expect.anything());
  });

  it("ignores an answer for an earlier token that lands after a newer request", async () => {
    const { provider, pending } = deferredProvider();
    const { mode, mc } = typedMode("reload", provider);
    // The `/reload` request; typing the space makes it stale.
    const stale = pending.at(-1);

    type(mode, " ", mc);
    stale?.resolve({ items: [item("reload")], prefix: "/reload" });
    await flush();
    expect(render(mode)).toEqual([`${plain("reload ")}${CURSOR}`]);

    pending.at(-1)?.resolve(null);
    await flush();
    expect(render(mode)).toEqual([`${plain("reload ")}${CURSOR}`]);
    expect(fg).not.toHaveBeenCalledWith("blue", expect.anything());
  });

  it("highlights the previewed pi name a Tab selects", async () => {
    for (const builtin of builtinCommands()) registerCommand(builtin);
    const { mode, mc } = typedMode("", piProvider());
    await flush();

    // Rows: abort, quit, reload, model — the third is pi's `reload`.
    expect(labels(mode)).toEqual(["abort", "quit", "reload", "model"]);
    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);

    expect(render(mode)).toEqual([
      `${command("reload")}${plain(" ")}${CURSOR}`,
    ]);
  });

  it("never highlights a retained argument row previewed in the name position", async () => {
    const { provider, pending } = deferredProvider();
    const { mode, mc } = typedMode("model", provider);
    pending.at(-1)?.resolve({ items: [item("model")], prefix: "/model" });
    await flush();
    expect(render(mode)).toEqual([`${command("model")}${CURSOR}`]);

    type(mode, " ", mc);
    pending.at(-1)?.resolve({
      items: [item("anthropic/sonnet"), item("anthropic/opus")],
      prefix: "",
    });
    await flush();
    expect(labels(mode)).toEqual(["anthropic/sonnet", "anthropic/opus"]);

    mode.handleInput(BACKSPACE, mc);
    // The rows from the argument request stay up until the new answer lands;
    // Down previews the first of them where a name goes.
    mode.handleInput(DOWN, mc);
    fg.mockClear();
    expect(render(mode)).toEqual([`${plain("anthropic/sonnet ")}${CURSOR}`]);
    expect(fg.mock.calls.every(([role]) => role === "text")).toBe(true);

    // Committing that preview by typing confirms nothing either.
    type(mode, "x", mc);
    expect(render(mode)).toEqual([`${plain("anthropic/sonnet x")}${CURSOR}`]);
    expect(fg.mock.calls.every(([role]) => role === "text")).toBe(true);
  });

  it("keeps a confirmed name when a naming row is folded in as an argument", async () => {
    // `model-fast` is listed next to `model`, so the naming rows for
    // `/model` survive into the argument position until an answer lands.
    const provider = piProvider([
      ...piCommands(),
      { name: "model-fast", description: "Switch to the fast model" },
    ]);
    const { mode, mc } = typedMode("model", provider);
    await flush();
    expect(render(mode)).toEqual([`${command("model")}${CURSOR}`]);
    // Pi sorts by score; the exact name comes first.
    expect(labels(mode)).toEqual(["model", "model-fast"]);

    // No flush: the `/model abcdef` request is pending, and the naming
    // rows stay up. Down twice lands on the retained `model-fast` row,
    // which pi's `applyCompletion` folds in as an argument.
    type(mode, " abcdef", mc);
    mode.handleInput(DOWN, mc);
    mode.handleInput(DOWN, mc);
    expect(render(mode)).toEqual([
      `${command("model")}${plain(" model-fast")}${CURSOR}`,
    ]);

    // Folding the row by typing confirms nothing and clears nothing: the
    // first token is still `model`, which Enter would run.
    type(mode, "x", mc);
    fg.mockClear();
    expect(render(mode)).toEqual([
      `${command("model")}${plain(" model-fastx")}${CURSOR}`,
    ]);
    await flush();
    expect(render(mode)).toEqual([
      `${command("model")}${plain(" model-fastx")}${CURSOR}`,
    ]);
    expect(fg).toHaveBeenCalledWith("blue", "model");
    expect(fg).not.toHaveBeenCalledWith("blue", "model-fast");
  });

  it("keeps a registry name highlighted whatever the provider says", async () => {
    for (const builtin of builtinCommands()) registerCommand(builtin);
    const { mode, mc } = typedMode("quit", piProvider());

    expect(render(mode)).toEqual([`${command("quit")}${CURSOR}`]);
    await flush();
    expect(render(mode)).toEqual([`${command("quit")}${CURSOR}`]);

    type(mode, " now", mc);
    await flush();
    expect(render(mode)).toEqual([
      `${command("quit")}${plain(" now")}${CURSOR}`,
    ]);
  });

  it("keeps a confirmation through trailing Unicode whitespace and drops it once that whitespace joins the name", async () => {
    // U+00A0, built from its code point: the formatter would unescape an
    // escape sequence for it into an invisible character.
    const NBSP = String.fromCodePoint(0xa0);
    const { mode, mc } = typedMode("reload", piProvider());
    await flush();
    expect(render(mode)).toEqual([`${command("reload")}${CURSOR}`]);

    // Enter trims `reload<NBSP>` and runs `reload`: the first token stands,
    // before and after the provider answers for the new line.
    type(mode, NBSP, mc);
    expect(render(mode)).toEqual([
      `${command("reload")}${plain(NBSP)}${CURSOR}`,
    ]);
    await flush();
    expect(render(mode)).toEqual([
      `${command("reload")}${plain(NBSP)}${CURSOR}`,
    ]);

    // Enter would run `reload<NBSP>x`, an unknown name: the confirmation
    // goes as soon as the token changes, before any answer lands.
    type(mode, "x", mc);
    fg.mockClear();
    expect(render(mode)).toEqual([`${plain(`reload${NBSP}x`)}${CURSOR}`]);
    await flush();
    expect(render(mode)).toEqual([`${plain(`reload${NBSP}x`)}${CURSOR}`]);
    expect(fg.mock.calls.every(([role]) => role === "text")).toBe(true);
  });
});

describe("cmd mode verb highlighting", () => {
  /** A cmd mode entered with `text` typed into it. */
  function typedMode(text: string, provider?: AutocompleteProvider) {
    const mode = createCmdMode();
    const mc = modeContext(provider);
    mode.onEnter?.(mc);
    type(mode, text, mc);
    return { mode, mc };
  }

  const render = (mode: ReturnType<typeof createCmdMode>) =>
    mode.render?.(80, theme);

  /** A registry command whose definition exposes `table` through `verbs()`. */
  const registerVerbed = (name: string, table: () => VerbTable) => {
    registerCommand({ name, execute: vi.fn(), verbs: table });
  };

  const SWITCH: VerbTable = { names: ["switch", "help"] };

  it("draws the name and the first verb in the command color, the rest in text", () => {
    registerVerbed("x", () => SWITCH);
    const { mode } = typedMode("x switch main");

    expect(render(mode)).toEqual([
      `${command("x")}${plain(" ")}${command("switch")}${plain(" main")}${CURSOR}`,
    ]);
    expect(fg).toHaveBeenCalledWith("blue", "switch");
  });

  it("draws a partial or unknown verb in text", () => {
    registerVerbed("x", () => SWITCH);
    const { mode } = typedMode("x swi");

    expect(render(mode)).toEqual([`${command("x")}${plain(" swi")}${CURSOR}`]);
  });

  it("recognizes the built-in help verb", () => {
    registerVerbed("x", () => SWITCH);
    const { mode } = typedMode("x help");

    expect(render(mode)).toEqual([
      `${command("x")}${plain(" ")}${command("help")}${CURSOR}`,
    ]);
  });

  it("recognizes one verb level where the table has no more", () => {
    registerVerbed("x", () => SWITCH);
    const { mode } = typedMode("x switch switch");

    expect(render(mode)).toEqual([
      `${command("x")}${plain(" ")}${command("switch")}${plain(" switch")}${CURSOR}`,
    ]);
  });

  it("recognizes the verb of a verb that is a command of its own, by that one's table", () => {
    registerVerbed("x", () => ({
      names: ["tree", "pr", "save", "help"],
      under: {
        tree: SWITCH,
        pr: {
          names: ["show"],
          leadingArgument: (word) => /^#?\d+$/.test(word),
        },
      },
    }));
    expect(render(typedMode("x tree switch main").mode)).toEqual([
      `${command("x")}${plain(" ")}${command("tree")}${plain(" ")}${command("switch")}${plain(" main")}${CURSOR}`,
    ]);
    expect(render(typedMode("x pr #12 show").mode)).toEqual([
      `${command("x")}${plain(" ")}${command("pr")}${plain(" #12 ")}${command("show")}${CURSOR}`,
    ]);
    // A word that is no verb there, and a verb without a table of its own.
    expect(render(typedMode("x tree show").mode)).toEqual([
      `${command("x")}${plain(" ")}${command("tree")}${plain(" show")}${CURSOR}`,
    ]);
    expect(render(typedMode("x save switch").mode)).toEqual([
      `${command("x")}${plain(" ")}${command("save")}${plain(" switch")}${CURSOR}`,
    ]);
  });

  it("reads the live table on every frame", () => {
    let table: VerbTable = SWITCH;
    registerVerbed("x", () => table);
    const { mode } = typedMode("x switch");
    expect(render(mode)).toEqual([
      `${command("x")}${plain(" ")}${command("switch")}${CURSOR}`,
    ]);

    table = { names: ["help"] };
    expect(render(mode)).toEqual([
      `${command("x")}${plain(" switch")}${CURSOR}`,
    ]);
  });

  describe("with a leading argument", () => {
    const leadingArgument = vi.fn((word: string) => /^#?\d+$/.test(word));
    const PR: VerbTable = { names: ["show", "help"], leadingArgument };

    beforeEach(() => {
      leadingArgument.mockClear();
      registerVerbed("p", () => PR);
    });

    it("highlights only the name when there is no argument, never asking the predicate", () => {
      const bare = typedMode("p");
      expect(render(bare.mode)).toEqual([`${command("p")}${CURSOR}`]);

      const spaced = typedMode("p ");
      expect(render(spaced.mode)).toEqual([
        `${command("p")}${plain(" ")}${CURSOR}`,
      ]);

      // The Tab preview `p ` is the same line, built from the registry row.
      const { mode, mc } = typedMode("");
      expect(labels(mode)).toEqual(["p"]);
      mode.handleInput(TAB, mc);
      expect(render(mode)).toEqual([`${command("p")}${plain(" ")}${CURSOR}`]);

      expect(leadingArgument).not.toHaveBeenCalled();
    });

    it.each(["#123", "123"])(
      "skips the leading number %s and recognizes the verb after it",
      (number) => {
        const { mode } = typedMode(`p ${number} show`);

        expect(render(mode)).toEqual([
          `${command("p")}${plain(` ${number} `)}${command("show")}${CURSOR}`,
        ]);
        expect(leadingArgument).toHaveBeenCalledWith(number);
      },
    );

    it("highlights only the name when the number has no verb after it", () => {
      const { mode } = typedMode("p 123");

      expect(render(mode)).toEqual([
        `${command("p")}${plain(" 123")}${CURSOR}`,
      ]);
    });

    it("recognizes a verb in first position when the predicate declines it", () => {
      const { mode } = typedMode("p show 123");

      expect(render(mode)).toEqual([
        `${command("p")}${plain(" ")}${command("show")}${plain(" 123")}${CURSOR}`,
      ]);
      expect(leadingArgument).toHaveBeenCalledWith("show");
    });
  });

  it("highlights only the name of a registry command without a verb table", () => {
    for (const builtin of builtinCommands()) registerCommand(builtin);
    const { mode } = typedMode("abort switch");

    expect(render(mode)).toEqual([
      `${command("abort")}${plain(" switch")}${CURSOR}`,
    ]);
  });

  it("highlights only the name of a pi command", async () => {
    // The confirmation lands in a microtask; typing on before it would
    // cancel the request that carries it.
    const { mode, mc } = typedMode("model", piProvider());
    await flush();
    type(mode, " sonnet", mc);
    await flush();

    expect(render(mode)).toEqual([
      `${command("model")}${plain(" sonnet")}${CURSOR}`,
    ]);
  });

  it("highlights a Tab-previewed verb", async () => {
    const defined = defineCommand<unknown>({
      name: "x",
      description: "verbs",
      verbs: {
        switch: { usage: "<name>", description: "switch", run: () => {} },
      },
      help: () => {},
    });
    registerVerbed("x", () => ({ names: defined.verbs }));
    const provider = piProvider([
      { name: "x", getArgumentCompletions: defined.getArgumentCompletions },
    ]);
    const { mode, mc } = typedMode("x sw", provider);
    await flush();
    expect(labels(mode)).toEqual(["switch"]);
    expect(render(mode)).toEqual([`${command("x")}${plain(" sw")}${CURSOR}`]);

    mode.handleInput(TAB, mc);

    // Pi's applyCompletion replaces the argument prefix with no trailing space.
    expect(render(mode)).toEqual([
      `${command("x")}${plain(" ")}${command("switch")}${CURSOR}`,
    ]);
  });

  it("highlights only the surviving part of a verb clipped at the left edge", () => {
    registerVerbed("x", () => SWITCH);
    const { mode } = typedMode("x switch main");

    // Budget 8 columns: the tail is `tch main`; `x ` and `swi` are gone.
    const lines = mode.render?.(9, theme) ?? [];
    expect(lines).toEqual([`${command("tch")}${plain(" main")}${CURSOR}`]);
    expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(9);

    // Budget 4 columns: the verb is clipped away entirely.
    fg.mockClear();
    const narrower = mode.render?.(5, theme) ?? [];
    expect(narrower).toEqual([`${plain("main")}${CURSOR}`]);
    expect(fg.mock.calls.every(([role]) => role === "text")).toBe(true);
  });
});

describe("cmd mode execution", () => {
  it("parses name and trimmed args on enter, then pops to normal", () => {
    const execute = vi.fn();
    registerCommand({ name: "greet", execute });
    const mode = createCmdMode();
    const mc = modeContext();

    for (const line of ["greet hello world", "greet", "  greet  hi  "]) {
      mode.onEnter?.(mc);
      type(mode, line, mc);
      mode.handleInput(ENTER, mc);
    }

    expect(execute.mock.calls).toEqual([
      ["hello world", mc.ctx, mc.target],
      ["", mc.ctx, mc.target],
      ["hi", mc.ctx, mc.target],
    ]);
    expect(mc.switched).toEqual(["normal", "normal", "normal"]);
  });

  it("takes a `/` at the start of the open line as the one that opened it", () => {
    const execute = vi.fn();
    registerCommand({ name: "greet", execute });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "/greet a/b", mc);
    expect(mode.render?.(80, theme)).toEqual([
      `${command("greet")}${plain(" a/b")}${CURSOR}`,
    ]);
    mode.handleInput(ENTER, mc);

    expect(execute.mock.calls).toEqual([["a/b", mc.ctx, mc.target]]);
  });

  it("opens with `/`, and the shell line keeps a `/` at its start", () => {
    expect(createCmdMode().entryKey).toBe("/");
    const shell = createShellMode();
    const mc = modeContext();

    shell.onEnter?.(mc);
    type(shell, "/bin/ls", mc);
    shell.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual(["!/bin/ls"]);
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
    await flush();
    expect(mc.spy.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("boom"),
      "error",
    );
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
    await flush();
    expect(mc.spy.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("boom"),
      "error",
    );
  });
});

describe("cmd mode swallowing", () => {
  it("ignores arrows, printable runs, and control chords", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "ab", mc);
    const before = mc.renders;
    for (const data of ["\x1b[A", "hello", "\x1b[200~\x1b[201~", "\x01"]) {
      mode.handleInput(data, mc);
    }

    expect(mode.render?.(80, theme)).toEqual([`${plain("ab")}${CURSOR}`]);
    expect(mc.renders).toBe(before);
    expect(mc.switched).toEqual([]);
    expect(mc.forwarded).toEqual([]);
  });
});

describe("pasting into a line", () => {
  const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

  it("types a paste at the end of the command line as one line, and runs it only on enter", () => {
    const execute = vi.fn();
    registerCommand({ name: "greet", execute });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "greet ", mc);
    const before = mc.renders;
    mode.handleInput(paste("all\r\nof\tyou\x07\x1b[31m!"), mc);

    expect(mode.render?.(80, theme)).toEqual([
      `${command("greet")}${plain(" all of you!")}${CURSOR}`,
    ]);
    expect(mc.renders).toBeGreaterThan(before);
    expect(execute).not.toHaveBeenCalled();
    expect(mc.switched).toEqual([]);
    mode.handleInput(ENTER, mc);
    expect(execute.mock.calls).toEqual([["all of you!", mc.ctx, mc.target]]);
  });

  it("takes the `/` of a whole command line pasted into the empty one, and no other", () => {
    const execute = vi.fn();
    registerCommand({ name: "greet", execute });
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    mode.handleInput(paste("  //greet /a\n"), mc);
    mode.handleInput(paste("/b"), mc);
    mode.handleInput(ENTER, mc);

    expect(execute.mock.calls).toEqual([["/a /b", mc.ctx, mc.target]]);
  });

  it("asks for completions of what a paste made of the line", async () => {
    const mode = createCmdMode();
    const mc = modeContext(piProvider());

    mode.onEnter?.(mc);
    mode.handleInput(paste("/rel"), mc);
    await flush();

    expect(mode.menu?.()?.items.map((item) => item.label)).toEqual(["reload"]);
  });

  it("types a pasted blank as one", () => {
    const mode = createShellMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "echo", mc);
    mode.handleInput(paste("\t"), mc);
    type(mode, "hello", mc);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual(["!echo hello"]);
  });

  it("takes a pasted cluster off whole on backspace", () => {
    const mode = createShellMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    mode.handleInput(paste("echo \u{1f600}"), mc);
    mode.handleInput("\x7f", mc);
    mode.handleInput("x", mc);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual(["!echo x"]);
  });

  it("pastes into the shell line, whose `/` stays", () => {
    const mode = createShellMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    mode.handleInput(paste("/bin/ls\n-la"), mc);
    expect(mc.submitted).toEqual([]);
    mode.handleInput(ENTER, mc);

    expect(mc.submitted).toEqual(["!/bin/ls -la"]);
  });
});

describe("builtinCommands", () => {
  it("runs ctx.abort() for abort, and for quit without an editor aborts and asks Pi to shut down", () => {
    const run = (name: string) => {
      const spy = spiedCtx();
      builtinCommands()
        .find((command) => command.name === name)
        ?.execute("", spy as unknown as ExtensionContext, modeContext().target);
      return spy;
    };

    const abort = run("abort");
    expect(abort.abort).toHaveBeenCalledTimes(1);
    expect(abort.shutdown).not.toHaveBeenCalled();

    // Pi shuts down only once it is idle: the turn is aborted first.
    const quit = run("quit");
    expect(quit.abort).toHaveBeenCalledTimes(1);
    expect(quit.shutdown).toHaveBeenCalledTimes(1);
    expect(quit.abort.mock.invocationCallOrder[0]).toBeLessThan(
      quit.shutdown.mock.invocationCallOrder[0],
    );
    expect(quitting()).toBe(true);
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
      "unknown command: /rel",
      "error",
    );
    expect(mc.switched).toEqual(["normal"]);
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

    expect(execute).toHaveBeenCalledWith("now", mc.ctx, mc.target);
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
      "Quit pi now, stopping whatever runs",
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

    expect(mode.render?.(80, theme)).toEqual([
      `${command("abort")}${plain(" ")}${CURSOR}`,
    ]);
  });

  it("applies an argument completion through pi's own applyCompletion", async () => {
    const { mode, mc } = await entered();

    type(mode, "model o", mc);
    await flush();
    mode.handleInput(TAB, mc);

    expect(mode.render?.(80, theme)).toEqual([
      `${plain("model anthropic/opus")}${CURSOR}`,
    ]);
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
      `${plain("x merge feature into main")}${CURSOR}`,
    ]);
    mode.handleInput(ENTER, mc);
    await flush();
    expect(mc.submitted).toEqual(["/x merge feature into main"]);
  });

  it("commits the displayed line before a printable or backspace edits it", async () => {
    const { mode, mc } = await entered();

    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);
    mode.handleInput(TAB, mc);
    type(mode, "x", mc);
    await flush();

    // The preview `reload ` was committed by typing `x`: a name row folded
    // into the line confirms it.
    expect(mode.render?.(80, theme)).toEqual([
      `${command("reload")}${plain(" x")}${CURSOR}`,
    ]);
    expect(mode.menu?.()?.selected).toBe(-1);

    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
    const second = await entered();
    second.mode.handleInput(TAB, second.mc);
    second.mode.handleInput(TAB, second.mc);
    second.mode.handleInput(BACKSPACE, second.mc);
    await flush();

    expect(second.mode.render?.(80, theme)).toEqual([
      `${command("quit")}${CURSOR}`,
    ]);
    expect(labels(second.mode)).toEqual(["quit"]);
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
    expect(line()).toBe(plain("@src"));
  });

  it("preselects the first file of a command argument, and Tab accepts it", async () => {
    const { mode, mc, line } = await typing("model @ind");

    expect(labels(mode)).toEqual(["index.ts"]);
    expect(mode.menu?.()?.selected).toBe(0);
    expect(line()).toBe(plain("model @src/index.ts "));

    mode.handleInput(TAB, mc);
    await flush();

    // Folded into the line, `@` kept as pi's own editor would have sent it.
    expect(line()).toBe(plain("model @src/index.ts "));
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
    expect(line()).toBe(plain("model @src/index.ts "));
  });

  it("drops a preselection on an edit instead of folding it in", async () => {
    const { mode, mc, line } = await typing("model @sr");

    type(mode, "c", mc);
    expect(line()).toBe(plain("model @src"));
    mode.handleInput(BACKSPACE, mc);
    expect(line()).toBe(plain("model @sr"));
    await flush();

    // A selection the user moved to is folded, as any other is.
    mode.handleInput(DOWN, mc);
    type(mode, "x", mc);
    expect(line()).toBe(plain("model @src/index.ts x"));
  });

  it("completes a bash line's file to a bare path, quoted where needed", async () => {
    const { mode, mc, provider, line } = await typing("!cat @ind");

    // Asked for the text after `!`, with no `/` for the command branch.
    expect(provider.asked.at(-1)).toBe("cat @ind");
    expect(mode.menu?.()?.selected).toBe(0);

    mode.handleInput(TAB, mc);
    await flush();

    expect(line()).toBe("!cat src/index.ts ");
    mode.handleInput(ENTER, mc);
    expect(mc.submitted).toEqual(["!cat src/index.ts"]);

    // A path that needs quotes keeps them.
    const quoted = await typing("!cat @my");
    quoted.mode.handleInput(TAB, quoted.mc);
    await flush();
    expect(quoted.line()).toBe('!cat "my file.ts" ');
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
  it("renders the typed command without its `!`", () => {
    const mode = createShellMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    expect(mode.render?.(80, theme)).toEqual([CURSOR]);
    type(mode, "ls -la", mc);

    expect(mode.render?.(80, theme)).toEqual([`ls -la${CURSOR}`]);
    expect(fg).not.toHaveBeenCalled();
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
