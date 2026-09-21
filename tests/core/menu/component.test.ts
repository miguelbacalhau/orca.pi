import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
  createMenuComponent,
  type MenuOutcome,
} from "../../../src/core/menu/component.ts";
import type {
  MenuDefinition,
  MenuProperty,
} from "../../../src/core/menu/types.ts";
import { pagesFor } from "../../../src/core/menu/values.ts";

const ESC = "\u001b";
const CTRL_C = "\u0003";
const CR = "\r";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const LEFT = `${ESC}[D`;
const RIGHT = `${ESC}[C`;
const SPACE = " ";
const TAB = "\t";
const SHIFT_TAB = `${ESC}[Z`;

/**
 * Like the picker's component tests, this needs no terminal: a `requestRender`
 * callback and a `fg`/`bold` theme are enough to drive the key contract, the
 * view switch, and outcome delivery. Visual layout stays the job of the
 * menu-demo manual procedure.
 */

const theme = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
  inverse: (t: string) => `[${t}]`,
} as unknown as Theme;
const tui = { requestRender: () => {} } as unknown as TUI;

const properties: MenuProperty[] = [
  {
    key: "color",
    label: "Color",
    options: [
      { value: "red", label: "Red" },
      { value: "green", label: "Green", description: "leafy" },
      { value: "blue", label: "Blue" },
    ],
    default: "red",
  },
  {
    key: "sound",
    label: "Sound",
    options: [
      { value: "on", label: "On" },
      { value: "off", label: "Off" },
    ],
    default: "on",
    description: "play sounds",
  },
];

function openMenu(options?: {
  initialValues?: Record<string, string>;
  onChange?: (key: string, value: string) => void;
}) {
  const changes: Array<[string, string]> = [];
  const outcomes: MenuOutcome[] = [];
  const menu = createMenuComponent({
    tui,
    theme,
    title: "Demo settings",
    pages: pagesFor({ title: "Demo settings", file: "demo", properties }),
    initialValues: options?.initialValues ?? { color: "green", sound: "on" },
    onChange: (key, value) => {
      changes.push([key, value]);
      options?.onChange?.(key, value);
    },
    done: (outcome) => outcomes.push(outcome),
  });
  const view = () => menu.render(80).join("\n");
  return { menu, changes, outcomes, view };
}

describe("createMenuComponent", () => {
  it("renders every property with its initialValues entry, not the default", () => {
    const { view } = openMenu();
    const rendered = view();
    expect(rendered).toContain("Demo settings");
    expect(rendered).toContain("Color: green");
    expect(rendered).toContain("Sound: on");
    expect(rendered).not.toContain("Color: red");
    expect(rendered).not.toContain("[ ]");
  });

  it("substitutes nothing for an unknown or absent initialValues entry", () => {
    const { view } = openMenu({ initialValues: { color: "chartreuse" } });
    const rendered = view();
    // A stored value no longer among the declared options is still shown
    // verbatim: normalization belongs to the caller's effectiveValues.
    expect(rendered).toContain("Color: chartreuse");
    expect(rendered).not.toContain("Color: red");
    // An absent entry breaks the caller's completeness contract; the component
    // shows it as-is rather than filling in the default or a blank.
    expect(rendered).toContain("Sound: undefined");
    expect(rendered).not.toContain("Sound: on");
  });

  it("cycles the highlighted property in place, keeping the highlight", () => {
    const { menu, changes, outcomes, view } = openMenu();
    menu.handleInput?.(RIGHT);
    expect(changes).toEqual([["color", "blue"]]);
    expect(view()).toContain("Color: blue");
    expect(view()).toContain("Sound: on");

    // Still on `color`: the second cycle wraps past the last option.
    menu.handleInput?.(RIGHT);
    expect(changes.at(-1)).toEqual(["color", "red"]);
    expect(view()).toContain("Color: red");

    // Space and left advance the same way as right.
    menu.handleInput?.(SPACE);
    expect(changes.at(-1)).toEqual(["color", "green"]);
    menu.handleInput?.(LEFT);
    expect(changes.at(-1)).toEqual(["color", "blue"]);
    expect(view()).toContain("Color: blue");

    expect(outcomes).toEqual([]);
  });

  it("cycles the property the user navigated to", () => {
    const { menu, changes, view } = openMenu();
    menu.handleInput?.(DOWN);
    menu.handleInput?.(RIGHT);
    expect(changes).toEqual([["sound", "off"]]);
    expect(view()).toContain("Sound: off");
    expect(view()).toContain("Color: green");
  });

  it("drills in with the current option marked, chooses, and returns", () => {
    const { menu, changes, view } = openMenu();
    menu.handleInput?.(CR);
    const drill = view();
    expect(drill).toContain("[x] Green");
    expect(drill).toContain("[ ] Red");
    expect(drill).toContain("[ ] Blue");
    expect(drill).not.toContain("Sound: on");

    menu.handleInput?.(DOWN);
    menu.handleInput?.(CR);
    expect(changes).toEqual([["color", "blue"]]);
    const back = view();
    expect(back).toContain("Color: blue");
    expect(back).toContain("Sound: on");
    expect(back).not.toContain("[x]");
    expect(back).not.toContain("[ ]");
  });

  it("drill-in navigation wraps and the highlight starts on the current option", () => {
    const { menu, changes, view } = openMenu();
    menu.handleInput?.(CR);
    // Highlight starts on "green" (index 1); up moves to "red".
    menu.handleInput?.(UP);
    menu.handleInput?.(CR);
    expect(changes).toEqual([["color", "red"]]);
    expect(view()).toContain("Color: red");
  });

  it("writes on a drill-in choice even when the option is already current", () => {
    const { menu, changes, view } = openMenu();
    menu.handleInput?.(CR);
    menu.handleInput?.(CR);
    expect(changes).toEqual([["color", "green"]]);
    expect(view()).toContain("Color: green");
    expect(view()).not.toContain("[x]");
  });

  it("backs out of drill-in on esc without changing anything", () => {
    const { menu, changes, outcomes, view } = openMenu();
    menu.handleInput?.(CR);
    menu.handleInput?.(DOWN);
    menu.handleInput?.(ESC);
    expect(changes).toEqual([]);
    expect(outcomes).toEqual([]);
    const back = view();
    expect(back).toContain("Color: green");
    expect(back).not.toContain("[x]");
  });

  it("backs out of drill-in on ctrl+c rather than closing the menu", () => {
    const { menu, changes, outcomes, view } = openMenu();
    menu.handleInput?.(CR);
    menu.handleInput?.(CTRL_C);
    expect(changes).toEqual([]);
    expect(outcomes).toEqual([]);
    expect(view()).toContain("Color: green");
  });

  it("discards a cycle whose onChange throws and reports it once", () => {
    const boom = new Error("boom");
    const { menu, changes, outcomes, view } = openMenu({
      onChange: () => {
        throw boom;
      },
    });
    menu.handleInput?.(RIGHT);
    expect(view()).toContain("Color: green");
    expect(outcomes).toEqual([{ kind: "error", error: boom }]);

    menu.handleInput?.(RIGHT);
    menu.handleInput?.(CR);
    menu.handleInput?.(ESC);
    expect(changes).toEqual([["color", "blue"]]);
    expect(outcomes).toHaveLength(1);
    expect(view()).toContain("Color: green");
  });

  it("discards a drill-in choice whose onChange throws", () => {
    const boom = new Error("boom");
    const { menu, outcomes, view } = openMenu({
      onChange: () => {
        throw boom;
      },
    });
    menu.handleInput?.(CR);
    menu.handleInput?.(DOWN);
    menu.handleInput?.(CR);
    expect(outcomes).toEqual([{ kind: "error", error: boom }]);
    // The display stays on the persisted value: still the drill list, still
    // marking "green".
    expect(view()).toContain("[x] Green");

    menu.handleInput?.(ESC);
    expect(outcomes).toHaveLength(1);
    expect(view()).toContain("[x] Green");
  });

  it("closes on esc at menu level and then ignores input", () => {
    const { menu, changes, outcomes, view } = openMenu();
    menu.handleInput?.(ESC);
    expect(outcomes).toEqual([{ kind: "closed" }]);
    menu.handleInput?.(ESC);
    menu.handleInput?.(RIGHT);
    expect(outcomes).toHaveLength(1);
    expect(changes).toEqual([]);
    expect(view()).toContain("Color: green");
  });

  it("closes on ctrl+c at menu level", () => {
    const { menu, outcomes } = openMenu();
    menu.handleInput?.(CTRL_C);
    expect(outcomes).toEqual([{ kind: "closed" }]);
  });
});

/** Two tabs: a list holding `sound`, and a grid of color and size cells. */
const size: MenuProperty = {
  key: "size",
  label: "Size",
  options: [
    { value: "s", label: "S" },
    { value: "m", label: "M" },
  ],
  default: "s",
};
const shade: MenuProperty = { ...properties[0], key: "shade", label: "Shade" };
const tabbed: MenuDefinition = {
  title: "Tabbed",
  file: "tabbed",
  properties: [...properties, size, shade],
  tabs: [
    { title: "General", keys: ["sound"] },
    {
      title: "Grid",
      columns: ["Color", "Size"],
      rows: [
        { label: "First", keys: ["color", "size"] },
        { label: "Second", keys: ["shade"] },
      ],
    },
  ],
};

function openTabbed(
  onChange: (key: string, value: string) => void | Promise<void> = () => {},
) {
  const changes: Array<[string, string]> = [];
  const outcomes: MenuOutcome[] = [];
  const renders: number[] = [];
  const menu = createMenuComponent({
    tui: {
      requestRender: () => renders.push(1),
    } as unknown as TUI,
    theme,
    title: "Tabbed",
    pages: pagesFor(tabbed),
    initialValues: { sound: "on", color: "green", size: "s", shade: "red" },
    onChange: (key, value) => {
      changes.push([key, value]);
      return onChange(key, value);
    },
    done: (outcome) => outcomes.push(outcome),
  });
  const view = () => menu.render(80).join("\n");
  return { menu, changes, outcomes, renders, view };
}

describe("createMenuComponent tabs and grids", () => {
  it("draws a tab bar and switches pages with tab and shift+tab", () => {
    const { menu, view } = openTabbed();
    expect(view()).toContain("General │ Grid");
    expect(view()).toContain("Sound: on");
    expect(view()).not.toContain("First");

    menu.handleInput?.(TAB);
    expect(view()).toContain("Color");
    expect(view()).toMatch(/First\s+\[green\]\s+s/);
    expect(view()).not.toContain("Sound: on");

    menu.handleInput?.(SHIFT_TAB);
    expect(view()).toContain("Sound: on");
    menu.handleInput?.(SHIFT_TAB);
    expect(view()).toContain("First");
  });

  it("moves between grid columns with ←→ and cycles only with space", () => {
    const { menu, changes, view } = openTabbed();
    menu.handleInput?.(TAB);
    menu.handleInput?.(RIGHT);
    expect(changes).toEqual([]);
    expect(view()).toMatch(/green\s+\[s\]/);

    menu.handleInput?.(SPACE);
    expect(changes).toEqual([["size", "m"]]);
    expect(view()).toContain("[m]");

    // Clamped at the last column; a shorter row clamps the column too.
    menu.handleInput?.(RIGHT);
    menu.handleInput?.(DOWN);
    menu.handleInput?.(SPACE);
    expect(changes.at(-1)).toEqual(["shade", "green"]);
    menu.handleInput?.(LEFT);
    menu.handleInput?.(UP);
    menu.handleInput?.(CR);
    expect(view()).toContain("[x] Green");
  });

  it("keeps each tab's cursor across switches", () => {
    const { menu, changes } = openTabbed();
    menu.handleInput?.(TAB);
    menu.handleInput?.(DOWN);
    menu.handleInput?.(TAB);
    menu.handleInput?.(TAB);
    menu.handleInput?.(SPACE);
    expect(changes).toEqual([["shade", "green"]]);
  });

  it("shows an asynchronous write once it lands and replays input queued meanwhile", async () => {
    let land: () => void = () => {};
    const { menu, changes, outcomes, renders, view } = openTabbed(
      () =>
        new Promise<void>((resolve) => {
          land = resolve;
        }),
    );
    menu.handleInput?.(CR);
    menu.handleInput?.(DOWN);
    menu.handleInput?.(CR);
    expect(changes).toEqual([["sound", "off"]]);
    expect(view()).toContain("[x] On");

    // Queued, not applied to the drill view the write is about to leave.
    menu.handleInput?.(SPACE);
    menu.handleInput?.(ESC);
    expect(changes).toHaveLength(1);
    expect(outcomes).toEqual([]);

    const before = renders.length;
    land();
    await Promise.resolve();
    await Promise.resolve();
    expect(renders.length).toBeGreaterThan(before);
    expect(view()).not.toContain("[x]");
    // The queued space started a second write, which holds the esc back.
    expect(changes).toEqual([
      ["sound", "off"],
      ["sound", "on"],
    ]);
    expect(view()).toContain("Sound: off");
    expect(outcomes).toEqual([]);

    land();
    await Promise.resolve();
    await Promise.resolve();
    expect(view()).toContain("Sound: on");
    expect(outcomes).toEqual([{ kind: "closed" }]);
  });

  it("reports a rejected asynchronous write as the single error outcome", async () => {
    const boom = new Error("boom");
    const { menu, outcomes, view } = openTabbed(() => Promise.reject(boom));
    menu.handleInput?.(SPACE);
    await Promise.resolve();
    await Promise.resolve();
    expect(outcomes).toEqual([{ kind: "error", error: boom }]);
    expect(view()).toContain("Sound: on");
  });
});
