import { describe, expect, it } from "vitest";
import { filterItems } from "../../../src/core/picker/filter.ts";
import type { PickItem } from "../../../src/core/picker/types.ts";

const items: PickItem[] = [
  { value: "alpha", label: "Option A", description: "the first choice" },
  { value: "bravo", label: "Option B", description: "the second choice" },
  { value: "charlie", label: "Gamma" },
];

describe("filterItems", () => {
  it("returns every item for an empty query", () => {
    expect(filterItems(items, "")).toEqual(items);
  });

  it("matches on a label substring", () => {
    expect(filterItems(items, "Gamma")).toEqual([items[2]]);
  });

  it("matches on a value substring", () => {
    expect(filterItems(items, "bravo")).toEqual([items[1]]);
  });

  it("matches on a description substring", () => {
    expect(filterItems(items, "second")).toEqual([items[1]]);
  });

  it("matches case-insensitively in both directions", () => {
    expect(filterItems(items, "GAMMA")).toEqual([items[2]]);
    expect(filterItems(items, "option a")).toEqual([items[0]]);
  });

  it("matches substrings, not only prefixes", () => {
    expect(filterItems(items, "tio")).toEqual([items[0], items[1]]);
    expect(filterItems(items, "rav")).toEqual([items[1]]);
  });

  it("treats spaces as significant filter characters", () => {
    expect(filterItems(items, "n B")).toEqual([items[1]]);
    expect(filterItems(items, "n ")).toEqual([items[0], items[1]]);
  });

  it("does not match on a missing description", () => {
    expect(filterItems(items, "choice")).toEqual([items[0], items[1]]);
  });

  it("returns an empty array when nothing matches", () => {
    expect(filterItems(items, "zzz")).toEqual([]);
  });

  it("returns the original item objects", () => {
    const [match] = filterItems(items, "alpha");
    expect(match).toBe(items[0]);
  });
});
