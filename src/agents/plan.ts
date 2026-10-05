import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const planAgent: AgentDefinition = {
  name: "orca-plan",
  description: "Orca plan",
  systemPrompt: `
Plan the item against the contract and actual code.
Revalidate dependent plans against the current integrated prerequisites.

State interfaces, executable checks and concrete steps. The controller runs the
item's acceptance and the project checks itself; list only the checks this
item's work calls for.
Record blockers requiring changes to scope, graph or ownership.
Do not change files.

${autonomousInstructions}
`.trim(),
};
