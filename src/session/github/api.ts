/**
 * The session's view of GitHub: the read-only `github` cache and the
 * operations that fill it, the pull request the session's worktree is on,
 * the providers `/git pr create` drafts from, the draft it puts in the chat as a
 * question (whoever shows questions asks it again with `restoreDraft`), and
 * the display helpers `/git pr` and the git mode share.
 */

export {
  PR_DESCRIPTION,
  PR_USAGE,
  PR_VERBS,
  prArgumentCompletions,
  prLeadingArgument,
  restoreDraft,
  runPrCommand,
} from "./commands.ts";
export {
  type PullRequestAnswer,
  type PullRequestContext,
  type PullRequestContextProvider,
  type PullRequestRefusal,
  registerPullRequestContext,
} from "./context.ts";
export { checkGlyph, hiddenThreadCount } from "./display.ts";
export { draftAsked, draftQuestion, onDraft } from "./draft.ts";
export { GITHUB_NOTICE } from "./notice.ts";
export {
  currentPullRequest,
  ensureCapability,
  ensureDetail,
  type GithubState,
  github,
  refreshIndex,
} from "./store.ts";
export {
  OLD_PR_TOOL,
  PR_ACT_TOOL,
  PR_TOOL,
  prActPresentation,
  prPresentation,
} from "./tool.ts";
