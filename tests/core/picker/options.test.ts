import { describe, expect, it } from "vitest";
import { resolveSource } from "../../../src/core/picker/options.ts";
import type { PickItem } from "../../../src/core/picker/types.ts";

const items: PickItem[] = [
  { value: "a", label: "A" },
  { value: "b", label: "B", description: "second" },
];

describe("resolveSource", () => {
  it("materializes an array source", async () => {
    await expect(resolveSource(items)).resolves.toEqual(items);
    await expect(resolveSource([])).resolves.toEqual([]);
  });

  it("materializes a promise source", async () => {
    await expect(resolveSource(Promise.resolve(items))).resolves.toEqual(items);
  });

  it("materializes a sync function source", async () => {
    await expect(resolveSource(() => items)).resolves.toEqual(items);
  });

  it("materializes an async function source", async () => {
    await expect(resolveSource(async () => items)).resolves.toEqual(items);
  });

  it("invokes a function source exactly once, when resolution starts", async () => {
    let calls = 0;
    const resolved = resolveSource(() => {
      calls++;
      return items;
    });

    expect(calls).toBe(1);
    await expect(resolved).resolves.toEqual(items);
    expect(calls).toBe(1);
  });

  it("propagates a rejecting promise source", async () => {
    await expect(
      resolveSource(Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
  });

  it("propagates a throwing function source as a rejection", async () => {
    const throwing = () => {
      throw new Error("boom");
    };

    let resolved: Promise<PickItem[]> | undefined;
    expect(() => {
      resolved = resolveSource(throwing);
    }).not.toThrow();
    await expect(resolved).rejects.toThrow("boom");
  });

  it("propagates a rejecting async function source", async () => {
    await expect(
      resolveSource(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});
