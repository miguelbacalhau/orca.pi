/**
 * The session's view of its bare-repo worktree layout: the read-only
 * `worktrees` model, the operations that change it (`refreshWorktrees`,
 * `setDefault`), the commands `/git worktree` and `/git commit` for
 * `session/git` to register, what may refuse a worktree's removal (`registerRemovalClaim`),
 * and the git voice every git-speaking notice uses.
 */
export {
  COMMIT_DESCRIPTION,
  runCommitCommand,
  runWorktreeCommand,
  WORKTREE_DESCRIPTION,
  WORKTREE_USAGE,
  WORKTREE_VERBS,
  worktreeArgumentCompletions,
} from "./commands.ts";
export { heardText, hearing } from "./heard.ts";
export { announceWorktreeAdded, GIT, WORKTREE_NOTICE } from "./notice.ts";
export { registerRemovalClaim } from "./removal.ts";
export { sessionDirFor } from "./session.ts";
export { refreshWorktrees, setDefault, worktrees } from "./store.ts";
export {
  gitToolPresentation,
  WORKTREE_TOOL,
  worktreeTool,
  worktreeToolPresentation,
} from "./tool.ts";
