import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { implementAgent } from "../../agents/implement.ts";
import { planAgent } from "../../agents/plan.ts";
import { reconcileAgent } from "../../agents/reconcile.ts";
import { repairAgent } from "../../agents/repair.ts";
import { researchAgent } from "../../agents/research.ts";
import { reviewAgent } from "../../agents/review.ts";
import { specAgent } from "../../agents/spec.ts";
import { verifyAgent } from "../../agents/verify.ts";
import {
  type AgentDefinition,
  type SpawnOptions,
  spawnAgent,
} from "../../core/subagents/api.ts";
import type { Stage } from "./contracts.ts";

const agents: Record<Stage, AgentDefinition> = {
  research: researchAgent,
  spec: specAgent,
  plan: planAgent,
  reconcile: reconcileAgent,
  implement: implementAgent,
  review: reviewAgent,
  repair: repairAgent,
  verify: verifyAgent,
};

export interface AgentRequest<T extends TSchema = TSchema> {
  stage: Stage;
  prompt: string;
  schema: T;
  options: SpawnOptions;
}
export type StageRunner = <T extends TSchema>(
  request: AgentRequest<T>,
) => Promise<Static<T>>;
export function stageRunner(ctx: ExtensionContext): StageRunner {
  return async (request) => {
    const handle = spawnAgent(ctx, agents[request.stage], {
      ...request.options,
      prompt: request.prompt,
      outputSchema: request.schema,
    });
    const result = await handle.wait();
    if (result.status !== "completed")
      throw new Error(
        `${request.stage} agent ${result.status}: ${result.errorMessage ?? result.output}`,
      );
    return result.value;
  };
}

export const readTools = ["read", "grep", "find", "ls"];
export const writeTools = [...readTools, "bash", "edit", "write"];
