import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const researchAgent: AgentDefinition = {
  name: "feature-research",
  description: "Feature research",
  systemPrompt: `
Explore the recorded snapshot.
Report current behavior, relevant decisions, architectural tensions and unknowns.
Do not decompose into work items or change files.

${autonomousInstructions}
`.trim(),
};
