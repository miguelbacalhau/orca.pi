import { describe, expect, it, vi } from "vitest";

describe("a wait in a test", () => {
  /** True once `ms` have passed. */
  const trueAfter = (ms: number) => {
    let done = false;
    setTimeout(() => {
      done = true;
    }, ms);
    return () => done;
  };

  // Vitest's own deadline is a second: a real one, which only passing it shows.
  it("outlasts a second where it names no deadline, with an interval or without", async () => {
    const [first, second, third] = [
      trueAfter(1100),
      trueAfter(1100),
      trueAfter(1100),
    ];
    await Promise.all([
      vi.waitFor(() => expect(first()).toBe(true)),
      vi.waitFor(() => expect(second()).toBe(true), { interval: 10 }),
      vi.waitUntil(third),
    ]);
  });

  it("keeps the deadline it names, as a number or as an option", async () => {
    for (const options of [20, { timeout: 20, interval: 5 }]) {
      const late = () => false;
      await expect(
        vi.waitFor(() => expect(late()).toBe(true), options),
      ).rejects.toThrow("expected false to be true");
      await expect(vi.waitUntil(late, options)).rejects.toThrow("Timed out");
    }
  });

  it("returns what the callback does", async () => {
    let calls = 0;
    const value = await vi.waitFor(
      () => {
        if (++calls < 3) throw new Error("not yet");
        return "there";
      },
      { interval: 1 },
    );
    expect(value).toBe("there");
    expect(await vi.waitUntil(() => "truthy")).toBe("truthy");
  });
});
