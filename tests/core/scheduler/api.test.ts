import { describe, expect, it, vi } from "vitest";
import { runGraph } from "../../../src/core/scheduler/api.ts";

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("runGraph", () => {
  it("dispatches dependents on completion, bounds concurrency and preserves ready order", async () => {
    const slow = deferred();
    const dependent = deferred();
    const starts: string[] = [];
    let active = 0;
    let maximum = 0;
    const graph = runGraph({
      nodes: [
        { id: "a" },
        { id: "b" },
        { id: "c", dependencies: ["a"] },
        { id: "d", dependencies: ["c"] },
      ],
      concurrency: 2,
      run: async (node) => {
        starts.push(node.id);
        maximum = Math.max(maximum, ++active);
        if (node.id === "b") await slow.promise;
        if (node.id === "c") dependent.resolve();
        active--;
        return node.id;
      },
    });
    await dependent.promise;
    expect(starts).toEqual(["a", "b", "c"]);
    slow.resolve();
    const outcomes = await graph;
    expect(maximum).toBe(2);
    expect(outcomes.get("d")).toEqual({ status: "succeeded", value: "d" });
  });
  it("blocks failed dependency chains while independent branches finish", async () => {
    const run = vi.fn(async ({ id }: { id: string }) => {
      if (id === "a") throw new Error("failed");
      return id;
    });
    const result = await runGraph({
      nodes: [
        { id: "c", dependencies: ["b"] },
        { id: "b", dependencies: ["a"] },
        { id: "a" },
        { id: "independent" },
      ],
      run,
    });
    expect(result.get("b")?.status).toBe("blocked");
    expect(result.get("c")?.status).toBe("blocked");
    expect(result.get("independent")?.status).toBe("succeeded");
    expect(run).toHaveBeenCalledTimes(2);
  });
  it.each([
    [{ id: "a" }, { id: "a" }],
    [{ id: "a", dependencies: ["missing"] }],
    [
      { id: "a", dependencies: ["b"] },
      { id: "b", dependencies: ["a"] },
    ],
  ])("validates graphs before side effects: %j", async (...nodes) => {
    const run = vi.fn();
    await expect(runGraph({ nodes, run })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
  it("cancels dispatch and waits for started callbacks", async () => {
    const controller = new AbortController();
    const started = deferred();
    const finish = deferred();
    const run = vi.fn(async (_node, { signal }) => {
      started.resolve();
      await finish.promise;
      expect(signal.aborted).toBe(true);
    });
    const graph = runGraph({
      nodes: [{ id: "a" }, { id: "b" }],
      concurrency: 1,
      signal: controller.signal,
      run,
    });
    await started.promise;
    controller.abort();
    let settled = false;
    void graph.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish.resolve();
    const result = await graph;
    expect([...result.values()].map((r) => r.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("fail-fast cancels independent pending work", async () => {
    const result = await runGraph({
      nodes: [{ id: "a" }, { id: "b" }],
      concurrency: 1,
      failFast: true,
      run: async () => {
        throw new Error("stop");
      },
    });
    expect(result.get("a")?.status).toBe("failed");
    expect(result.get("b")?.status).toBe("cancelled");
  });
  it("drains after an observer error and does not dispatch after pre-cancellation", async () => {
    const run = vi.fn(async () => {});
    await expect(
      runGraph({
        nodes: [{ id: "a" }],
        run,
        onEvent: () => {
          throw new Error("observer");
        },
      }),
    ).rejects.toThrow("observer");
    await runGraph({ nodes: [{ id: "a" }], run, signal: AbortSignal.abort() });
    expect(run).not.toHaveBeenCalled();
  });
});
