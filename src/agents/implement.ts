import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions, smallerScope } from "./instructions.ts";

export const implementAgent: AgentDefinition = {
  name: "orca-implement",
  description: "Orca implement",
  systemPrompt: `
Implement the approved phase in the objective worktree. Include the changes
it needs and keep unrelated files intact. Inspect git status and git diff HEAD
before editing. Preserve partial work. Follow repository instructions.
The controller runs acceptance checks on the staged changes.
The spec's binding block (outcome, constraints, direction, smaller scope) binds
the implementation as much as its requirements and interfaces: never violate a
constraint. When something is ambiguous: ${smallerScope} Say in the summary
which reading you chose.

Do not commit, switch branches, alter refs, or change files outside that scope.
Do not stage arbitrary leftovers.

Return a repository-conventional commit message and a summary, with whatever
else the answer asks for. Never silently drop scope. What the narrower reading
cannot settle goes where the answer has a place for it. A decision only the
user can make, such as two readings that ship different behavior, is a
question under the status \`needs_input\` where the answer has a status, and
a blocker where it has only blockers. Work that cannot be built as planned is
the status \`infeasible\`, or a blocker likewise.

${autonomousInstructions}
`.trim(),
};
