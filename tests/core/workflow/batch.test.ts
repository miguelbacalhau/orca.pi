import { describe, expect, it } from "vitest";
import { batch } from "../../../src/core/workflow/batch.ts";

/** A promise the test resolves by hand. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("batch", () => {
  it("returns one settled result per item, in item order", async () => {
    const results = await batch([3, 1, 2], { concurrency: 3 }, async (n) => {
      await new Promise((resolve) => setTimeout(resolve, n * 3));
      return n * 10;
    });

    expect(results).toEqual([
      { status: "fulfilled", value: 30 },
      { status: "fulfilled", value: 10 },
      { status: "fulfilled", value: 20 },
    ]);
  });

  it("turns a throwing callback into a rejected entry, not a rejected batch", async () => {
    const results = await batch(["ok", "boom", "ok"], {}, async (item) => {
      if (item === "boom") throw new Error("boom");
      return item;
    });

    expect(results[0]).toEqual({ status: "fulfilled", value: "ok" });
    expect(results[1]?.status).toBe("rejected");
    expect(results[1]?.status === "rejected" && results[1].reason.message).toBe(
      "boom",
    );
    expect(results[2]).toEqual({ status: "fulfilled", value: "ok" });
  });

  it("never runs more callbacks than the concurrency at once, and defaults to 4", async () => {
    let inFlight = 0;
    let peak = 0;
    const gates = Array.from({ length: 10 }, () => deferred<void>());

    const running = batch(gates, {}, async (gate) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await gate.promise;
      inFlight--;
    });
    await Promise.resolve();
    expect(inFlight).toBe(4);
    for (const gate of gates) gate.resolve();
    await running;

    expect(peak).toBe(4);

    peak = 0;
    await batch([1, 2, 3, 4, 5], { concurrency: 2 }, async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
    });
    expect(peak).toBe(2);
  });

  it("passes the index and handles an empty list", async () => {
    const seen: number[] = [];
    await batch(["a", "b"], { concurrency: 1 }, async (_item, index) => {
      seen.push(index);
    });
    expect(seen).toEqual([0, 1]);
    expect(await batch([], {}, async () => 1)).toEqual([]);
  });

  it("rejects a non-positive or fractional concurrency", async () => {
    await expect(batch([1], { concurrency: 0 }, async () => 1)).rejects.toThrow(
      RangeError,
    );
    await expect(
      batch([1], { concurrency: 1.5 }, async () => 1),
    ).rejects.toThrow(RangeError);
  });

  it("settles unstarted items rejected with an AbortError once the signal aborts", async () => {
    const controller = new AbortController();
    const first = deferred<void>();
    const started: number[] = [];

    const running = batch(
      [0, 1, 2, 3],
      { concurrency: 1, signal: controller.signal },
      async (n) => {
        started.push(n);
        if (n === 0) await first.promise;
        return n;
      },
    );
    await Promise.resolve();
    controller.abort();
    first.resolve();
    const results = await running;

    expect(started).toEqual([0]);
    expect(results[0]).toEqual({ status: "fulfilled", value: 0 });
    for (const result of results.slice(1)) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(DOMException);
        expect(result.reason.name).toBe("AbortError");
      }
    }
  });
});
