import { describe, expect, it } from "vitest";
import { readinessWaves, Slots } from "../../../src/workflows/orca/planning.ts";
import { breakdown } from "./fixture.ts";

describe("readiness waves", () => {
  it("groups the items that depend on exactly the same items, in spec order", () => {
    const { items } = breakdown([
      [],
      [],
      ["W1"],
      ["W2", "W1"],
      ["W1"],
      ["W1", "W2"],
    ]);
    expect(
      readinessWaves(items).map(({ label, items }) => ({
        label,
        ids: items.map((item) => item.id),
      })),
    ).toEqual([
      { label: "W1+W2", ids: ["W1", "W2"] },
      { label: "W3+W5", ids: ["W3", "W5"] },
      { label: "W4+W6", ids: ["W4", "W6"] },
    ]);
  });
});

describe("slots", () => {
  it("runs at most its size at once, the rest in arrival order", async () => {
    const slots = new Slots(2);
    let running = 0;
    let most = 0;
    const order: number[] = [];
    await Promise.all(
      [0, 1, 2, 3, 4].map((n) =>
        slots.run(async () => {
          running++;
          most = Math.max(most, running);
          order.push(n);
          await new Promise((resolve) => setTimeout(resolve, 5));
          running--;
        }),
      ),
    );
    expect(most).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });
  it("frees a slot when its body throws", async () => {
    const slots = new Slots(1);
    await expect(
      slots.run(async () => {
        throw new Error("failed");
      }),
    ).rejects.toThrow("failed");
    expect(await slots.run(async () => "next")).toBe("next");
  });
});
