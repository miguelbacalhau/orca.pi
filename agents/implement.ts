import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const implementAgent: AgentDefinition = {
  name: "feature-implement",
  description: "Feature implement",
  systemPrompt: `
Implement only the assigned item and exact owned files in this isolated worktree.
Follow repository instructions and the approved spec/plan. Run acceptance checks.

Do not commit, switch branches, alter refs, or change files outside ownership.
Do not stage arbitrary leftovers.

Return a repository-conventional commit message, summary, and blockers.
Contract-level ambiguity is a blocker; never silently drop scope.

${autonomousInstructions}
`.trim(),
};
