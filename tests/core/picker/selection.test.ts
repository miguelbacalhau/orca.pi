import { describe, expect, it } from "vitest";
import {
  selectedItems,
  toggleValue,
} from "../../../src/core/picker/selection.ts";
import type { PickItem } from "../../../src/core/picker/types.ts";

const items: PickItem[] = [
  { value: "a", label: "A" },
  { value: "b", label: "B" },
  { value: "c", label: "C" },
];

describe("toggleValue", () => {
  it("adds an absent value and removes it again", () => {
    const once = toggleValue(new Set(["a"]), "b");
    expect([...once]).toEqual(["a", "b"]);
    const twice = toggleValue(once, "b");
    expect([...twice]).toEqual(["a"]);
  });

  it("never mutates the input set", () => {
    const original = new Set(["a"]);
    toggleValue(original, "b");
    toggleValue(original, "a");
    expect([...original]).toEqual(["a"]);
  });
});

describe("selectedItems", () => {
  it("returns the original items in list order regardless of toggle order", () => {
    expect(selectedItems(items, new Set())).toEqual([]);
    const selected = toggleValue(toggleValue(new Set(), "c"), "a");
    const result = selectedItems(items, selected);
    expect(result).toEqual([items[0], items[2]]);
    expect(result[0]).toBe(items[0]);
  });

  it("ignores selected values that match no item", () => {
    expect(selectedItems(items, new Set(["a", "zzz"]))).toEqual([items[0]]);
  });
});
