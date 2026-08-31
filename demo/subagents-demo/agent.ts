import { Type } from "typebox";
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

/**
 * The output contract of the structured demo, and the worked example of the
 * schema convention: consumers declare their own TypeBox schema (`Type` comes
 * from the bare `typebox` package) and pass it to `spawnAgent` as
 * `outputSchema`. It lives next to the definition it describes, so the import
 * graph carries an agent and its output contract together.
 */
export const repoReportSchema = Type.Object({
  projectName: Type.String(),
  fileCount: Type.Number(),
  summary: Type.String(),
});

/**
 * The structured demo's agent. Like `repoScout` it sets no `model` and no
 * `thinking`, so the spawn falls through to the parent session; unlike
 * `repoScout` its system prompt says nothing about output shape — the JSON
 * instruction is rendered from `repoReportSchema` by the extension itself.
 */
export const repoReporter: AgentDefinition = {
  name: "repo-reporter",
  description: "Inspects the repository and reports as structured JSON",
  systemPrompt:
    "You are repo-reporter, a read-only reconnaissance agent. " +
    "Use your tools to actually inspect files before answering; never guess.",
};
