import { expect, it } from "vitest";
import { PlanningRunner } from "../../../src/workflows/orca/objective-passes.ts";
import type { Repository } from "../../../src/workflows/orca/store.ts";

const repo = {} as Repository;
const KEY = "20261229-120000-two-files";

it("begins a pass that replaces another once that is gone, whose plan is then none", async () => {
  const held: string[] = [];
  const passes = new PlanningRunner({
    hold: (_repo, _key, what) => {
      held.push(what);
      return () => held.pop();
    },
  });
  const first = Promise.withResolvers<{ status: "presented" }>();
  const order: string[] = [];
  const old = passes.run(repo, KEY, async (signal) => {
    signal.addEventListener("abort", () => order.push("told to end"));
    const outcome = await first.promise;
    order.push("over");
    return outcome;
  });
  await expect(passes.run(repo, KEY, async () => "beside")).rejects.toThrow(
    "already running",
  );
  const next = passes.run(
    repo,
    KEY,
    async () => {
      order.push("begun");
      return "made with it";
    },
    true,
  );
  // It came to its plan before it could end.
  first.resolve({ status: "presented" });
  expect(await old).toEqual({ status: "replaced" });
  expect(await next).toBe("made with it");
  expect(order).toEqual(["told to end", "over", "begun"]);
  expect(passes.active.size).toBe(0);
  expect(held).toEqual([]);
});

it("runs nothing of a pass that is stopped while the one it replaces ends", async () => {
  const passes = new PlanningRunner({ hold: () => () => {} });
  const first = Promise.withResolvers<string>();
  const old = passes.run(repo, KEY, () => first.promise);
  let ran = false;
  const next = passes.run(
    repo,
    KEY,
    async () => {
      ran = true;
    },
    true,
  );
  passes.active.get(KEY)?.stop();
  first.resolve("a plan");
  expect(await old).toEqual({ status: "replaced" });
  expect(await next).toEqual({ status: "stopped" });
  expect(ran).toBe(false);
});
