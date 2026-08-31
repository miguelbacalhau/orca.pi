import { runInNewContext } from "node:vm";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { builtinCommands, createCmdMode } from "./cmdline.ts";
import { registerCommand } from "./registry.ts";
import type { ModeContext } from "./types.ts";

const theme = {} as unknown as Theme;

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

  it("appends printables and renders them behind the : prefix", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "abc", mc);

    expect(mode.render?.(80, theme)).toEqual([":abc"]);
    // One for onEnter plus one per keypress.
    expect(mc.renders).toBe(4);
    expect(mc.switched).toEqual([]);
  });

  it("clips a long buffer to the available width without an ellipsis", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "abcdefghij", mc);

    const lines = mode.render?.(5, theme) ?? [];
    // Truncation may append a reset sequence, which costs no visible width.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(":abcd");
    expect(lines[0]).not.toContain("e");
    expect(visibleWidth(lines[0] ?? "")).toBe(5);
  });

  it("deletes the last char on backspace", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "ab", mc);
    mode.handleInput("\x7f", mc);

    expect(mode.render?.(80, theme)).toEqual([":a"]);
  });

  it("ignores backspace on an empty buffer", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    const before = mc.renders;
    mode.handleInput("\x7f", mc);

    expect(mode.render?.(80, theme)).toEqual([":"]);
    expect(mc.renders).toBe(before);
    expect(mc.switched).toEqual([]);
  });

  it("clears the buffer on re-entry", () => {
    const mode = createCmdMode();
    const mc = modeContext();

    mode.onEnter?.(mc);
    type(mode, "quit", mc);
    mode.onEnter?.(mc);

    expect(mode.render?.(80, theme)).toEqual([":"]);
  });

  it("keeps two instances independent", () => {
    const first = createCmdMode();
    const second = createCmdMode();
    const mc = modeContext();

    first.onEnter?.(mc);
    second.onEnter?.(mc);
    type(first, "one", mc);

    expect(first.render?.(80, theme)).toEqual([":one"]);
    expect(second.render?.(80, theme)).toEqual([":"]);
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

    expect(mode.render?.(80, theme)).toEqual([":ab"]);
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
