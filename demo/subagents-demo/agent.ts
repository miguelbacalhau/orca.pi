import type { AgentDefinition } from "../../extensions/subagents/api.ts";

/**
 * The demo's sample agent, and the worked example of the definition model: an
 * agent is a plain module-level object that consumers import directly, so the
 * import graph is the registry — there is nothing to register anywhere.
 *
 * `model` and `thinking` are deliberately absent so the spawn falls through to
 * the parent session's values, exercising that leg of the resolution chain.
 */
export const repoScout: AgentDefinition = {
  name: "repo-scout",
  description: "Reads a few repository files and summarizes the project",
  systemPrompt:
    "You are repo-scout, a read-only reconnaissance agent. " +
    "Use your tools to actually read files before answering; never guess. " +
    "Keep your final answer to 3-4 sentences.",
};
