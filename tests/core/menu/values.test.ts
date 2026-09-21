import { describe, expect, it } from "vitest";
import type {
  MenuDefinition,
  MenuProperty,
} from "../../../src/core/menu/types.ts";
import {
  effectiveValue,
  effectiveValues,
  nextOption,
  pagesFor,
  validateDefinition,
} from "../../../src/core/menu/values.ts";

function prop(overrides: Partial<MenuProperty> = {}): MenuProperty {
  return {
    key: "sound",
    label: "Sound",
    options: [
      { value: "on", label: "On" },
      { value: "off", label: "Off" },
    ],
    default: "on",
    ...overrides,
  };
}

function definition(properties: MenuProperty[]): MenuDefinition {
  return { title: "Preferences", file: "prefs", properties };
}

const sizeProp = prop({
  key: "size",
  label: "Size",
  options: [
    { value: "small", label: "Small" },
    { value: "medium", label: "Medium" },
    { value: "large", label: "Large" },
  ],
  default: "medium",
});

/** Own-property value, read without going through the `__proto__` accessor. */
function ownValue(record: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

describe("validateDefinition", () => {
  it("accepts a definition with distinct keys and valid defaults", () => {
    expect(() =>
      validateDefinition(definition([prop(), sizeProp])),
    ).not.toThrow();
  });

  it("throws on duplicate property keys", () => {
    expect(() =>
      validateDefinition(definition([prop(), prop({ label: "Sound again" })])),
    ).toThrow(/duplicate property key "sound"/);
  });

  it("throws on a property with no options", () => {
    expect(() =>
      validateDefinition(definition([prop({ options: [] })])),
    ).toThrow(/property "sound" has no options/);
  });

  it("throws on duplicate option values within a property", () => {
    const duplicated = prop({
      options: [
        { value: "on", label: "On" },
        { value: "on", label: "Also on" },
      ],
    });

    expect(() => validateDefinition(definition([duplicated]))).toThrow(
      /property "sound" has duplicate option value "on"/,
    );
  });

  it("throws on a default that is not one of the options", () => {
    expect(() =>
      validateDefinition(definition([prop({ default: "missing" })])),
    ).toThrow(/default "missing", which is not one of its options/);
  });
});

describe("effectiveValue", () => {
  it("returns the stored value when it is a declared option", () => {
    expect(effectiveValue(prop(), { sound: "off" })).toBe("off");
  });

  it("returns the default when the key is unset", () => {
    expect(effectiveValue(prop(), {})).toBe("on");
  });

  it("returns the default when the stored value is no longer declared", () => {
    expect(effectiveValue(prop(), { sound: "stale" })).toBe("on");
  });
});

describe("effectiveValues", () => {
  it("returns exactly one valid entry per declared property", () => {
    const stored = { sound: "off", size: "gigantic", undeclared: "ignored" };

    expect(effectiveValues([prop(), sizeProp], stored)).toEqual({
      sound: "off",
      size: "medium",
    });
  });

  it('returns an own entry for a "__proto__" property key', () => {
    const protoProp = prop({ key: "__proto__", label: "Proto" });

    // Built prototype-safely: a literal's `__proto__` would set the prototype
    // instead of creating the entry the store would have read from disk.
    const stored = Object.fromEntries([["__proto__", "off"]]);

    const values = effectiveValues([protoProp], stored);

    expect(ownValue(values, "__proto__")).toBe("off");
    expect(ownValue(effectiveValues([protoProp], {}), "__proto__")).toBe("on");
  });

  it("returns every default when nothing is stored", () => {
    expect(effectiveValues([prop(), sizeProp], {})).toEqual({
      sound: "on",
      size: "medium",
    });
  });
});

describe("nextOption", () => {
  it("advances to the next declared option", () => {
    expect(nextOption(prop(), "on")).toBe("off");
  });

  it("wraps past the last option to the first", () => {
    expect(nextOption(prop(), "off")).toBe("on");
  });

  it("returns the first option for a value that is not declared", () => {
    expect(nextOption(prop(), "weird")).toBe("on");
  });

  it("keeps declaration order across a three-option property", () => {
    expect(nextOption(sizeProp, "small")).toBe("medium");
    expect(nextOption(sizeProp, "medium")).toBe("large");
    expect(nextOption(sizeProp, "large")).toBe("small");
  });
});

describe("tabs", () => {
  const tabbed = (tabs: MenuDefinition["tabs"]): MenuDefinition => ({
    ...definition([prop(), sizeProp]),
    tabs,
  });

  it("accepts tabs that place every property exactly once", () => {
    expect(() =>
      validateDefinition(
        tabbed([
          { title: "General", keys: ["sound"] },
          {
            title: "Grid",
            columns: ["Size"],
            rows: [{ label: "Row", keys: ["size"] }],
          },
        ]),
      ),
    ).not.toThrow();
  });

  it("throws on an undeclared, doubly placed, or unplaced key", () => {
    expect(() =>
      validateDefinition(tabbed([{ title: "A", keys: ["sound", "nope"] }])),
    ).toThrow('tab "A" names undeclared key "nope"');
    expect(() =>
      validateDefinition(
        tabbed([
          { title: "A", keys: ["sound", "size"] },
          { title: "B", keys: ["size"] },
        ]),
      ),
    ).toThrow('key "size" is placed twice');
    expect(() =>
      validateDefinition(tabbed([{ title: "A", keys: ["sound"] }])),
    ).toThrow('key "size" is in no tab');
  });

  it("throws on no tabs, an empty tab, or a row that does not fill the columns", () => {
    expect(() => validateDefinition(tabbed([]))).toThrow("tabs is empty");
    expect(() =>
      validateDefinition(
        tabbed([
          { title: "A", keys: [] },
          { title: "B", keys: ["sound", "size"] },
        ]),
      ),
    ).toThrow('tab "A" is empty');
    expect(() =>
      validateDefinition(
        tabbed([
          {
            title: "A",
            columns: ["One", "Two"],
            rows: [{ label: "Row", keys: ["sound", "size"] }],
          },
          {
            title: "B",
            columns: ["One", "Two"],
            rows: [{ label: "Short", keys: [] }],
          },
        ]),
      ),
    ).toThrow('row "Short" of tab "B" has 0 cells for 2 columns');
  });

  it("resolves no tabs to one untitled list, and grid rows to their properties", () => {
    expect(pagesFor(definition([prop(), sizeProp]))).toEqual([
      {
        title: "",
        rows: [
          { label: "Sound", cells: [prop()] },
          { label: "Size", cells: [sizeProp] },
        ],
      },
    ]);
    const [grid] = pagesFor(
      tabbed([
        {
          title: "Grid",
          columns: ["A", "B"],
          rows: [{ label: "Row", keys: ["size", "sound"] }],
        },
      ]),
    );
    expect(grid).toEqual({
      title: "Grid",
      columns: ["A", "B"],
      rows: [{ label: "Row", cells: [sizeProp, prop()] }],
    });
  });
});

describe("external properties", () => {
  it("take their value from the caller, not the stored record", () => {
    const external = prop({ external: { value: "off", write: () => {} } });
    expect(effectiveValue(external, { sound: "on" })).toBe("off");
    expect(
      effectiveValue(
        prop({ external: { value: "gone", write: () => {} } }),
        {},
      ),
    ).toBe("on");
  });
});
