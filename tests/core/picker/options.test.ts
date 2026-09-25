import { describe, expect, it } from "vitest";
import { resolveSource } from "../../../src/core/picker/options.ts";
import type { PickItem } from "../../../src/core/picker/types.ts";

const items: PickItem[] = [
  { value: "a", label: "A" },
  { value: "b", label: "B", description: "second" },
];

describe("resolveSource", () => {
  it.each([
    ["an array", () => items],
    ["a promise", () => Promise.resolve(items)],
    ["a sync function", () => () => items],
    ["an async function", () => async () => items],
  ])("materializes %s source", async (_kind, source) => {
    await expect(resolveSource(source())).resolves.toEqual(items);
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

  it("propagates a rejecting promise or async function source", async () => {
    await expect(
      resolveSource(Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    await expect(
      resolveSource(async () => {
        throw new Error("boom");
      }),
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
});
