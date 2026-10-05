import type { AgentDefinition } from "../core/subagents/api.ts";
import { autonomousInstructions, inspectionTools } from "./instructions.ts";

/**
 * Drafts a pull request's title and body from its commits. The caller runs it
 * in the worktree being published, names the range in the prompt, and supplies
 * the output schema it wants the draft in.
 */
export const prDrafterAgent: AgentDefinition = {
  name: "pr-drafter",
  description: "Drafts the title and body of a pull request from its commits",
  systemPrompt: `
Read the range you are given with \`git log\`, \`git diff --stat\`, and \`git diff\`,
then draft one pull request title and body for it: a title under 72 characters
in the imperative mood, and a body that says what changed and why, calls out
anything a reviewer should look at first, and stays honest about what is not
covered. Match the voice of the repository's own history and docs.
Never modify files and never run git commands that change state.

${autonomousInstructions}
`.trim(),
  tools: inspectionTools,
  noExtensions: true,
};
