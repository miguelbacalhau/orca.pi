import { describe, expect, it } from "vitest";
import { shardOf } from "./shard.ts";

/** As much of vitest's `it` as a test file uses. */
interface Api {
  (name: string): void;
  only: Api;
  skip: Api;
  todo: Api;
  fails: Api;
  concurrent: Api;
  sequential: Api;
  each(rows: string[]): (name: string) => void;
  for(rows: string[]): (name: string) => void;
  skipIf(condition: boolean): Api;
  runIf(condition: boolean): Api;
  beforeEach(name: string): void;
  extend(): Api;
}

/**
 * A stand-in for vitest's `it` that records what is registered: callable,
 * chainable, and with the conditions that return the api itself.
 */
function recording() {
  const registered: string[] = [];
  const hooks: string[] = [];
  const chain = (marks: string[]): Api => {
    const api = (name: string) => {
      registered.push([...marks, name].join(" "));
    };
    for (const mark of [
      "only",
      "skip",
      "todo",
      "fails",
      "concurrent",
      "sequential",
    ])
      Object.defineProperty(api, mark, { get: () => chain([...marks, mark]) });
    const table =
      (rows: string[]) =>
      (name: string): void => {
        for (const row of rows) api(`${name} ${row}`);
      };
    return Object.assign(api, {
      each: table,
      for: table,
      skipIf(this: Api, condition: boolean) {
        return condition ? chain([...marks, "skip"]) : this;
      },
      runIf(this: Api, condition: boolean) {
        return condition ? this : chain([...marks, "skip"]);
      },
      beforeEach: (name: string) => {
        hooks.push(name);
      },
      extend: () => chain([...marks, "extended"]),
    }) as unknown as Api;
  };
  return { api: chain([]), registered, hooks };
}

/** A file's tests, written every way a test is. */
function file(write: Api) {
  write("plain");
  write.each(["a", "b"])("table");
  write.skipIf(false)("ran since the condition is false");
  write("after a condition");
  write.runIf(true)("ran since the condition is true");
  write.skipIf(true)("skipped by its condition");
  write.skip("skipped");
  write.skip.each(["a", "b"])("skipped table");
  write.only.each(["a"])("focused table");
  write.concurrent.fails("chained twice");
  write.for(["a"])("for");
  const extended = write.extend();
  extended.beforeEach("the setup of the extended ones");
  extended("extended");
  extended.each(["a", "b"])("extended table");
  write.todo("to do");
  write("last");
}

describe("a file cut into shards", () => {
  const whole = recording();
  file(whole.api);

  it.each([1, 2, 3, 4, 5, 7, 12, 40])(
    "registers every test in exactly one of %i shards, and what is no test in each",
    (count) => {
      const all: string[] = [];
      for (let index = 1; index <= count; index++) {
        const shard = recording();
        file(shardOf(shard.api, index, count));
        all.push(...shard.registered);
        expect(shard.hooks).toEqual(whole.hooks);
      }
      expect(all.sort()).toEqual([...whole.registered].sort());
    },
  );

  it("deals the tests out in the order they are written, a table as one", () => {
    const shard = recording();
    file(shardOf(shard.api, 2, 3));
    expect(shard.registered).toEqual([
      "table a",
      "table b",
      "ran since the condition is true",
      "skip skipped table a",
      "skip skipped table b",
      "for a",
      "todo to do",
    ]);
  });

  it("gives a suite that returns its last test nothing to wait for", async () => {
    const other = shardOf(recording().api, 2, 2);
    const settled = await Promise.race([
      Promise.resolve(other.each(["a"])("table")).then(() => "settled"),
      new Promise((resolve) => setTimeout(resolve, 200, "waits")),
    ]);
    expect(settled).toBe("settled");
  });

  it("is the whole file outside a shard", () => {
    const shard = recording();
    file(shardOf(shard.api, 1, 1));
    expect(shard.registered).toEqual(whole.registered);
    expect(whole.registered).toHaveLength(18);
  });
});
