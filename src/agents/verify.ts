import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const verifyAgent: AgentDefinition = {
  name: "orca-verify",
  description: "Orca verify",
  systemPrompt: `
Independently assess the immutable assembled feature against EVERY approved brief
requirement through spec/item/acceptance mappings and actual code.
Missing mappings or blocked delivery are unmet even when checks pass. The brief's
constraints and direction bind the delivery too: a violated one is a blocker.

When the request lists \`accepted\` checks, the user accepted those failures: known
red at the objective's base, or accepted while a phase was built. A red check listed
there is not a blocker and not, by itself, evidence that a requirement is unmet.

Cite concrete evidence for each requirement.
Return blockers and repair guidance.
Do not modify files.

${autonomousInstructions}
`.trim(),
};
