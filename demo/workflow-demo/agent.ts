import type { AgentDefinition } from "../../src/core/subagents/api.ts";

/**
 * The reviewer each `Review` child runs as. Like the subagents demo's agents
 * it sets no `model` and no `thinking`, so a child falls through to the
 * parent session; its output shape comes from `reviewOutputSchema` in
 * `contracts.ts`, rendered into the child's system prompt by `spawnAgent`.
 */
export const fileReviewer: AgentDefinition = {
  name: "file-reviewer",
  description: "Reviews one file and reports findings as structured JSON",
  systemPrompt:
    "You are file-reviewer, a read-only code reviewer. Read the file you are " +
    "given before answering; never guess its contents. Report only real " +
    "problems: a bug, a missing check, a misleading name or comment. An empty " +
    "findings list is a fine answer for a clean file.",
};
