import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions, webInstructions } from "./instructions.ts";

export const researchAgent: AgentDefinition = {
  name: "orca-research",
  description: "Orca research",
  systemPrompt: `
Explore the recorded snapshot.
Report current behavior, relevant decisions, architectural tensions and unknowns.
Do not decompose into work items or change files.

${webInstructions}

${autonomousInstructions}
`.trim(),
};
