import { describe, expect, it } from "vitest";
import { defineStore } from "../../../src/core/state/api.ts";

describe("get and set", () => {
  it("returns the initial value before any set", () => {
    const store = defineStore(0);

    expect(store.get()).toBe(0);
  });

  it("returns the most recently set value", () => {
    const store = defineStore(0);

    store.set(1);
    expect(store.get()).toBe(1);

    store.set(2);
    expect(store.get()).toBe(2);
  });

  it("holds and returns the given reference without cloning", () => {
    const initial = { count: 0 };
    const next = { count: 1 };
    const store = defineStore(initial);

    expect(store.get()).toBe(initial);

    store.set(next);
    expect(store.get()).toBe(next);
  });
});

describe("subscribe", () => {
  it("calls the listener with the new value before set returns", () => {
    const store = defineStore("a");
    const received: string[] = [];
    store.subscribe((value) => {
      received.push(value);
    });

    store.set("b");
    expect(received).toEqual(["b"]);

    store.set("c");
    expect(received).toEqual(["b", "c"]);
  });

  it("has already stored the new value when listeners run", () => {
    const store = defineStore(0);
    const seen: number[] = [];
    store.subscribe(() => {
      seen.push(store.get());
    });

    store.set(1);

    expect(seen).toEqual([1]);
  });

  it("notifies listeners in subscription order", () => {
    const store = defineStore(0);
    const order: string[] = [];
    store.subscribe(() => {
      order.push("first");
    });
    store.subscribe(() => {
      order.push("second");
    });
    store.subscribe(() => {
      order.push("third");
    });

    store.set(1);

    expect(order).toEqual(["first", "second", "third"]);
  });
});

describe("unsubscribe", () => {
  it("stops the unsubscribed listener while others keep running", () => {
    const store = defineStore(0);
    const calls: string[] = [];
    const stopFirst = store.subscribe(() => {
      calls.push("first");
    });
    store.subscribe(() => {
      calls.push("second");
    });

    stopFirst();
    store.set(1);

    expect(calls).toEqual(["second"]);
  });

  it("is a no-op when called more than once", () => {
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

  it("notifies a function subscribed twice only once", () => {
    const store = defineStore(0);
    let calls = 0;
    const listener = () => {
      calls += 1;
    };
    store.subscribe(listener);
    store.subscribe(listener);

    store.set(1);

    expect(calls).toBe(1);
  });

  it("removes a twice-subscribed function through the first unsubscribe", () => {
    const store = defineStore(0);
    let calls = 0;
    const listener = () => {
      calls += 1;
    };
    const stopFirst = store.subscribe(listener);
    store.subscribe(listener);

    stopFirst();
    store.set(1);

    expect(calls).toBe(0);
  });

  it("removes a twice-subscribed function through the second unsubscribe", () => {
    const store = defineStore(0);
    let calls = 0;
    const listener = () => {
      calls += 1;
    };
    store.subscribe(listener);
    const stopSecond = store.subscribe(listener);

    stopSecond();
    store.set(1);

    expect(calls).toBe(0);
  });
});

describe("equal-value suppression", () => {
  it("leaves every listener uncalled for an Object.is-equal value", () => {
    const store = defineStore(1);
    const calls: string[] = [];
    store.subscribe(() => {
      calls.push("first");
    });
    store.subscribe(() => {
      calls.push("second");
    });

    store.set(1);

    expect(calls).toEqual([]);
    expect(store.get()).toBe(1);
  });

  it("notifies once for repeated NaN", () => {
    const store = defineStore(0);
    const received: number[] = [];
    store.subscribe((value) => {
      received.push(value);
    });

    store.set(Number.NaN);
    store.set(Number.NaN);

    expect(received).toEqual([Number.NaN]);
    expect(store.get()).toBeNaN();
  });

  it("does not notify when a held object is mutated and set again", () => {
    const box = { count: 0 };
    const store = defineStore(box);
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });

    box.count = 1;
    store.set(box);

    expect(calls).toBe(0);
    expect(store.get()).toBe(box);
  });
});
