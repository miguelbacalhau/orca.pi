import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { codeReviewAgent } from "../../agents/code-review.ts";
import { doctorAgent } from "../../agents/doctor.ts";
import { healthAgent } from "../../agents/health.ts";
import { implementAgent } from "../../agents/implement.ts";
import { inspectionTools } from "../../agents/instructions.ts";
import { planReviewAgent } from "../../agents/plan-review.ts";
import { researchAgent } from "../../agents/research.ts";
import { plannerAgent } from "../../agents/spec.ts";
import { spikeAgent } from "../../agents/spike.ts";
import { verifyAgent } from "../../agents/verify.ts";
import {
  type AgentDefinition,
  DEFAULT_HARNESS,
  openAgentSession,
  type SpawnOptions,
  type SubagentResult,
  spawnAgent,
} from "../../core/subagents/api.ts";
import { spawnOptions } from "../../session/agents/api.ts";
import { canonicalModel, type Stage } from "./contracts.ts";

/**
 * A stage the stage runner spawns an agent for: a run stage, the setup
 * agent, a spike's, health's validator, or the objective planner, which runs
 * on the `spec` row's model (no stage spawns a `spec` agent of its own).
 */
export type AgentKind =
  | Exclude<Stage, "spec">
  | "setup"
  | "planner"
  | "spike"
  | "health";

const agents: Record<AgentKind, AgentDefinition> = {
  research: researchAgent,
  "plan-review": planReviewAgent,
  implement: implementAgent,
  "code-review": codeReviewAgent,
  verify: verifyAgent,
  setup: doctorAgent,
  planner: plannerAgent,
  spike: spikeAgent,
  health: healthAgent,
};

export interface AgentRequest<T extends TSchema = TSchema> {
  stage: AgentKind;
  prompt: string;
  /** What this agent alone is told beside its definition, where no summary of its session takes it. */
  instructions?: string;
  /** The structured context `prompt` was composed from. Only the prompt reaches the agent. */
  context?: unknown;
  schema: T;
  options: SpawnOptions;
}
/**
 * The kinds of turn a phase's implementer session takes: building the
 * phase, and fixing what a review round, a failed check, a ruling or a
 * commit hook found in it. They name a turn, never a row: both run on the
 * `implement` row, in one session.
 */
export type TurnKind = "implement" | "repair";

/** One turn of a stage's session. */
export interface TurnRequest {
  kind: TurnKind;
  prompt: string;
  /** The structured context `prompt` was composed from. Only the prompt reaches the agent. */
  context?: unknown;
}
/** What a completed turn answered. */
export interface TurnAnswer<T extends TSchema = TSchema> {
  value: Static<T>;
  /** The harness compacted its context during the turn. */
  compacted: boolean;
}
/**
 * A stage agent that takes its prompts one turn at a time, every answer
 * conforming to the schema it was opened with.
 */
export interface StageSession<T extends TSchema = TSchema> {
  /** The session's id, as its recording and the journal name it. */
  id: string;
  /**
   * The session is over, as after a failed turn or when its harness died
   * between two turns: whoever goes on closes it and opens another.
   */
  readonly ended: boolean;
  /**
   * Runs one turn. Throws as a `StageRunner` does when the turn fails or is
   * cancelled, and the session is over then: whoever goes on opens another.
   * After an `AgentOutage` it may not be (`ended`), and takes the turn again.
   */
  send(turn: TurnRequest): Promise<TurnAnswer<T>>;
  /**
   * Ends the session. Rejects only when its processes could not be ended
   * (`ManualRecovery`), after which nothing may be launched in its place.
   */
  close(): Promise<void>;
}
export interface SessionRequest<T extends TSchema = TSchema> {
  stage: AgentKind;
  /** The one schema of every turn. */
  schema: T;
  options: Omit<SpawnOptions, "prompt">;
}
/**
 * An agent failed because the network or the provider did, as its harness knows
 * it (`SubagentResult.outage`): the same request may pass later.
 */
export class AgentOutage extends Error {
  constructor(
    message: string,
    /** Whether it is certain to pass, as the harness knows it. */
    readonly kind: NonNullable<SubagentResult["outage"]>,
    /** The harness compacted the session's context during the lost turn. */
    readonly compacted = false,
  ) {
    super(message);
  }
}
/** Answers a request, or throws: an `AgentOutage`, an abort, or what else failed. */
export interface StageRunner {
  <T extends TSchema>(request: AgentRequest<T>): Promise<Static<T>>;
  /**
   * Opens a multi-turn session of a stage's agent, owned by the execution
   * scope it is called in. Absent on a runner that only answers one-shot
   * requests, which a stage that needs a session refuses.
   */
  open?<T extends TSchema>(request: SessionRequest<T>): StageSession<T>;
}
/** Only pi's pins name a provider that may have been renamed. */
function pinned(options: Pick<SpawnOptions, "model" | "harness">) {
  const { model, harness = DEFAULT_HARNESS } = options;
  return model === undefined || harness !== "pi"
    ? {}
    : { model: canonicalModel(model) };
}
export function stageRunner(ctx: ExtensionContext): StageRunner {
  const run: StageRunner = async (request) => {
    const agent = agents[request.stage];
    const told = request.instructions;
    const systemPrompt = told
      ? `${agent.systemPrompt}\n\n${told}`
      : agent.systemPrompt;
    const definition = { ...agent, systemPrompt };
    const handle = spawnAgent(spawnOptions(ctx), definition, {
      ...request.options,
      ...pinned(request.options),
      prompt: request.prompt,
      outputSchema: request.schema,
    });
    const result = await handle.wait();
    if (result.status === "aborted")
      throw new DOMException("Agent cancelled", "AbortError");
    if (result.status !== "completed") {
      const why = `${request.stage} agent ${result.status}: ${result.errorMessage ?? result.output}`;
      throw result.outage
        ? new AgentOutage(why, result.outage)
        : new Error(why);
    }
    return result.value;
  };
  run.open = (request) => {
    const session = openAgentSession(spawnOptions(ctx), agents[request.stage], {
      ...request.options,
      ...pinned(request.options),
      outputSchema: request.schema,
    });
    return {
      id: session.id,
      get ended() {
        return session.ended;
      },
      async send(turn) {
        const result = await session.send(turn.prompt);
        if (result.status === "aborted")
          throw new DOMException("Agent cancelled", "AbortError");
        if (result.status !== "completed") {
          const why = `${request.stage} agent ${result.status} in its ${turn.kind} turn: ${result.errorMessage ?? result.output}`;
          throw result.outage
            ? new AgentOutage(why, result.outage, result.compacted)
            : new Error(why);
        }
        return { value: result.value, compacted: result.compacted };
      },
      close: () => session.close(),
    };
  };
  return run;
}

export const writeTools = [...inspectionTools, "edit", "write"];
