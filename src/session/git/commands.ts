import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { type DefinedGroup, defineGroup } from "../../core/command/api.ts";
import { openView, type VerbTable } from "../../core/modal/api.ts";
import {
  PR_DESCRIPTION,
  PR_USAGE,
  PR_VERBS,
  prArgumentCompletions,
  prLeadingArgument,
  runPrCommand,
} from "../github/api.ts";
import {
  COMMIT_DESCRIPTION,
  runCommitCommand,
  runWorktreeCommand,
  WORKTREE_DESCRIPTION,
  WORKTREE_USAGE,
  WORKTREE_VERBS,
  worktreeArgumentCompletions,
} from "../worktrees/api.ts";

/** What pi's command list says about `/git`. */
export const GIT_DESCRIPTION =
  "Worktrees, the branch's pull request and commits: /git [worktree|pr|commit] …";

/**
 * `/git`: the command of the git view, and of everything its keys do. Its
 * first word names what it is about, each a command of its own with its
 * verbs: `worktree` (`session/worktrees`), `pr` (`session/github`) and
 * `commit`. Bare it opens the view, as `g` does.
 */
export function gitCommand(
  pi: ExtensionAPI,
): DefinedGroup<ExtensionCommandContext> {
  return defineGroup<ExtensionCommandContext>({
    name: "git",
    description: GIT_DESCRIPTION,
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    bare: {
      description: "open the git view, as g does",
      run: (ctx) => openView(ctx, "git"),
    },
    commands: {
      worktree: {
        description: WORKTREE_DESCRIPTION,
        usage: WORKTREE_USAGE,
        verbs: WORKTREE_VERBS,
        handler: (args, ctx) => runWorktreeCommand(pi, ctx, args),
        getArgumentCompletions: worktreeArgumentCompletions,
      },
      pr: {
        description: PR_DESCRIPTION,
        usage: PR_USAGE,
        verbs: PR_VERBS,
        handler: (args, ctx) => runPrCommand(pi, ctx, args),
        getArgumentCompletions: prArgumentCompletions,
      },
      commit: {
        description: COMMIT_DESCRIPTION,
        usage: `/git commit [message]  ${COMMIT_DESCRIPTION}`,
        verbs: [],
        handler: (args, ctx) => runCommitCommand(pi, ctx, args),
        getArgumentCompletions: async () => [],
      },
    },
  });
}

/** What the command line highlights after `/git`: each command under it, then that one's verb. */
export const GIT_VERBS = (
  command: Pick<DefinedGroup<unknown>, "verbs">,
): VerbTable => ({
  names: command.verbs,
  under: {
    worktree: { names: WORKTREE_VERBS },
    // `/git pr #123 show`: the number is an argument the verb follows.
    pr: { names: PR_VERBS, leadingArgument: prLeadingArgument },
  },
});
