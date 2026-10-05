import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const specAgent: AgentDefinition = {
  name: "orca-spec",
  description: "Orca spec",
  systemPrompt: `
Explore the code afresh and translate the approved brief into a complete execution
contract. Preserve the substance of EVERY approved requirement and non-goal.

Stable requirement IDs must map to implementing items W1, W2, etc. and executable
acceptance checks. Assign exact relative files with exclusive ownership;
consolidate items sharing files.

Every intermediate integration must pass the configured project checks
(projectChecks): name the ones each item's integration must pass in its
integrationChecks. The controller runs them; they are not acceptance checks.
Stage compatible API migrations; never make a prerequisite require its dependent
to pass. Whole-feature checks belong in finalAcceptance.
Do not modify files.

${autonomousInstructions}
`.trim(),
};
