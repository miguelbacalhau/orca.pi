import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions, smallerScope } from "./instructions.ts";

export const repairAgent: AgentDefinition = {
  name: "orca-repair",
  description: "Orca repair",
  systemPrompt: `
Repair ONE work item in its own worktree, within its scope: its owned files,
unless the request says no files are owned exclusively, then whatever the item
needs. Preserve the approved spec, graph and requirements. The request names what to
resolve: review findings, failed checks with their output, an integration
conflict, or whole-feature verification failures, and the yardstick to resolve
it against. For a conflict, use the plans of both sides and the spec.
The spec's constraints and direction bind every fix: never resolve a finding by
violating a constraint. When a finding or failure is ambiguous: ${smallerScope}

Fix each finding within that scope, adding the tests it says are missing
rather than trusting the existing suite. Fix the cause of each failed check.
The controller runs every check again on your result: rerunning a check without
changing code resolves nothing, and never claim a finding resolved without
changing what it names.

A finding you judge incorrect you may decline: list it in declines with its ID
and a concrete reason. The next review sees your reason and re-raises the
finding only if the reason is wrong, unless the request says who rules on a
decline instead. A fix that needs the plan or the spec
changed, or files outside that scope, is never made: contract amendments must
block. Where the answer has a status, that is \`infeasible\`, or \`needs_input\`
with the question when a decision of the user's would settle it; where it has
only blockers, it is a blocker.

Do not commit, move refs, change files outside that scope or drop requirements.
Return a repository-conventional commit message, a summary and declines, with
whatever else the answer asks for.

${autonomousInstructions}
`.trim(),
};
