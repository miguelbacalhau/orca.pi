/**
 * Assertions for the public `spawnAgent` boundary. Most are compile-time:
 * `expectTypeOf` erases at runtime, and the sample calls live inside closures
 * that are never invoked, since `ctx` and `agent` are declaration-only, so the
 * real verdict there is delivered by `tsc --noEmit`. The last block is a runtime
 * test of what api.ts hands the runner, with the runner itself mocked out so
 * nothing is ever spawned.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { spawnAgent } from "../../../src/core/subagents/api.ts";
import type {
  AgentDefinition,
  SpawnOptions,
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

declare const ctx: ExtensionContext;
declare const agent: AgentDefinition;

describe("spawnAgent types with a schema", () => {
  it("returns a structured handle carrying the schema's static type", () => {
    const call = () =>
      spawnAgent(ctx, agent, { prompt: "p", outputSchema: schema });

    expectTypeOf(call).returns.toEqualTypeOf<StructuredSubagentHandle<Value>>();
  });

  it("narrows the awaited result to a required value only when completed", () => {
    const use = async () => {
      const result = await spawnAgent(ctx, agent, {
        prompt: "p",
        outputSchema: schema,
      }).wait();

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

describe("spawnAgent types without a schema", () => {
  it("returns exactly the bare handle and result", () => {
    const call = () => spawnAgent(ctx, agent, { prompt: "p" });
    const wait = () => spawnAgent(ctx, agent, { prompt: "p" }).wait();

    expectTypeOf(call).returns.toEqualTypeOf<SubagentHandle>();
    expectTypeOf(wait).returns.resolves.toEqualTypeOf<SubagentResult>();
  });

  it("leaves the frozen types' member sets untouched", () => {
    expectTypeOf<keyof SubagentResult>().toEqualTypeOf<
      "status" | "output" | "exitCode" | "errorMessage" | "abortReason"
    >();
    expectTypeOf<keyof SpawnOptions>().toEqualTypeOf<
      | "prompt"
      | "cwd"
      | "model"
      | "thinking"
      | "storageRoot"
      | "tools"
      | "noExtensions"
      | "approve"
    >();
    expectTypeOf<keyof SubagentHandle>().toEqualTypeOf<
      "id" | "outputFile" | "metadataFile" | "wait" | "kill"
    >();
  });
});

describe("spawnAgent schema forwarding", () => {
  const runtimeCtx = {
    cwd: "/tmp/not-used-by-the-mocked-runner",
  } as unknown as ExtensionContext;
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

    spawnAgent(runtimeCtx, runtimeAgent, opts);

    expect(reads).toBe(1);
    expect(runnerCalls).toHaveLength(1);
    expect(runnerCalls[0]?.outputSchema).toBe(schema);
  });

  it("forwards no schema key at all when the caller passes none", () => {
    spawnAgent(runtimeCtx, runtimeAgent, { prompt: "p" });

    expect(runnerCalls).toHaveLength(1);
    expect(runnerCalls[0] && "outputSchema" in runnerCalls[0]).toBe(false);
  });
});
