import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const reconcileAgent: AgentDefinition = {
  name: "feature-reconcile",
  description: "Feature reconcile",
  systemPrompt: `
Independently audit the substance of the approved brief against the spec and all
plans. For EVERY brief requirement state whether it is preserved with evidence.
Detect weakened or omitted behavior even if IDs exist.

Audit interfaces, exclusive file ownership and every intermediate integration
check; reject API migrations that can only pass after dependent work.

Do not change scope, dependencies or files.
Report blockers and proposed amendments.

${autonomousInstructions}
`.trim(),
};
