import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  type PickItem,
  pick,
  withoutTerminal,
} from "../../../src/core/picker/api.ts";
import type { PickerOutcome } from "../../../src/core/picker/component.ts";

const CR = "\r";

const items: PickItem[] = [
  { value: "alpha", label: "Option A", description: "first" },
  { value: "bravo", label: "Option B", description: "second" },
  { value: "charlie", label: "Gamma" },
];

/** A ctx whose `custom` ignores the factory and reports a canned outcome. */
function tuiCtx(outcome: PickerOutcome): ExtensionContext {
  return {
    mode: "tui",
    ui: { custom: () => Promise.resolve(outcome) },
  } as unknown as ExtensionContext;
}

const pickedOne: PickerOutcome = { kind: "picked", items: [items[1]] };
const pickedTwo: PickerOutcome = {
  kind: "picked",
  items: [items[0], items[2]],
};

describe("pick mode guard", () => {
  it("rejects outside TUI mode naming the actual mode", async () => {
    let sourceCalls = 0;
    const source = () => {
      sourceCalls += 1;
      return items;
    };
    const ctx = { mode: "rpc" } as unknown as ExtensionContext;
    await expect(pick(ctx, { title: "T", options: source })).rejects.toThrow(
      "rpc",
    );
    expect(sourceCalls).toBe(0);
  });
});

describe("pick outcome mapping", () => {
  it("maps cancelled to undefined in single and multi mode", async () => {
    for (const multi of [false, true]) {
      const result = await pick(tuiCtx({ kind: "cancelled" }), {
        title: "T",
        options: items,
        multi,
      });
      expect(result).toBeUndefined();
    }
  });

  it("maps a confirmed empty multi selection to [] rather than undefined", async () => {
    const result = await pick(tuiCtx({ kind: "picked", items: [] }), {
      title: "T",
      options: items,
      multi: true,
    });
    expect(result).toEqual([]);
  });

  it("rejects with the underlying error on the error outcome", async () => {
    const sentinel = new Error("boom");
    await expect(
      pick(tuiCtx({ kind: "error", error: sentinel }), {
        title: "T",
        options: items,
      }),
    ).rejects.toBe(sentinel);
  });
});

const theme = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
} as unknown as Theme;
const tui = { requestRender: () => {} } as unknown as TUI;

type Component = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
};
type Factory = (
  tui: TUI,
  theme: Theme,
  keybindings: unknown,
  done: (outcome: PickerOutcome) => void,
) => Component;

describe("pick component wiring", () => {
  it("feeds the resolved source into the real picker component", async () => {
    let component: Component | undefined;
    const ctx = {
      mode: "tui",
      ui: {
        custom: (factory: Factory) =>
          new Promise((resolve) => {
            component = factory(
              tui,
              theme,
              {},
              resolve as (outcome: PickerOutcome) => void,
            );
          }),
      },
    } as unknown as ExtensionContext;

    const result = pick(ctx, { title: "T", options: () => items });
    await new Promise((r) => setTimeout(r, 0));
    expect(component?.render(80).join("\n")).toContain(items[0].label);
    component?.handleInput?.(CR);
    await expect(result).resolves.toBe(items[0]);
    component?.dispose?.();
  });
});

describe("pick overloads", () => {
  it("infers the item, the array, and the union for a runtime-boolean multi", async () => {
    const single: PickItem | undefined = await pick(tuiCtx(pickedOne), {
      title: "T",
      options: items,
    });
    const many: PickItem[] | undefined = await pick(tuiCtx(pickedTwo), {
      title: "T",
      options: items,
      multi: true,
    });
    // A genuine runtime `boolean`, not a literal annotated as one: an
    // annotated `const flag: boolean = true` is narrowed back to `true` by
    // control-flow analysis and would resolve to the first overload. Only a
    // value tsc cannot narrow forces the third (union) overload.
    const flag: boolean = items.length > 1;
    const either: PickItem | PickItem[] | undefined = await pick(
      tuiCtx(pickedTwo),
      { title: "T", options: items, multi: flag },
    );

    expect(single).toBe(items[1]);
    expect(many).toEqual([items[0], items[2]]);
    expect(either).toEqual([items[0], items[2]]);
  });
});

describe("withoutTerminal", () => {
  it("answers one line where a client reads it, and throws where nobody does", () => {
    const notify = vi.fn();
    const ctx = (mode: string, hasUI: boolean) =>
      ({ mode, hasUI, ui: { notify } }) as unknown as ExtensionContext;
    expect(withoutTerminal(ctx("tui", true), "Type it")).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(withoutTerminal(ctx("rpc", true), "Type it")).toBe(true);
    expect(notify).toHaveBeenCalledExactlyOnceWith("Type it", "info");
    expect(() => withoutTerminal(ctx("print", false), "Type it")).toThrow(
      /^Type it \(requires TUI mode.*"print"/,
    );
  });
});
