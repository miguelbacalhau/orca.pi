/**
 * Assertions for the public `spawnAgent` boundary. Most are compile-time:
 * `expectTypeOf` erases at runtime, and the sample calls live inside closures
 * that are never invoked, since `parent` and `agent` are declaration-only, so the
 * real verdict there is delivered by `tsc --noEmit`. The last block is a runtime
 * test of what api.ts hands the runner, with the runner itself mocked out so
 * nothing is ever spawned.
 */
import { type Static, type TSchema, Type } from "typebox";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  formatCount,
  formatUsage,
  spawnAgent,
  sumUsage,
} from "../../../src/core/subagents/api.ts";
import type {
  AgentDefinition,
  AgentMetadata,
  SpawnParent,
  StructuredSubagentHandle,
  StructuredSubagentResult,
  SubagentHandle,
  SubagentResult,
} from "../../../src/core/subagents/types.ts";

/** Configs the mocked runner was handed, in call order. */
const runnerCalls = vi.hoisted(() => [] as { outputSchema?: TSchema }[]);

vi.mock("../../../src/core/subagents/runner.ts", () => ({
  runSubagent: (config: { outputSchema?: TSchema }) => {
    runnerCalls.push(config);
    return {
      id: "stub",
      outputFile: "stub.txt",
      metadataFile: "stub.json",
      // Never settles; no test awaits it.
      wait: () => new Promise<never>(() => {}),
      kill: () => {},
    };
  },
}));

const schema = Type.Object({ answer: Type.Number() });
type Value = Static<typeof schema>;

declare const parent: SpawnParent;
declare const agent: AgentDefinition;

describe("spawnAgent types", () => {
  it("returns the structured handle and narrowed result only with a schema", () => {
    const structured = () =>
      spawnAgent(parent, agent, { prompt: "p", outputSchema: schema });
    const bare = () => spawnAgent(parent, agent, { prompt: "p" });
    const bareWait = () => spawnAgent(parent, agent, { prompt: "p" }).wait();

    expectTypeOf(structured).returns.toEqualTypeOf<
      StructuredSubagentHandle<Value>
    >();
    expectTypeOf(bare).returns.toEqualTypeOf<SubagentHandle>();
    expectTypeOf(bareWait).returns.resolves.toEqualTypeOf<SubagentResult>();

    const use = async () => {
      const result = await structured().wait();

      expectTypeOf(result).toEqualTypeOf<StructuredSubagentResult<Value>>();
      if (result.status === "completed") {
        expectTypeOf(result.value).toEqualTypeOf<Value>();
      } else {
        expectTypeOf(result.status).toEqualTypeOf<"failed" | "aborted">();
        expectTypeOf(result).not.toHaveProperty("value");
      }
    };

    expect(use).toBeInstanceOf(Function);
  });
});

describe("spawnAgent schema forwarding", () => {
  const runtimeParent: SpawnParent = {
    cwd: "/tmp/not-used-by-the-mocked-runner",
  };
  const runtimeAgent: AgentDefinition = {
    name: "forwarder",
    description: "checks what reaches the runner",
    systemPrompt: "be helpful",
  };

  beforeEach(() => {
    runnerCalls.length = 0;
  });

  it("reads opts.outputSchema once, so the runner gets the schema the return type promises", () => {
    // `opts` is caller-supplied: an accessor may answer differently each read.
    // Reading twice could return a structured handle over an unschema'd (and so
    // never-validating) run, so the branch value is the forwarded value.
    const other = Type.Object({ other: Type.String() });
    let reads = 0;
    const opts = {
      prompt: "p",
      get outputSchema() {
        reads += 1;
        return reads === 1 ? schema : other;
      },
    };

    spawnAgent(runtimeParent, runtimeAgent, opts);

    expect(reads).toBe(1);
    expect(runnerCalls).toHaveLength(1);
    expect(runnerCalls[0]?.outputSchema).toBe(schema);
  });
});

describe("sumUsage", () => {
  const usage = (input: number, cost: number) => ({
    input,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    cost,
  });
  const sidecar = (
    name: string,
    status: AgentMetadata["status"],
    spent?: unknown,
  ): AgentMetadata => ({
    id: `${name}-${status}-${Math.random()}`,
    name,
    description: "",
    pid: null,
    model: null,
    cwd: "/",
    status,
    startedAt: "2026-09-29T00:00:00.000Z",
    ...(spent === undefined ? {} : { usage: spent as AgentMetadata["usage"] }),
  });

  it("groups by agent, splits by outcome, and counts missing or malformed usage as unreported", () => {
    const summary = sumUsage([
      sidecar("orca-implement", "completed", usage(10, 0.5)),
      sidecar("orca-implement", "failed", usage(4, 0.25)),
      sidecar("orca-implement", "aborted", usage(1, 0)),
      sidecar("orca-review", "completed", usage(2, 0.125)),
      sidecar("orca-review", "completed"),
      sidecar("orca-review", "completed", { ...usage(1, 0), cost: -1 }),
      sidecar("orca-review", "completed", { input: "many" }),
      sidecar("orca-plan", "running", usage(99, 9)),
    ]);
    expect(summary.total).toEqual({
      input: 17,
      output: 4,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.875,
    });
    expect(summary.unreported).toBe(4);
    expect(summary.byAgent["orca-implement"]).toEqual({
      completed: usage(10, 0.5),
      failedOrAborted: { ...usage(5, 0.25), output: 2 },
      attempts: 3,
    });
    expect(summary.byAgent["orca-review"]?.attempts).toBe(4);
    expect(summary.byAgent["orca-review"]?.completed).toEqual(usage(2, 0.125));
    expect(summary.byAgent["orca-plan"]).toMatchObject({ attempts: 1 });
  });
});

describe("usage formatting", () => {
  it("formats counts with one decimal from a thousand up", () => {
    expect(formatCount(0)).toBe("0");
    expect(formatCount(950)).toBe("950");
    expect(formatCount(1000)).toBe("1.0k");
    expect(formatCount(38_200)).toBe("38.2k");
    expect(formatCount(999_949)).toBe("999.9k");
    expect(formatCount(999_950)).toBe("1.0M");
    expect(formatCount(1_250_000)).toBe("1.3M");
  });

  it("leaves cache reads and writes out of input, and an unknown or zero cost out", () => {
    const usage = {
      input: 12_300,
      output: 4_500,
      cacheRead: 90_000,
      cacheWrite: 7_000,
      cost: 0.123,
    };
    expect(formatUsage(usage)).toBe("↑12.3k ↓4.5k $0.12");
    expect(formatUsage({ ...usage, cost: 0 })).toBe("↑12.3k ↓4.5k");
    expect(formatUsage({ ...usage, cost: Number.NaN })).toBe("↑12.3k ↓4.5k");
  });
});
