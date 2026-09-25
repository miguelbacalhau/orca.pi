import { describe, expect, it } from "vitest";
import { defineStore } from "../../../src/core/state/api.ts";

describe("defineStore", () => {
  it("returns the initial value, then the latest set reference, uncloned", () => {
    const initial = { count: 0 };
    const next = { count: 1 };
    const store = defineStore(initial);

    expect(store.get()).toBe(initial);
    store.set(next);
    expect(store.get()).toBe(next);
  });

  it("notifies listeners synchronously, in subscription order, after storing", () => {
    const store = defineStore(0);
    const calls: string[] = [];
    store.subscribe((value) => {
      calls.push(`first:${value}:${store.get()}`);
    });
    store.subscribe((value) => {
      calls.push(`second:${value}`);
    });

    store.set(1);

    expect(calls).toEqual(["first:1:1", "second:1"]);
  });

  it("stops only the unsubscribed listener, and unsubscribing twice is a no-op", () => {
    const store = defineStore(0);
    const calls: string[] = [];
    const stopFirst = store.subscribe(() => {
      calls.push("first");
    });
    store.subscribe(() => {
      calls.push("second");
    });

    stopFirst();
    expect(() => stopFirst()).not.toThrow();
    store.set(1);

    expect(calls).toEqual(["second"]);
  });

  it("notifies a function subscribed twice once, and either unsubscribe removes it", () => {
    for (const which of [0, 1]) {
      const store = defineStore(0);
      let calls = 0;
      const listener = () => {
        calls += 1;
      };
      const stops = [store.subscribe(listener), store.subscribe(listener)];

      store.set(1);
      expect(calls).toBe(1);

      stops[which]?.();
      store.set(2);
      expect(calls).toBe(1);
    }
  });

  it("skips notification for an Object.is-equal value, including NaN and a mutated object", () => {
    const box = { count: 0 };
    const numbers = defineStore(1);
    const boxes = defineStore(box);
    const received: unknown[] = [];
    numbers.subscribe((value) => received.push(value));
    boxes.subscribe((value) => received.push(value));

    numbers.set(1);
    numbers.set(Number.NaN);
    numbers.set(Number.NaN);
    box.count = 1;
    boxes.set(box);

    expect(received).toEqual([Number.NaN]);
    expect(boxes.get()).toBe(box);
  });
});
