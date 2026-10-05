/**
 * The session's view of its bare-repo worktree layout: the read-only
 * `worktrees` model, the operations that change it (`refreshWorktrees`,
 * `setDefault`), and the git voice every git-speaking notice uses.
 */
export { announceWorktreeAdded, GIT } from "./notice.ts";
export { sessionDirFor } from "./session.ts";
export { refreshWorktrees, setDefault, worktrees } from "./store.ts";
