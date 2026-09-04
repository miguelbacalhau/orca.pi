import { beforeEach, describe, expect, it } from "vitest";
import { counter, label } from "./owner.ts";

describe("stores exported from an owner module", () => {
  // Both stores are module-scope singletons shared by every test below;
  // put them back at their initial values before each one.
  beforeEach(() => {
    counter.set(0);
    label.set(undefined);
  });

  it("reads the owner's values across the file boundary", () => {
    expect(counter.get()).toBe(0);
    expect(label.get()).toBeUndefined();
  });

  it("writes from the consumer are visible through the same export", () => {
    counter.set(counter.get() + 1);
    label.set("ready");

    expect(counter.get()).toBe(1);
    expect(label.get()).toBe("ready");
  });

  it("delivers the typed value to a consumer's listener", () => {
    const seen: number[] = [];
    const unsubscribe = counter.subscribe((value) => {
      seen.push(value);
    });

    counter.set(5);
    unsubscribe();
    counter.set(6);

    expect(seen).toEqual([5]);

    // Typecheck-level fixture for `subscribe`, the counterpart of the wrong-
    // typed `set` calls below: a listener declaring a `string` value is
    // rejected only while the parameter is `Listener<number>`. If the type
    // were lost at the boundary and the value became `any` (or anything but
    // `number`), this call would compile and the directive would turn into an
    // "unused '@ts-expect-error' directive" typecheck error.
    // @ts-expect-error the listener value is a number, not a string
    const unsubscribeWrong = counter.subscribe((value: string) => {
      seen.push(value.length);
    });
    unsubscribeWrong();
  });

  it("keeps the inferred and explicit value types at the boundary", () => {
    // Positive side: `get()` is typed by the owner's export.
    const count: number = counter.get();
    const text: string | undefined = label.get();
    expect(count).toBe(0);
    expect(text).toBeUndefined();

    // Typecheck-level fixture: each directive below is only satisfied while
    // `counter` stays `Store<number>` and `label` stays
    // `Store<string | undefined>`. Losing either type turns them into
    // "unused '@ts-expect-error' directive" typecheck errors.
    // @ts-expect-error a string is not a number: `counter` is Store<number>
    counter.set("1");
    // @ts-expect-error a number is not string | undefined: `label` is Store<string | undefined>
    label.set(1);

    // The store holds whatever reference it was given (contract point 1);
    // typing lives at the boundary, not at runtime.
    expect(counter.get()).toBe("1");
    expect(label.get()).toBe(1);
  });
});
