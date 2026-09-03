import { runInNewContext } from "node:vm";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { builtinCommands, createCmdMode } from "../../../core/modal/cmdline.ts";
import { registerCommand } from "../../../core/modal/registry.ts";
import type { ModeContext } from "../../../core/modal/types.ts";

const theme = { inverse: (text: string) => text } as unknown as Theme;

/** The inverse-video cell the cmd line always ends with. */
const CURSOR = "\x1b[7m \x1b[0m";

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
function modeContext(): ModeContext & {
  spy: SpiedCtx;
  switched: string[];
  forwarded: string[];
  renders: number;
} {
  const spy = spiedCtx();
  const switched: string[] = [];
  const forwarded: string[] = [];
  let renders = 0;
  return {
    ctx: spy as unknown as ExtensionContext,
    spy,
    switched,
    forwarded,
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
  };
}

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

  it("appends printables and renders them behind the : prefix", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "abc", mc);

    expect(mode.render?.(80, theme)).toEqual([`:abc${CURSOR}`]);
    // One for onEnter plus one per keypress.
    expect(mc.renders).toBe(4);
    expect(mc.switched).toEqual([]);
  });

  it("renders exactly one line with the cursor as the last visible cell", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    expect(mode.render?.(80, theme)).toEqual([`:${CURSOR}`]);

    type(mode, "abc", mc);
    // visibleWidth(":abc") + 1 is exactly enough for text plus cursor.
    expect(mode.render?.(5, theme)).toEqual([`:abc${CURSOR}`]);
    // One column narrower, the reserved cursor column forces head-clipping
    // even though ":abc" alone would fit.
    expect(mode.render?.(4, theme)).toEqual([`abc${CURSOR}`]);
  });

  it("clips the head of a long buffer, keeping the most recent input", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "abcdefghij", mc);

    const lines = mode.render?.(5, theme) ?? [];
    expect(lines).toEqual([`ghij${CURSOR}`]);
    expect(visibleWidth(lines[0] ?? "")).toBe(5);
    expect(lines[0]).not.toContain(":");
    expect(lines[0]).not.toContain("a");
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
    type(mode, `${zeroWidthSpace}ab`, mc);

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

    expect(mode.render?.(80, theme)).toEqual([`:a${CURSOR}`]);
  });

  it("ignores backspace on an empty buffer", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    const before = mc.renders;
    mode.handleInput("\x7f", mc);

    expect(mode.render?.(80, theme)).toEqual([`:${CURSOR}`]);
    expect(mc.renders).toBe(before);
    expect(mc.switched).toEqual([]);
  });

  it("clears the buffer on re-entry", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "quit", mc);
    mode.onEnter?.(mc);

    expect(mode.render?.(80, theme)).toEqual([`:${CURSOR}`]);
  });

  it("keeps two instances independent", () => {
    const first = createCmdMode();
    const second = createCmdMode();
    const mc = modeContext();

    first.onEnter?.(mc);
    second.onEnter?.(mc);
    type(first, "one", mc);

    expect(first.render?.(80, theme)).toEqual([`:one${CURSOR}`]);
    expect(second.render?.(80, theme)).toEqual([`:${CURSOR}`]);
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

    expect(mode.render?.(80, theme)).toEqual([`:ab${CURSOR}`]);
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
