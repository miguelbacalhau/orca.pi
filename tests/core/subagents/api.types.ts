import { type Static, Type } from "typebox";
import { expectTypeOf } from "vitest";
import { spawnAgent } from "../../../src/core/subagents/api.ts";
import type {
  AgentDefinition,
  SpawnParent,
  StructuredSubagentHandle,
  StructuredSubagentResult,
  SubagentHandle,
  SubagentResult,
} from "../../../src/core/subagents/types.ts";

// Typecheck only. No agent runs.
export async function checkSpawnAgent(
  parent: SpawnParent,
  agent: AgentDefinition,
) {
  const schema = Type.Object({ answer: Type.Number() });
  type Value = Static<typeof schema>;
  const bare = spawnAgent(parent, agent, { prompt: "p" });
  expectTypeOf(bare).toEqualTypeOf<SubagentHandle>();
  expectTypeOf(await bare.wait()).toEqualTypeOf<SubagentResult>();

  const structured = spawnAgent(parent, agent, {
    prompt: "p",
    outputSchema: schema,
  });
  expectTypeOf(structured).toEqualTypeOf<StructuredSubagentHandle<Value>>();
  const result = await structured.wait();
  expectTypeOf(result).toEqualTypeOf<StructuredSubagentResult<Value>>();
  if (result.status === "completed") {
    expectTypeOf(result.value).toEqualTypeOf<Value>();
  } else {
    expectTypeOf(result.status).toEqualTypeOf<"failed" | "aborted">();
    expectTypeOf(result).not.toHaveProperty("value");
  }
}
