import { describe, expect, it } from "vitest";
import { filterItems } from "../../../src/core/picker/filter.ts";
import type { PickItem } from "../../../src/core/picker/types.ts";

const items: PickItem[] = [
  { value: "alpha", label: "Option A", description: "the first choice" },
  { value: "bravo", label: "Option B", description: "the second choice" },
  { value: "charlie", label: "Gamma" },
];

describe("filterItems", () => {
  it("returns every item for an empty query, and none when nothing matches", () => {
    expect(filterItems(items, "")).toEqual(items);
    expect(filterItems(items, "zzz")).toEqual([]);
  });

  it.each([
    ["label", "Gamma", [2]],
    ["value", "bravo", [1]],
    ["description", "second", [1]],
  ])("matches on a %s substring", (_field, query, indices) => {
    expect(filterItems(items, query)).toEqual(indices.map((i) => items[i]));
  });

  it("matches substrings case-insensitively in both directions", () => {
    expect(filterItems(items, "GAMMA")).toEqual([items[2]]);
    expect(filterItems(items, "option a")).toEqual([items[0]]);
    expect(filterItems(items, "tio")).toEqual([items[0], items[1]]);
    expect(filterItems(items, "rav")).toEqual([items[1]]);
  });

  it("treats spaces as significant filter characters", () => {
    expect(filterItems(items, "n B")).toEqual([items[1]]);
    expect(filterItems(items, "n ")).toEqual([items[0], items[1]]);
  });

  it("returns the original item objects", () => {
    const [match] = filterItems(items, "alpha");
    expect(match).toBe(items[0]);
  });
});
