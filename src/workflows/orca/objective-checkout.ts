import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  announceWorktreeAdded,
  refreshWorktrees,
  worktrees,
} from "../../session/worktrees/api.ts";
import { defaultBase } from "./config.ts";
import type { Objective } from "./objective.ts";
import { createObjectiveWorktree } from "./objective-session.ts";
import type { Repository } from "./store.ts";

/**
 * Creates objective `idea` with its branch and worktree, for `/obj new` and the
 * hub's `hub_new`; `base` is the default worktree's branch unless named, and
 * `title` what it and its branch are called where the idea does not say.
 * `created` tells the host, for whenever its session starts.
 */
export async function newObjective(
  {
    pi,
    created,
  }: { pi: ExtensionAPI; created(repo: Repository, key: string): void },
  ctx: ExtensionContext,
  repo: Repository,
  idea: string,
  base: string | undefined,
  title?: string,
): Promise<Objective> {
  const objective = await createObjectiveWorktree(pi, repo, {
    idea,
    ...(title === undefined ? {} : { title }),
    base: base ?? defaultBase(worktrees.get()),
    cwd: ctx.cwd,
  });
  created(repo, objective.key);
  announceWorktreeAdded(pi, {
    name: `orca-${objective.slug}`,
    branch: objective.branch,
  });
  await refreshWorktrees(pi, ctx.cwd).catch(() => undefined);
  return objective;
}
