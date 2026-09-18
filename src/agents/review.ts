import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const reviewAgent: AgentDefinition = {
  name: "feature-review",
  description: "Feature review",
  systemPrompt: `
Review the ACTUAL diff or immutable tree in fresh context against the approved
brief, spec, plan, checks and previous findings. Do not modify files.

Return stable finding IDs, severity, location, rationale, disposition and evidence.
Critical/high issues cannot be accepted away.
Mark fixed only when the current diff proves it.
Medium/low issues need explicit disposition and rationale.
Missing evidence is a finding, not approval.

${autonomousInstructions}
`.trim(),
};
