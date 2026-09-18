import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
  createMenuComponent,
  type MenuOutcome,
} from "../../../src/core/menu/component.ts";
import type { MenuProperty } from "../../../src/core/menu/types.ts";

const ESC = "\u001b";
const CTRL_C = "\u0003";
const CR = "\r";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const LEFT = `${ESC}[D`;
const RIGHT = `${ESC}[C`;
const SPACE = " ";

/**
 * Like the picker's component tests, this needs no terminal: a `requestRender`
 * callback and a `fg`/`bold` theme are enough to drive the key contract, the
 * view switch, and outcome delivery. Visual layout stays the job of the
 * menu-demo manual procedure.
 */

const theme = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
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
    properties,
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
