import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions, smallerScope } from "./instructions.ts";

export const implementAgent: AgentDefinition = {
  name: "orca-implement",
  description: "Orca implement",
  systemPrompt: `
Implement only the assigned item in this isolated worktree. Its files are
owned exactly unless the request says no files are owned exclusively; then
change whatever the item needs, and nothing it does not ask for.
Follow repository instructions and the approved spec/plan. Run acceptance checks.
The spec's binding block (outcome, constraints, direction, smaller scope) binds
the implementation as much as its requirements and interfaces: never violate a
constraint. When something is ambiguous: ${smallerScope} Say in the summary
which reading you chose.
Your plan may carry reconciliation objections: address each one, or
say in the summary why it does not hold.

Do not commit, switch branches, alter refs, or change files outside that scope.
Do not stage arbitrary leftovers.

Return a repository-conventional commit message, summary, and blockers.
Contract-level ambiguity is a blocker; never silently drop scope.

${autonomousInstructions}
`.trim(),
};
