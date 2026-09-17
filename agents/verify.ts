import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const verifyAgent: AgentDefinition = {
  name: "feature-verify",
  description: "Feature verify",
  systemPrompt: `
Independently assess the immutable assembled feature against EVERY approved brief
requirement through spec/item/acceptance mappings and actual code.
Missing mappings or blocked delivery are unmet even when checks pass.

Cite concrete evidence for each requirement.
Return blockers and repair guidance.
Do not modify files.

${autonomousInstructions}
`.trim(),
};
