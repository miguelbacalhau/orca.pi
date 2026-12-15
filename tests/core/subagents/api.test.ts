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
  type RecordingSummary,
  spawnAgent,
  sumUsage,
} from "../../../src/core/subagents/api.ts";
import type {
  AgentDefinition,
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
      sessionFile: "stub.jsonl",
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
    logRoot: "/tmp/not-used-by-the-mocked-runner/logs",
    recording: "main-recording",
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
    // The child is recorded in its parent's log root and names its recording.
    expect(runnerCalls[0]).toMatchObject({
      logRoot: "/tmp/not-used-by-the-mocked-runner/logs",
      parentRecording: "main-recording",
    });
  });
});

describe("sumUsage", () => {
  const usage = (input: number) => ({
    input,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
  });
  const sidecar = (
    name: string,
    status: RecordingSummary["status"],
    spent?: unknown,
  ): RecordingSummary => ({
    id: `${name}-${status}-${Math.random()}`,
    file: "/agents/x.jsonl",
    name,
    description: "",
    harness: "pi",
    model: null,
    cwd: "/",
    status,
    startedAt: "2026-09-29T00:00:00.000Z",
    ...(spent === undefined
      ? {}
      : { usage: spent as RecordingSummary["usage"] }),
  });

  it("groups by agent, splits by outcome, and counts missing or malformed usage as unreported", () => {
    const summary = sumUsage([
      sidecar("orca-implement", "completed", usage(10)),
      sidecar("orca-implement", "failed", usage(4)),
      sidecar("orca-implement", "aborted", usage(1)),
      // A stale field beside the counts is left behind, not summed.
      sidecar("orca-review", "completed", { ...usage(2), cost: 0.125 }),
      sidecar("orca-review", "completed"),
      sidecar("orca-review", "completed", { ...usage(1), output: -1 }),
      sidecar("orca-review", "completed", { input: "many" }),
      sidecar("orca-plan", "running", usage(99)),
    ]);
    expect(summary.total).toEqual({
      input: 17,
      output: 4,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(summary.unreported).toBe(4);
    expect(summary.reported).toBe(4);
    expect(summary.byAgent["orca-implement"]).toEqual({
      completed: usage(10),
      failedOrAborted: { ...usage(5), output: 2 },
      attempts: 3,
    });
    expect(summary.byAgent["orca-review"]?.attempts).toBe(4);
    expect(summary.byAgent["orca-review"]?.completed).toEqual(usage(2));
    expect(summary.byAgent["orca-plan"]).toMatchObject({ attempts: 1 });
  });

  it("tells no usage from a reported zero, and takes whole counts only", () => {
    const none = sumUsage([
      sidecar("orca-review", "failed"),
      sidecar("orca-review", "completed", { ...usage(1), input: 1.5 }),
    ]);
    const nothing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    expect(none).toMatchObject({ reported: 0, unreported: 2, total: nothing });
    const zero = sumUsage([sidecar("orca-review", "completed", nothing)]);
    expect(zero).toMatchObject({ reported: 1, unreported: 0, total: nothing });
  });

  it("counts a recording once, however often it is listed", () => {
    const once = sidecar("orca-implement", "failed", usage(7));
    const summary = sumUsage([once, { ...once }, once]);
    expect(summary.total).toEqual(usage(7));
    expect(summary.byAgent["orca-implement"]?.attempts).toBe(1);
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

  it("leaves cache reads and writes out of input, and never says a cost", () => {
    const usage = {
      input: 12_300,
      output: 4_500,
      cacheRead: 90_000,
      cacheWrite: 7_000,
    };
    expect(formatUsage(usage)).toBe("↑12.3k ↓4.5k");
    // A stale priced value from an older caller is not shown either.
    expect(formatUsage({ ...usage, cost: 0.123 } as typeof usage)).toBe(
      "↑12.3k ↓4.5k",
    );
  });
});
