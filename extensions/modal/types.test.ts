import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type {
  CommandDefinition,
  ModeContext,
  ModeDefinition,
} from "./types.ts";

const ctx = {} as unknown as ExtensionContext;
const theme = {} as unknown as Theme;

/** A ModeContext recording what a mode asked the editor to do. */
function modeContext(): ModeContext & {
  switched: string[];
  forwarded: string[];
  renders: number;
} {
  const switched: string[] = [];
  const forwarded: string[] = [];
  let renders = 0;
  return {
    ctx,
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
    expect(seen).toEqual(["a"]);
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
