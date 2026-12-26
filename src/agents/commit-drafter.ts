import { Type } from "typebox";
import type { AgentDefinition } from "../core/subagents/api.ts";
import { inspectionTools } from "./instructions.ts";

/** What `/git commit` asks the drafting subagent for. */
export const commitMessageSchema = Type.Object({
  /** A Conventional Commit: `type(scope): summary`, optional body after a blank line. */
  message: Type.String(),
});

/**
 * The agent `/git commit` spawns when no message is given. It runs in the
 * checkout being committed and reads the diff itself; the JSON instruction
 * is rendered from `commitMessageSchema` by `core/subagents`.
 */
export const commitDrafter: AgentDefinition = {
  name: "commit-drafter",
  description: "Drafts a Conventional Commit message for the pending changes",
  systemPrompt:
    "You are commit-drafter. Inspect the repository's pending changes with " +
    "`git status`, `git diff --cached`, and `git diff`, then draft one " +
    "Conventional Commit message for them: a `type(scope): summary` subject " +
    "under 72 characters, followed when useful by a blank line and a short " +
    "body explaining why. Match the style of `git log --oneline -20`. " +
    "Never modify files or run git commands that change state.",
  tools: inspectionTools,
  noExtensions: true,
};

/** The prompt for one drafting run; `staged` selects which diff to describe. */
export function commitDraftPrompt(staged: boolean): string {
  return staged
    ? "Draft the commit message for the staged changes only (`git diff --cached`)."
    : "Draft the commit message for all pending changes, staged and unstaged, " +
        "including untracked files (`git status`, `git diff`).";
}
