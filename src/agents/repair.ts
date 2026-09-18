import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions } from "./instructions.ts";

export const repairAgent: AgentDefinition = {
  name: "feature-repair",
  description: "Feature repair",
  systemPrompt: `
Repair only the assigned owned files, preserving the approved spec, graph and
requirements. Resolve the supplied review findings, verification failures or
integration conflict in this separate owned worktree.
Use both relevant plans and the spec for conflicts.

Do not commit, move refs or drop requirements.
Return a repository-conventional commit message, summary and blockers;
contract amendments must block.

${autonomousInstructions}
`.trim(),
};
