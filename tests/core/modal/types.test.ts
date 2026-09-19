import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { modeByName, registerMode } from "../../../src/core/modal/registry.ts";
import type {
  CommandDefinition,
  ModeContext,
  ModeDefinition,
  ModeMenu,
  Screen,
} from "../../../src/core/modal/types.ts";

const ctx = {} as unknown as ExtensionContext;
const theme = {} as unknown as Theme;

/** A ModeContext recording what a mode asked the editor to do. */
function modeContext(provider?: AutocompleteProvider): ModeContext & {
  switched: string[];
  forwarded: string[];
  submitted: string[];
  renders: number;
} {
  const switched: string[] = [];
  const forwarded: string[] = [];
  const submitted: string[] = [];
  let renders = 0;
  return {
    ctx,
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

describe("ModeDefinition", () => {
  it("needs only a name and handleInput", () => {
    const seen: string[] = [];
    const minimal: ModeDefinition = {
      name: "minimal",
      handleInput: (data) => {
        seen.push(data);
      },
    };

    const mode = modeContext();
    minimal.handleInput("a", mode);

    expect(minimal.name).toBe("minimal");
    expect(minimal.entryKey).toBeUndefined();
    expect(minimal.onEnter).toBeUndefined();
    expect(minimal.render).toBeUndefined();
    expect(minimal.renderAbove).toBeUndefined();
    expect(minimal.renderScreen).toBeUndefined();
    expect(minimal.menu).toBeUndefined();
    expect(seen).toEqual(["a"]);
  });

  it("may draw a full-height screen sized by the editor", () => {
    const screened: ModeDefinition = {
      name: "screened",
      handleInput: () => {},
      renderScreen: (width, height) => [`${width}x${height}`],
    };

    expect(screened.renderScreen?.(80, 24, theme)).toEqual(["80x24"]);
  });
});

describe("Screen", () => {
  it("needs only handleInput and render", () => {
    const seen: string[] = [];
    const minimal: Screen = {
      handleInput: (data) => {
        seen.push(data);
      },
      render: (width, height) => [`${width}x${height}`],
    };

    minimal.handleInput("j", modeContext());

    expect(minimal.onEnter).toBeUndefined();
    expect(minimal.onExit).toBeUndefined();
    expect(minimal.onEscape).toBeUndefined();
    expect(seen).toEqual(["j"]);
    expect(minimal.render(10, 2, theme)).toEqual(["10x2"]);
  });

  it("may float a menu: rows with optional descriptions and a selection", () => {
    const rows: ModeMenu = {
      items: [
        { label: "abort", description: "Abort the agent" },
        { label: "quit" },
      ],
      selected: 1,
    };
    const listing: ModeDefinition = {
      name: "listing",
      handleInput: () => {},
      menu: () => rows,
    };
    const silent: ModeDefinition = {
      name: "silent",
      handleInput: () => {},
      menu: () => undefined,
    };

    expect(listing.menu?.()).toBe(rows);
    expect(listing.menu?.()?.items[1]?.description).toBeUndefined();
    expect(silent.menu?.()).toBeUndefined();
  });

  it("carries an entry key, an onEnter hook, and a render surface when full", () => {
    const full: ModeDefinition = {
      name: "full",
      entryKey: "f",
      onEnter: (mode) => {
        mode.requestRender();
      },
      handleInput: (data, mode) => {
        mode.passthrough(data);
        mode.switchTo("normal");
      },
      render: (width) => [`w=${width}`],
    };

    const mode = modeContext();
    full.onEnter?.(mode);
    full.handleInput("x", mode);

    expect(full.entryKey).toBe("f");
    expect(mode.renders).toBe(1);
    expect(mode.forwarded).toEqual(["x"]);
    expect(mode.switched).toEqual(["normal"]);
    expect(full.render?.(10, theme)).toEqual(["w=10"]);
  });
});

describe("ModeDefinition color + content-in-chrome render (v2)", () => {
  // The registry is globalThis-anchored and outlives module reloads; clear
  // the anchor so this fixture never leaks into other suites.
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
  });

  it("registers a mode declaring a semantic color and content lines", () => {
    const colored: ModeDefinition = {
      name: "colored",
      entryKey: "c",
      color: "accent",
      handleInput: () => {},
      render: (width) => [`content within ${width} cols`, "second line"],
    };

    registerMode(colored);

    expect(modeByName("colored")).toBe(colored);
    expect(modeByName("colored")?.color).toBe("accent");
    expect(colored.render?.(24, theme)).toEqual([
      "content within 24 cols",
      "second line",
    ]);
  });

  it("leaves color optional so delivered definitions stay valid", () => {
    const plain: ModeDefinition = { name: "plain", handleInput: () => {} };
    expect(plain.color).toBeUndefined();
  });

  it("constrains color to ThemeColor, rejecting literal codes and unknown names", () => {
    // Typecheck-level fixture: each directive below is only satisfied while
    // `color` stays the imported `ThemeColor` union. Widening it to `string`
    // turns them into "unused '@ts-expect-error' directive" typecheck errors.
    const ansi: ModeDefinition = {
      name: "ansi",
      // @ts-expect-error a literal ANSI code is not a semantic ThemeColor
      color: "\x1b[34m",
      handleInput: () => {},
    };
    const unknownName: ModeDefinition = {
      name: "unknown-name",
      // @ts-expect-error "blue" is a paint name, not a member of ThemeColor
      color: "blue",
      handleInput: () => {},
    };

    expect(ansi.color).toBe("\x1b[34m");
    expect(unknownName.color).toBe("blue");
  });
});

describe("ModeContext", () => {
  it("supplies submit and the provider pi installed, undefined until it has", () => {
    const provider = {
      getSuggestions: async () => null,
      applyCompletion: (
        lines: string[],
        cursorLine: number,
        cursorCol: number,
      ) => ({
        lines,
        cursorLine,
        cursorCol,
      }),
    };
    const bare = modeContext();
    const wired = modeContext(provider);
    const sender: ModeDefinition = {
      name: "sender",
      handleInput: (data, mode) => {
        mode.submit(`/${data}`);
      },
    };

    sender.handleInput("reload", wired);

    expect(bare.autocomplete).toBeUndefined();
    expect(wired.autocomplete).toBe(provider);
    expect(wired.submitted).toEqual(["/reload"]);
  });
});

describe("CommandDefinition", () => {
  it("takes an optional description and executes with args and the context", async () => {
    const calls: Array<{ args: string; ctx: ExtensionContext }> = [];
    const described: CommandDefinition = {
      name: "described",
      description: "does a thing",
      execute: (args, commandCtx) => {
        calls.push({ args, ctx: commandCtx });
      },
    };
    const bare: CommandDefinition = {
      name: "bare",
      execute: async () => {
        calls.push({ args: "async", ctx });
      },
    };

    described.execute("one two", ctx);
    await bare.execute("", ctx);

    expect(described.description).toBe("does a thing");
    expect(bare.description).toBeUndefined();
    expect(calls).toEqual([
      { args: "one two", ctx },
      { args: "async", ctx },
    ]);
  });
});
