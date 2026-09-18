import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
  createPickerComponent,
  type PickerOutcome,
} from "../../../src/core/picker/component.ts";
import type { PickItem } from "../../../src/core/picker/types.ts";

const ESC = "\u001b";
const CR = "\r";
const TAB = "\t";
const BACKSPACE = "\u007f";
const UP = `${ESC}[A`;
const EMOJI = "\u{1f600}";
const DOWN = `${ESC}[B`;

/**
 * The component is terminal-bound but not terminal-dependent: it only needs a
 * `requestRender` callback and a `fg`/`bold` theme, so the loading swap, key
 * contract, and outcome delivery are all checkable here. Visual layout stays
 * the job of the picker-demo manual procedure.
 */

const theme = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
} as unknown as Theme;
const tui = { requestRender: () => {} } as unknown as TUI;

const items: PickItem[] = [
  { value: "alpha", label: "Option A", description: "first" },
  { value: "bravo", label: "Option B", description: "second" },
  { value: "charlie", label: "Gamma" },
];

function openPicker(multi: boolean, promise: Promise<PickItem[]>) {
  const outcomes: PickerOutcome[] = [];
  const picker = createPickerComponent({
    tui,
    theme,
    title: "Pick",
    items: promise,
    multi,
    done: (outcome) => outcomes.push(outcome),
  });
  return { picker, outcomes };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("createPickerComponent", () => {
  it("loading -> list, filter in all three key encodings, single confirm", async () => {
    const { picker, outcomes } = openPicker(false, Promise.resolve(items));
    expect(picker.render(80).join("\n")).toContain("Loading");
    await tick();
    expect(picker.render(80).join("\n")).toContain("Option A");
    picker.handleInput?.("g");
    expect(picker.render(80).join("\n")).toContain("filter: g");
    expect(picker.render(80).join("\n")).toContain("Gamma");
    expect(picker.render(80).join("\n")).not.toContain("Option A");
    picker.handleInput?.(`${ESC}[120u`);
    expect(picker.render(80).join("\n")).toContain("filter: gx");
    expect(picker.render(80).join("\n")).toContain("no matching items");
    picker.handleInput?.(BACKSPACE);
    expect(picker.render(80).join("\n")).toContain("filter: g");
    picker.handleInput?.(`${ESC}[27;1;97~`);
    expect(picker.render(80).join("\n")).toContain("filter: ga");
    picker.handleInput?.(BACKSPACE);
    picker.handleInput?.(BACKSPACE);
    expect(picker.render(80).join("\n")).toContain("type to filter");
    picker.handleInput?.(CR);
    expect(outcomes).toEqual([{ kind: "picked", items: [items[0]] }]);
    picker.dispose?.();
  });

  it("space is filter input", async () => {
    const { picker, outcomes } = openPicker(false, Promise.resolve(items));
    await tick();
    picker.handleInput?.("n");
    picker.handleInput?.(" ");
    picker.handleInput?.("B");
    expect(picker.render(80).join("\n")).toContain("filter: n B");
    picker.handleInput?.(CR);
    expect(outcomes).toEqual([{ kind: "picked", items: [items[1]] }]);
    picker.dispose?.();
  });

  it("backspace removes a whole astral character, leaving no surrogate", async () => {
    const { picker, outcomes } = openPicker(false, Promise.resolve(items));
    await tick();
    picker.handleInput?.("g");
    picker.handleInput?.(EMOJI);
    picker.handleInput?.(`${ESC}[128513u`);
    expect(picker.render(80).join("\n")).toContain(
      `filter: g${EMOJI}\u{1f601}`,
    );
    picker.handleInput?.(BACKSPACE);
    picker.handleInput?.(BACKSPACE);
    const rendered = picker.render(80).join("\n");
    expect(rendered).toContain("filter: g");
    expect(rendered).not.toContain("\ud83d");
    expect(rendered).toContain("Gamma");
    picker.handleInput?.(CR);
    expect(outcomes).toEqual([{ kind: "picked", items: [items[2]] }]);
    picker.dispose?.();
  });

  it("multi toggles, keeps highlight, confirms in list order", async () => {
    const { picker, outcomes } = openPicker(true, Promise.resolve(items));
    await tick();
    expect(picker.render(80).join("\n")).toContain("[ ] Option A");
    picker.handleInput?.(DOWN);
    picker.handleInput?.(TAB);
    const out = picker.render(80).join("\n");
    expect(out).toContain("[x] Option B");
    expect(out).toContain("→ [x] Option B");
    picker.handleInput?.(UP);
    picker.handleInput?.(TAB);
    picker.handleInput?.(CR);
    expect(outcomes).toEqual([{ kind: "picked", items: [items[0], items[1]] }]);
    picker.dispose?.();
  });

  it("multi confirms an empty set", async () => {
    const { picker, outcomes } = openPicker(true, Promise.resolve(items));
    await tick();
    picker.handleInput?.(CR);
    expect(outcomes).toEqual([{ kind: "picked", items: [] }]);
    picker.dispose?.();
  });

  it("multi ignores the filter when confirming", async () => {
    const { picker, outcomes } = openPicker(true, Promise.resolve(items));
    await tick();
    picker.handleInput?.(TAB);
    picker.handleInput?.("z");
    expect(picker.render(80).join("\n")).toContain("no matching items");
    picker.handleInput?.(CR);
    expect(outcomes).toEqual([{ kind: "picked", items: [items[0]] }]);
    picker.dispose?.();
  });

  it("esc cancels during loading and blocks later resolution", async () => {
    let resolve: ((v: PickItem[]) => void) | undefined;
    const p = new Promise<PickItem[]>((r) => {
      resolve = r;
    });
    const { picker, outcomes } = openPicker(false, p);
    picker.handleInput?.(ESC);
    expect(outcomes).toEqual([{ kind: "cancelled" }]);
    resolve?.(items);
    await tick();
    expect(outcomes).toHaveLength(1);
    picker.dispose?.();
  });

  it("esc cancels from the list", async () => {
    const { picker, outcomes } = openPicker(false, Promise.resolve(items));
    await tick();
    picker.handleInput?.(ESC);
    expect(outcomes).toEqual([{ kind: "cancelled" }]);
    picker.dispose?.();
  });

  it("reports the error outcome on rejection", async () => {
    const boom = new Error("boom");
    const { picker, outcomes } = openPicker(false, Promise.reject(boom));
    await tick();
    expect(outcomes).toEqual([{ kind: "error", error: boom }]);
    picker.dispose?.();
  });

  it("ignores a rejection after cancel", async () => {
    let reject: ((e: unknown) => void) | undefined;
    const p = new Promise<PickItem[]>((_r, rj) => {
      reject = rj;
    });
    const { picker, outcomes } = openPicker(false, p);
    picker.handleInput?.(ESC);
    reject?.(new Error("late"));
    await tick();
    expect(outcomes).toEqual([{ kind: "cancelled" }]);
    picker.dispose?.();
  });

  it("single-mode enter is a no-op on an empty filtered list", async () => {
    const { picker, outcomes } = openPicker(false, Promise.resolve(items));
    await tick();
    picker.handleInput?.("z");
    picker.handleInput?.(CR);
    expect(outcomes).toEqual([]);
    picker.dispose?.();
  });

  it("tab is a no-op in single mode", async () => {
    const { picker } = openPicker(false, Promise.resolve(items));
    await tick();
    picker.handleInput?.(TAB);
    expect(picker.render(80).join("\n")).not.toContain("[ ]");
    picker.dispose?.();
  });
});
