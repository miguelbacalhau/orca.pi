import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { doctorAgent } from "../../agents/doctor.ts";
import { implementAgent } from "../../agents/implement.ts";
import { reconcileAgent } from "../../agents/reconcile.ts";
import { repairAgent } from "../../agents/repair.ts";
import { researchAgent } from "../../agents/research.ts";
import { reviewAgent } from "../../agents/review.ts";
import { plannerAgent } from "../../agents/spec.ts";
import { verifyAgent } from "../../agents/verify.ts";
import {
  type AgentDefinition,
  DEFAULT_HARNESS,
  type SpawnOptions,
  spawnAgent,
} from "../../core/subagents/api.ts";
import { spawnOptions } from "../../session/agents/api.ts";
import { canonicalModel, type Stage } from "./contracts.ts";

/**
 * A stage the stage runner spawns an agent for: a run stage, the setup
 * agent, or the objective planner, which runs on the `spec` row's model
 * (no stage spawns a `spec` agent of its own).
 */
export type AgentKind = Exclude<Stage, "spec"> | "doctor" | "planner";

const agents: Record<AgentKind, AgentDefinition> = {
  research: researchAgent,
  reconcile: reconcileAgent,
  implement: implementAgent,
  review: reviewAgent,
  repair: repairAgent,
  verify: verifyAgent,
  doctor: doctorAgent,
  planner: plannerAgent,
};

export interface AgentRequest<T extends TSchema = TSchema> {
  stage: AgentKind;
  prompt: string;
  /** The structured context `prompt` was composed from. Only the prompt reaches the agent. */
  context?: unknown;
  schema: T;
  options: SpawnOptions;
}
export type StageRunner = <T extends TSchema>(
  request: AgentRequest<T>,
) => Promise<Static<T>>;
export function stageRunner(ctx: ExtensionContext): StageRunner {
  return async (request) => {
    const { model, harness = DEFAULT_HARNESS } = request.options;
    const handle = spawnAgent(spawnOptions(ctx), agents[request.stage], {
      ...request.options,
      // Only pi's pins name a provider that may have been renamed.
      ...(model === undefined || harness !== "pi"
        ? {}
        : { model: canonicalModel(model) }),
      prompt: request.prompt,
      outputSchema: request.schema,
    });
    const result = await handle.wait();
    if (result.status === "aborted")
      throw new DOMException("Agent cancelled", "AbortError");
    if (result.status !== "completed")
      throw new Error(
        `${request.stage} agent ${result.status}: ${result.errorMessage ?? result.output}`,
      );
    return result.value;
  };
}

export const readTools = ["read", "grep", "find", "ls"];
export const writeTools = [...readTools, "bash", "edit", "write"];
