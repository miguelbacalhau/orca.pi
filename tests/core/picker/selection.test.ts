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
  it("adds an absent value", () => {
    expect([...toggleValue(new Set(), "a")]).toEqual(["a"]);
  });

  it("removes a present value", () => {
    expect([...toggleValue(new Set(["a", "b"]), "a")]).toEqual(["b"]);
  });

  it("round-trips membership on a double toggle", () => {
    const once = toggleValue(new Set(["a"]), "b");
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
  it("returns an empty array for an empty selection", () => {
    expect(selectedItems(items, new Set())).toEqual([]);
  });

  it("preserves items order regardless of toggle order", () => {
    const selected = toggleValue(toggleValue(new Set(), "c"), "a");
    expect(selectedItems(items, selected)).toEqual([items[0], items[2]]);
  });

  it("returns the original item objects", () => {
    const result = selectedItems(items, new Set(["b"]));
    expect(result[0]).toBe(items[1]);
  });

  it("ignores selected values that match no item", () => {
    expect(selectedItems(items, new Set(["a", "zzz"]))).toEqual([items[0]]);
  });
});
