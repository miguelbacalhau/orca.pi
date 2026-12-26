import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSlashAlias, runCommand } from "../../core/modal/api.ts";
import { GIT_DESCRIPTION, GIT_VERBS, gitCommand } from "./commands.ts";

/**
 * Session module of the orca.pi extension: `/git`, the one command over the
 * worktrees (`session/worktrees`) and the branch's pull request
 * (`session/github`), with `/git commit`. Neither of those can own it, since
 * the one imports the other. It registers the command with Pi and on the
 * command line, and holds no state: what the command reads is theirs.
 *
 * `/git` gets argument completion for free, because pi's provider looks the
 * `/` command up by the name typed on the command line.
 */
export default function gitExtension(pi: ExtensionAPI): void {
  const command = gitCommand(pi);
  pi.registerCommand("git", {
    description: GIT_DESCRIPTION,
    handler: (args, ctx) =>
      runCommand(ctx, (ctx) => command.handler(args, ctx)),
    getArgumentCompletions: command.getArgumentCompletions,
  });
  registerSlashAlias(pi, {
    name: "git",
    description: "Git: /git [worktree|pr|commit] …, bare for the view",
    verbs: GIT_VERBS(command),
  });
}
