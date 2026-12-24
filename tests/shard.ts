/**
 * `it` for a test file that `vitest.config.ts` cuts into shards: the file
 * runs once per shard, each in a worker of its own, and each run registers
 * only its share of the tests, dealt out in the order they are written. So
 * every test runs exactly once, a describe that got none is empty, and
 * outside a shard (`ORCA_TEST_SHARD` unset) all of them are registered.
 *
 * One use of `it` is one deal, whatever is chained to it: an `it.each` table
 * stays together. Every shard must come to the same tests in the same order,
 * so none may depend on chance or on the time, and they must not rely on
 * one another, which no test should. An `it.only` narrows its own shard
 * alone: to run one test, name it with `-t`. Not a test file.
 */
import { it as every } from "vitest";

/** What leads to a test and is itself chained on: `it.skip.each(…)`. */
const CHAINED = new Set([
  "only",
  "skip",
  "todo",
  "fails",
  "concurrent",
  "sequential",
]);
/** What leads to a test when called: a table, or a condition. */
const CALLED = new Set(["each", "for", "skipIf", "runIf"]);

/**
 * Takes whatever is asked or called of it, and registers nothing. It is no
 * promise: a suite that returns what `it.each(…)(…)` gave is awaited.
 */
const nothing: unknown = new Proxy(() => {}, {
  apply: () => nothing,
  get: (_target, key) => (key === "then" ? undefined : nothing),
});

/**
 * `api` as shard `index` of `count` sees it. Whatever registers no test (a
 * hook, a suite) goes through as it is, to every shard.
 */
export function shardOf<T extends object>(
  api: T,
  index: number,
  count: number,
): T {
  let dealt = 0;
  /** Whether the next test written is this shard's. */
  const mine = () => dealt++ % count === index - 1;
  const sharded = <A extends object>(given: A): A =>
    new Proxy(given, {
      apply: (target, self, args) =>
        mine() ? Reflect.apply(target as never, self, args) : undefined,
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== "function" || typeof key !== "string")
          return value;
        // An extended `it` deals from the same hand.
        if (key === "extend")
          return (...args: unknown[]) =>
            sharded(Reflect.apply(value, target, args));
        if (CHAINED.has(key)) return mine() ? value : nothing;
        // Called on the api itself: what it returns is past this deal.
        if (CALLED.has(key))
          return mine()
            ? (...args: unknown[]) => Reflect.apply(value, target, args)
            : nothing;
        return value;
      },
    });
  return sharded(api);
}

const [index, count] = (process.env.ORCA_TEST_SHARD ?? "1/1")
  .split("/")
  .map(Number);

export const it: typeof every = shardOf(every, index, count);
