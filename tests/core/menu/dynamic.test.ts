import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import {
  getSetting,
  setSetting,
  setSettings,
  storedSettings,
} from "../../../src/core/menu/api.ts";
import {
  createMenuComponent,
  type MenuOutcome,
} from "../../../src/core/menu/component.ts";
import type {
  MenuDefinition,
  MenuOption,
} from "../../../src/core/menu/types.ts";
import {
  choicesOf,
  effectiveValue,
  effectiveValues,
  pagesFor,
  readerOf,
} from "../../../src/core/menu/values.ts";

/**
 * A property whose options depend on another's value: an engine, and the
 * fuel that engine takes. Everything a dynamic property changes is pinned
 * here: the effective value, the direct setters, and the menu itself.
 */

const option = (value: string): MenuOption => ({ value, label: value });
const fuels: Record<string, string[]> = {
  petrol: ["auto", "regular", "premium"],
  electric: ["auto", "fast", "slow"],
};
const def: MenuDefinition = {
  title: "Car",
  file: "car",
  properties: [
    {
      key: "engine",
      label: "Engine",
      options: ["petrol", "electric"].map(option),
      default: "petrol",
    },
    {
      key: "fuel",
      label: "Fuel",
      // The declaration lists every option any engine offers.
      options: ["auto", "regular", "premium", "fast", "slow"].map(option),
      default: "auto",
      dynamic: (value) => ({
        options: (fuels[value("engine")] ?? ["auto"]).map(option),
        default: "auto",
      }),
    },
  ],
  tabs: [
    {
      title: "Car",
      columns: ["Engine", "Fuel"],
      rows: [{ label: "Car", keys: ["engine", "fuel"] }],
    },
  ],
};
const [engine, fuel] = def.properties;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
function cwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menu-dynamic-"));
  tempDirs.push(dir);
  return dir;
}

describe("a dynamic property's choices", () => {
  it("are the ones the other properties' values give it", () => {
    const values = (stored: Record<string, string>) =>
      choicesOf(fuel, readerOf(def.properties, stored)).options.map(
        (o) => o.value,
      );
    expect(values({})).toEqual(fuels.petrol);
    expect(values({ engine: "electric" })).toEqual(fuels.electric);
    // A static property's choices are its declaration.
    expect(choicesOf(engine, () => "")).toBe(engine);
  });

  it("decide the effective value: a stored one the current choices drop reads as the default", () => {
    expect(effectiveValue(fuel, { fuel: "premium" }, def.properties)).toBe(
      "premium",
    );
    expect(
      effectiveValue(
        fuel,
        { engine: "electric", fuel: "premium" },
        def.properties,
      ),
    ).toBe("auto");
    expect(
      effectiveValues(def.properties, { engine: "electric", fuel: "fast" }),
    ).toEqual({ engine: "electric", fuel: "fast" });
  });

  it("are checked like a declaration, and never depend on another dynamic property", () => {
    const empty = { ...fuel, dynamic: () => ({ options: [], default: "x" }) };
    expect(() => choicesOf(empty, () => "")).toThrow("has no options");
    const stray = {
      ...fuel,
      dynamic: () => ({ options: [option("a")], default: "b" }),
    };
    expect(() => choicesOf(stray, () => "")).toThrow('default "b"');
    const read = readerOf(def.properties, {});
    expect(() => read("fuel")).toThrow("dynamic and cannot be depended on");
    expect(() => read("nope")).toThrow('unknown setting key "nope"');
  });
});

describe("the direct setters on a dynamic property", () => {
  it("read and accept a value by the choices the stored values give it", () => {
    const dir = cwd();
    setSetting(dir, def, "fuel", "premium");
    expect(getSetting(dir, def, "fuel")).toBe("premium");
    // Not offered by a petrol engine, though the declaration lists it.
    expect(() => setSetting(dir, def, "fuel", "fast")).toThrow(
      'value "fast" is not a declared option of "fuel"',
    );
    expect(storedSettings(dir, def)).toEqual({ fuel: "premium" });
  });

  it("judge several values by the state they land in together, and write all or none", () => {
    const dir = cwd();
    // `fast` is valid only beside the engine written with it.
    expect(
      setSettings(dir, def, [
        ["fuel", "fast"],
        ["engine", "electric"],
      ]),
    ).toEqual([]);
    expect(storedSettings(dir, def)).toEqual({
      engine: "electric",
      fuel: "fast",
    });
    expect(() =>
      setSettings(dir, def, [
        ["engine", "petrol"],
        ["fuel", "slow"],
      ]),
    ).toThrow('value "slow" is not a declared option of "fuel"');
    // The refused change wrote nothing, its valid half included.
    expect(storedSettings(dir, def)).toEqual({
      engine: "electric",
      fuel: "fast",
    });
  });

  it("reset a dependent the change leaves stale, in the same write, and name it", () => {
    const dir = cwd();
    setSettings(dir, def, [
      ["engine", "electric"],
      ["fuel", "fast"],
    ]);
    expect(setSettings(dir, def, [["engine", "petrol"]])).toEqual(["fuel"]);
    expect(storedSettings(dir, def)).toEqual({
      engine: "petrol",
      fuel: "auto",
    });
    // A dependent that is unset, or still offered, is left alone.
    expect(setSettings(dir, def, [["engine", "electric"]])).toEqual([]);
    expect(storedSettings(dir, def)).toEqual({
      engine: "electric",
      fuel: "auto",
    });
  });
});

describe("the menu on a dynamic property", () => {
  const ESC = "\u001b";
  const RIGHT = `${ESC}[C`;
  const LEFT = `${ESC}[D`;
  const theme = {
    fg: (_c: string, t: string) => t,
    bold: (t: string) => t,
    bg: (_c: string, t: string) => `[${t}]`,
  } as unknown as Theme;
  const tui = { requestRender: () => {} } as unknown as TUI;

  function open(
    initialValues: Record<string, string>,
    onChange: (key: string, value: string) => void | Promise<void> = () => {},
  ) {
    const changes: Array<[string, string]> = [];
    const outcomes: MenuOutcome[] = [];
    const menu = createMenuComponent({
      tui,
      theme,
      title: def.title,
      pages: pagesFor(def),
      initialValues,
      onChange: (key, value) => {
        changes.push([key, value]);
        return onChange(key, value);
      },
      done: (outcome) => outcomes.push(outcome),
    });
    return {
      changes,
      outcomes,
      press: (...keys: string[]) => {
        for (const key of keys) menu.handleInput?.(key);
      },
      view: () => menu.render(80).join("\n"),
    };
  }

  it("cycles and lists only what the row's other cell offers", () => {
    const menu = open({ engine: "electric", fuel: "auto" });
    menu.press(RIGHT, " ", " ", " ");
    expect(menu.changes).toEqual([
      ["fuel", "fast"],
      ["fuel", "slow"],
      ["fuel", "auto"],
    ]);
    menu.press("\r");
    expect(menu.view()).toContain("fast");
    expect(menu.view()).not.toContain("premium");
  });

  it("resets a cell its row's change leaves stale, persisting the reset like the change", () => {
    const menu = open({ engine: "petrol", fuel: "premium" });
    menu.press(" ");
    // The engine, then the fuel it no longer offers back to its default.
    expect(menu.changes).toEqual([
      ["engine", "electric"],
      ["fuel", "auto"],
    ]);
    expect(menu.view()).toContain("electric");
    expect(menu.view()).not.toContain("premium");
    // A value the new engine still offers stays.
    menu.press(" ");
    expect(menu.changes).toHaveLength(3);
  });

  it("waits for an asynchronous write before the reset, and replays the keys typed meanwhile", async () => {
    const pending: Array<() => void> = [];
    const menu = open(
      { engine: "petrol", fuel: "premium" },
      () => new Promise<void>((resolve) => pending.push(resolve)),
    );
    menu.press(" ", RIGHT, " ");
    expect(menu.changes).toEqual([["engine", "electric"]]);
    pending.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    // The reset is in flight; the queued keys still wait behind it.
    expect(menu.changes).toEqual([
      ["engine", "electric"],
      ["fuel", "auto"],
    ]);
    pending.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    // Replayed on the reset value: right, then space cycles `auto` on.
    expect(menu.changes.at(-1)).toEqual(["fuel", "fast"]);
    menu.press(LEFT);
    expect(menu.outcomes).toEqual([]);
  });

  it("ends with the error when a reset cannot be written", () => {
    const failure = new Error("disk full");
    const menu = open({ engine: "petrol", fuel: "premium" }, (key) => {
      if (key === "fuel") throw failure;
    });
    menu.press(" ");
    expect(menu.outcomes).toEqual([{ kind: "error", error: failure }]);
  });
});
