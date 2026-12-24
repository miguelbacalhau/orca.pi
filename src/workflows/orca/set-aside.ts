import type { Exec } from "../../core/execution/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import {
  integrationGit,
  moveWork,
  type SavedWork,
  saveWork,
  stagedRef,
  workOnto,
} from "../../core/worktree/api.ts";
import type { Phase } from "./objective.ts";
import { loadDecisions, saveDecision, withRecords } from "./objective-store.ts";
import { event, events, type Manifest, type Repository } from "./store.ts";

/**
 * A phase that is set aside leaves the objective's worktree to the others: its
 * work goes to a ref, and the worktree back to the commit the phase began at.
 * Its next attempt has that work again. Every step can be cut off, and is gone
 * on from by the attempt's journal.
 */

/** What an attempt that was set aside waits on, and where its work is, if it had any. */
export interface Aside {
  decision: string;
  base: string;
  ref?: string;
  commit?: string;
  staged?: string;
}
/** What the attempt at `directory` left as it was set aside: from then on all of it is in git. */
export const asideOf = (directory: string): Aside | undefined =>
  events(directory).find((e) => e.type === "set-aside")?.data as
    | Aside
    | undefined;

/** The work of an earlier attempt, as the one at `directory` found it. */
export const returnedTo = (
  directory: string,
): { ref: string; tree?: string } | undefined =>
  events(directory).find((e) => e.type === "work-returned")?.data as
    | { ref: string; tree?: string }
    | undefined;

/**
 * Sets the attempt of `manifest` aside on `decision`, which then says where its
 * work is. No agent of the attempt may run any more. When the work cannot be
 * kept whole, or the worktree not be put back, this throws and leaves it as it is.
 */
export async function setAside(
  exec: Exec,
  repo: Repository,
  key: string,
  phase: Pick<Phase, "id" | "title">,
  cwd: string,
  { directory, baseCommit: base, targetRef }: Manifest,
  decision: string,
): Promise<void> {
  const git = integrationGit(exec, cwd);
  let aside = asideOf(directory);
  try {
    const at = [
      await git.run(["rev-parse", "--symbolic-full-name", "HEAD"]),
      await git.run(["rev-parse", "HEAD"]),
    ];
    if (at[0] !== targetRef || at[1] !== base)
      throw new Error(
        `it is on ${at.join(" at ")}, and ${phase.id} began on ${targetRef} at ${base}`,
      );
    if (!aside) {
      const saved = await saveWork(exec, cwd, {
        base,
        ref: `refs/orca/${key}/${phase.id}`,
        message: `${phase.id} set aside: ${phase.title}\n\nWaits on ${decision} of objective ${key}.`,
      });
      if (saved) tellWhere(repo, key, decision, saved);
      aside = { decision, base, ...saved };
      event(directory, "set-aside", aside);
    }
    await moveWork(exec, cwd, aside.commit ?? base, base, aside.staged);
  } catch (error) {
    throw new Error(
      `${phase.id} is to be set aside, but ${aside?.ref ? `the worktree cannot be put back (its work is on ${aside.ref})` : "its work cannot be kept"}: ${errorMessage(error)}. The worktree ${cwd} is left as it is: put that right, then /obj start goes on`,
    );
  }
}
/** Has `decision` name the ref, once, whatever became of it since it was opened. */
function tellWhere(
  repo: Repository,
  key: string,
  decision: string,
  { ref, staged }: SavedWork,
): void {
  const where = `Its work is on ${ref}: git show ${ref}${staged ? ` (an earlier version that was staged is on ${stagedRef(ref)})` : ""}`;
  withRecords(repo, key, () => {
    const open = loadDecisions(repo, key).find((d) => d.id === decision);
    if (open && !open.question.includes(where))
      saveDecision(repo, key, {
        ...open,
        question: `${open.question} ${where}`,
      });
  });
}

/**
 * Gives a new attempt what the one before it left in `aside`, before any agent
 * has the worktree. One that goes on with the very phase (`again`) begins from
 * that work, where it goes together with the commit the attempt begins at. Any
 * other begins with a clean worktree and is told of the ref: a changed plan may
 * want something else. Returns why it cannot begin yet, if so.
 */
export async function takeUp(
  exec: Exec,
  phase: string,
  cwd: string,
  { directory, baseCommit: onto }: Manifest,
  { base, ref, commit }: Aside,
  again: boolean,
): Promise<string | undefined> {
  if (events(directory).some((e) => e.type === "workflow")) return undefined;
  const git = integrationGit(exec, cwd);
  if (ref && commit && !returnedTo(directory)) {
    // Whoever removed the ref wants none of it.
    const kept = await git.resolve(ref).catch(() => undefined);
    if (kept === commit) {
      const tree = again
        ? await workOnto(exec, cwd, { base, work: commit, onto })
        : undefined;
      event(directory, "work-returned", { ref, ...(tree ? { tree } : {}) });
    }
  }
  const tree = returnedTo(directory)?.tree;
  if (tree)
    try {
      await moveWork(exec, cwd, onto, tree);
    } catch (error) {
      throw new Error(
        `The work of ${phase} on ${ref} cannot be put back into the worktree: ${errorMessage(error)}`,
      );
    }
  // Looked at only now: what the work itself has git ignore is none of these.
  const others = [
    await git.run([
      ...["ls-files", "--others", "--exclude-standard", "--directory"],
    ]),
    // `moveWork` saw to these where the work is back.
    ...(tree
      ? []
      : [
          await git.run(["diff", "--name-only", "HEAD"]),
          await git.run(["diff", "--cached", "--name-only", "HEAD"]),
        ]),
  ].flatMap((names) => names.split("\n").filter(Boolean));
  return others.length
    ? `The objective worktree has files that are not ${phase}'s (${[...new Set(others)].slice(0, 5).join(", ")}): move or discard them before ${phase} goes on`
    : undefined;
}

/**
 * What to say beside untracked files, when a phase that was set aside has taken
 * a change of a `.gitignore` with it: that may be why they show.
 */
export async function ignoredBefore(
  exec: Exec,
  cwd: string,
  asides: readonly (Aside & { phase: string })[],
): Promise<string> {
  const git = integrationGit(exec, cwd);
  for (const { phase, base, commit } of asides)
    if (
      commit &&
      (await git.run([
        ...["diff", "--name-only", base, commit, "--"],
        ...[".gitignore", "**/.gitignore"],
      ]))
    )
      return `. ${phase}, which was set aside, had changed what git ignores: they may be files it left`;
  return "";
}

/** What the implementer of the attempt at `directory` is told of work that is there already. */
export function workSoFar(
  directory: string,
  decision?: string,
): { decision?: string; instruction: string } | undefined {
  const back = returnedTo(directory);
  if (!back && !decision) return undefined;
  return {
    ...(decision ? { decision } : {}),
    instruction: [
      !back
        ? "Inspect git diff HEAD and git status, and keep the edits there are."
        : back.tree
          ? `The earlier work on this phase, kept on ${back.ref}, is back in the worktree. Inspect git diff HEAD and git status, and continue from it.`
          : `The worktree is clean. Earlier work on this phase is kept on ${back.ref}, and was not put back: the branch or the plan is another by now. Look at it with git show ${back.ref}, and take over by hand what still fits.`,
      ...(decision ? ["Apply the settled decision."] : []),
    ].join(" "),
  };
}
