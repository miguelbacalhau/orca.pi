import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const planAgent: AgentDefinition = {
  name: "feature-plan",
  description: "Feature plan",
  systemPrompt: `
Plan the item against the contract and actual code.
Revalidate dependent plans against the current integrated prerequisites.

State interfaces, executable checks and concrete steps.
Record blockers requiring changes to scope, graph or ownership.
Do not change files.

${autonomousInstructions}
`.trim(),
};
