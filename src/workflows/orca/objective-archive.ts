import * as fs from "node:fs";
import * as path from "node:path";
import {
  acquireOwnership,
  type Exec,
  OwnershipUnavailable,
  ownedExec,
} from "../../core/execution/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { resolveTrunk } from "../../core/provision/api.ts";
import { integrationGit, unpushedSubmodules } from "../../core/worktree/api.ts";
import { few } from "./documents.ts";
import {
  type Archive,
  type EndedCheck,
  type InstalledPlan,
  keptPhases,
  type Objective,
  spikeWaits,
} from "./objective.ts";
import { executorRefusal } from "./objective-owner.ts";
import { mergedIntoTrunk } from "./objective-session.ts";
import { spikesOwed, sweepSpikes } from "./objective-spike.ts";
import {
  archiveLock,
  archiveObjective,
  executorLock,
  journal,
  loadObjective,
  loadPlan,
  loadSpikes,
  namesObjective,
  objectiveKeys,
  planningLock,
  readableRecords,
  unreadableObjective,
  withRecords,
} from "./objective-store.ts";
import {
  type RetiredChecks,
  retireChecks,
  stillListed,
} from "./retired-checks.ts";
import { lockPresent, type Repository } from "./store.ts";

/**
 * `/obj archive` for an objective, and `--undo`: what landing or setting
 * one aside removes and keeps in git, and the archive record that makes its
 * derived state `archived` or `abandoned`. A landed objective's branch is
 * in the trunk, so its worktree and branch just go. One not landed keeps
 * its tip at `refs/orca/archive/<slug>`, a dirty tree first committed as one
 * `wip:` commit, so nothing is lost; `--undo` recreates the branch from it,
 * and the next `/obj open` adds the worktree back (`reattachWorktree`).
 */

/** Where a set-aside objective's tip is kept. */
export function archiveRef(slug: string): string {
  return `refs/orca/archive/${slug}`;
}

/** What archiving the objective would do, as inspected right before it. */
export interface ArchiveInspection {
  objective: Objective;
  /**
   * Every phase done, the branch merged into the trunk, the tree clean: the
   * worktree and branch just go. Anything else is set aside.
   */
  landed: boolean;
  /** `feature/<slug>`'s tip, if the branch exists. */
  tip?: string;
  /** The worktree's uncommitted changes (`git status --porcelain` lines). */
  dirty: string[];
  /** Whether the worktree directory exists. */
  worktree: boolean;
  /** Phases not done, as `P3 pending`, for what is said of it. */
  unfinished: string[];
}

const contains = (parent: string, child: string): boolean => {
  const a = real(parent);
  const b = real(child);
  return b === a || b.startsWith(`${a}${path.sep}`);
};

async function branchTip(
  exec: Exec,
  repo: Repository,
  objective: Objective,
): Promise<string | undefined> {
  return integrationGit(exec, repo.commonDir)
    .resolve(`refs/heads/${objective.branch}`)
    .catch(() => undefined);
}
/**
 * What git says is changed in `worktree`, a line each. A submodule's own
 * work counts whatever its `ignore` says: the command line overrides it.
 */
async function porcelain(exec: Exec, worktree: string): Promise<string[]> {
  const status = await exec.exec(
    "git",
    [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ],
    { cwd: worktree },
  );
  if (status.code !== 0)
    throw new Error(
      `Cannot read ${path.basename(worktree)}'s status: ${status.stderr.trim()}`,
    );
  return status.stdout.split("\n").filter((line) => line !== "");
}

/** The path a status line is about, unquoted where git quoted it plainly. */
const pathOf = (line: string): string =>
  line
    .slice(3)
    .replace(/^.* -> /, "")
    .replace(/^"(.*)"$/, "$1");

/** A count with an example: what a refusal names of many paths. */
const some = (paths: readonly string[]): string =>
  paths.length === 1
    ? `${paths[0]}`
    : `${paths.length} paths, ${paths[0]} among them`;

/**
 * Where a refusal's command works: an archive is asked for from the hub or
 * from another objective's room, and `/obj stop` there would be another's.
 */
const stopThere = (objective: Objective, what: string): string =>
  `/obj open ${objective.slug} goes to it, and /obj stop there stops ${what}`;

/** `target` as the disk names it, also when only its parent is there. */
const real = (target: string): string => {
  try {
    return fs.realpathSync(target);
  } catch {
    try {
      return path.join(
        fs.realpathSync(path.dirname(path.resolve(target))),
        path.basename(target),
      );
    } catch {
      return path.resolve(target);
    }
  }
};

/** What `checkout` found of the objective's worktree. */
interface Checkout {
  /** Whether there is a worktree to set aside and remove. */
  worktree: boolean;
  /** Its uncommitted changes (`git status --porcelain` lines). */
  dirty: string[];
  /** Whether it has repositories of its own, which git removes only when forced. */
  nested: boolean;
}

/**
 * The one look at the objective's checkout before anything is staged,
 * committed or removed there, and it throws wherever that would not be the
 * objective's own work: the recorded directory has to be a worktree that
 * this repository has registered, be that very repository's from the
 * inside too, and be on the objective's branch, which is checked out
 * nowhere else. A directory that is gone is no worktree only when no other
 * holds the branch, as one that was moved does. Refused too: a locked
 * worktree, which git removes for nobody; a repository of its own in it
 * with work, which goes with a removal and into no commit, or with a commit
 * or a stash that no remote of it has, staged here or not; and a file that
 * is staged in one version and changed since, of which a commit of
 * everything keeps only the later.
 */
async function checkout(
  exec: Exec,
  repo: Repository,
  objective: Objective,
): Promise<Checkout> {
  const dir = objective.worktree;
  const name = path.basename(dir);
  const entries = await integrationGit(exec, repo.commonDir).worktrees();
  const here = entries.find((entry) => real(entry.path) === real(dir));
  const elsewhere = entries.find(
    (entry) => entry.branch === objective.branch && entry !== here,
  );
  if (elsewhere)
    throw new Error(
      `${objective.branch} is checked out in ${elsewhere.path}, which is not the worktree this objective has on record (${dir}). Move it back with git worktree move, or remove that worktree, first`,
    );
  if (!here) {
    if (fs.existsSync(dir))
      throw new Error(
        `${dir} is no worktree of this repository, so what is there is not this objective's to set aside or remove. Move it away first`,
      );
    return { worktree: false, dirty: [], nested: false };
  }
  // Before a missing directory counts as gone: one on storage that is away
  // is locked for that, and its branch is not ours to remove.
  if (here.locked)
    throw new Error(
      `${name} is locked${here.lockedReason ? ` (${here.lockedReason})` : ""}, and git removes no locked worktree. git worktree unlock ${dir} unlocks it`,
    );
  if (!fs.existsSync(dir))
    // Registered, and gone from the disk: git prunes it, nothing is there.
    return { worktree: false, dirty: [], nested: false };
  if (here.branch !== objective.branch)
    throw new Error(
      `${name} is ${here.branch === undefined ? "on no branch" : `on ${here.branch}`}, not on ${objective.branch}, so what is there is not this objective's to set aside. Check ${objective.branch} out there first (or finish a rebase that is under way)`,
    );
  // From the inside too: a directory put in its place answers for another.
  const inside = await exec.exec(
    "git",
    [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ],
    { cwd: dir },
  );
  const [top, common] = inside.stdout.trim().split("\n");
  if (
    inside.code !== 0 ||
    top === undefined ||
    common === undefined ||
    real(top) !== real(dir) ||
    real(common) !== real(repo.commonDir)
  )
    throw new Error(
      `${dir} is not the worktree this repository registered there any more, so what is there is not this objective's to set aside or remove. Move it away, or run git worktree repair, first`,
    );
  const dirty = await porcelain(exec, dir);
  const staged = await exec.exec("git", ["ls-files", "--stage"], { cwd: dir });
  if (staged.code !== 0)
    throw new Error(`Cannot read ${name}'s index: ${staged.stderr.trim()}`);
  const links = new Set(
    staged.stdout
      .split("\n")
      .filter((line) => line.startsWith("160000 "))
      .map((line) => line.slice(line.indexOf("\t") + 1)),
  );
  // Work inside one, which no commit here keeps. Its new commit, staged
  // here and nothing else, is this branch's own change.
  const theirs = dirty
    .filter((line) => line[1] !== " ")
    .map(pathOf)
    .filter((file) => links.has(file));
  if (theirs.length)
    throw new Error(
      `${name} has a repository of its own with work that an archive would not keep (${some(theirs)}): its files go into no commit of ${objective.branch}, and they go with the worktree. Commit and push it there, or discard it, first`,
    );
  // Their commits live under this worktree's own git directory: a gitlink
  // here keeps the id of one, and the removal takes the commit itself.
  // Looked for under the worktree's own git directory, which is what a
  // forced removal deletes, a deinitialized one's too, and over every
  // commit of theirs that this objective's commits name.
  const [held] = await unpushedSubmodules(
    exec,
    dir,
    `${objective.base.commit}..HEAD`,
  );
  if (held) {
    const reach = `git --git-dir=${held.gitDir}`;
    const [commit] = held.missing;
    throw new Error(
      held.stash
        ? `${name} has a repository of its own, ${held.name}, with a stash, which goes with the worktree. Apply or drop it there first (${reach} stash list shows it; git submodule update --init checks out one that is not)`
        : held.commits
          ? `${name} has a repository of its own, ${held.name}, with commits that no remote of it has, and they go with the worktree. Push them from there first (${reach} push origin HEAD:refs/heads/<a branch>)`
          : `${name} has a repository of its own, ${held.name}, and ${objective.branch} names a commit of it that no remote of it has (${commit.slice(0, 7)}${held.missing.length > 1 ? ` and ${held.missing.length - 1} more` : ""}), which goes with the worktree. Push it first (${reach} push origin ${commit}:refs/heads/<a branch>)`,
    );
  }
  // Staged and changed again, or staged and deleted: two versions, one commit.
  const twice = dirty
    .filter(
      (line) => !/^(\?\?|!!)/.test(line) && line[0] !== " " && line[1] !== " ",
    )
    .map(pathOf);
  if (twice.length)
    throw new Error(
      `${name} has work that is only staged: ${some(twice)} ${twice.length === 1 ? "is" : "are"} staged in one version and changed again since, and an archive would keep only the later one. Commit or unstage it there first`,
    );
  return { worktree: true, dirty, nested: links.size > 0 };
}

/** Why an archive is refused while the objective is planned. */
const planned = (objective: Objective): string =>
  `${objective.title} is being planned. ${stopThere(objective, "the planning")}`;

/**
 * Why objective `key` cannot be archived now, or what archiving it does.
 * Refused: already archived, an executor (loop) or a planning pass
 * holding it, an interrupted run (its phase worktrees and branches belong
 * to the run's drain), the session standing in the objective worktree, and
 * a worktree whose branch is gone.
 */
export async function inspectArchive(
  exec: Exec,
  repo: Repository,
  key: string,
  cwd: string,
): Promise<ArchiveInspection> {
  const { objective } = readableRecords(repo, key);
  if (objective.archive)
    throw new Error(
      `${objective.title} is already archived (${objective.archive.outcome})`,
    );
  if (lockPresent(executorLock(repo, key)))
    throw new Error(
      executorRefusal(
        repo,
        objective.key,
        `A build of ${objective.title} runs. ${stopThere(objective, "the build")}`,
      ),
    );
  if (lockPresent(planningLock(repo, key))) throw new Error(planned(objective));
  // Before anything is looked at: theirs to judge, and nothing here ends it.
  const waiting = loadSpikes(repo, key)
    .filter(spikeWaits)
    .map((spike) => spike.id);
  if (waiting.length) throw new Error(spikesOwed(waiting, objective.slug));
  const phases = loadPlan(repo, key)?.phases ?? [];
  if (fs.existsSync(objective.worktree) && contains(objective.worktree, cwd))
    throw new Error(
      `This session is in ${path.basename(objective.worktree)}; switch to another worktree first (/git worktree switch)`,
    );
  const tip = await branchTip(exec, repo, objective);
  if (fs.existsSync(objective.worktree) && tip === undefined)
    throw new Error(
      `Branch ${objective.branch} is gone but ${path.basename(objective.worktree)} is still there; remove or fix it first`,
    );
  // Before its status is read as the objective's: whose checkout it is.
  const { worktree, dirty } = await checkout(exec, repo, objective);
  // Landed as the derived state says it (every phase done, the branch in
  // the trunk), and nothing uncommitted on top that would be lost.
  const landed =
    tip !== undefined &&
    phases.length > 0 &&
    phases.every((p) => p.state === "done") &&
    dirty.length === 0 &&
    (await mergedIntoTrunk(exec, repo, objective));
  return {
    objective,
    landed,
    ...(tip ? { tip } : {}),
    dirty,
    worktree,
    unfinished: phases
      .filter((p) => p.state !== "done")
      .map((p) => `${p.id} ${p.state}`),
  };
}

/**
 * What an archive did, once it did it: what was removed, what is kept and
 * where, and the command that takes it back.
 */
export function archivedSays(
  inspection: ArchiveInspection,
  archived: Archived,
): string {
  const { objective, unfinished } = inspection;
  const { archive, wip } = archived;
  const removes = [
    ...(inspection.worktree
      ? [`the worktree ${path.basename(objective.worktree)}`]
      : []),
    ...(inspection.tip ? [`the branch ${objective.branch}`] : []),
  ];
  const removed = removes.length
    ? `Removed ${removes.join(" and ")}.`
    : "There was no worktree or branch to remove.";
  const undo = `/obj archive --undo ${objective.slug} brings it back.`;
  if (archive.outcome === "landed")
    return [
      `Archived ${objective.title}: it is merged into the trunk.`,
      removed,
      undo,
    ].join("\n");
  return [
    `Set ${objective.title} aside: it has not landed.`,
    ...(unfinished.length ? [`Not finished: ${unfinished.join(", ")}.`] : []),
    ...(wip
      ? [
          `Its uncommitted changes were committed as "wip: ${objective.title}" (${wip.slice(0, 7)}).`,
        ]
      : []),
    removed,
    archive.ref
      ? `Its commits are kept at ${archive.ref}. ${undo}`
      : "It had no branch, so no commit is kept.",
  ].join("\n");
}

/**
 * What became of the repository's checks that the objective's plan ended: a
 * line, and in the next one where the list from before is.
 */
export function retiredSays(
  { title }: Pick<Objective, "title">,
  retired: RetiredChecks,
  /** How many ids it names. */
  most?: number,
): string {
  const { ids } = retired;
  const them = ids.length === 1 ? "it" : "them";
  const named = few(ids, most ?? ids.length);
  return "kept" in retired
    ? `The plan of ${title} ended ${named}, but the repository's list of checks was left as it is: ${retired.kept}. /health setup makes the list again`
    : `Took ${named} off the repository's list of checks: the plan of ${title} ended ${them}, and its work is in the trunk\nThe list from before is kept in ${retired.copy}${retired.held ? `\nThe setup may be refused until Pi is restarted, since its lock could not be let go of: ${retired.held}` : ""}`;
}

/** What is said of the checks `ids` that stay, since the work that ended them was not found in the trunk. */
export const unfoundSays = (
  { title }: Pick<Objective, "title">,
  ids: readonly string[],
  /** How many ids it names. */
  most = ids.length,
): string =>
  `${few([...ids], most)} ${ids.length === 1 ? "stays" : "stay"} on the repository's list of checks: the plan of ${title} ended ${ids.length === 1 ? "it" : "them"}, but that work was not found in the trunk. If it landed, as by a squash, /health setup makes the list again`;

/**
 * Whether `commit` is in the trunk: itself, or as a rebase leaves it, which
 * keeps its author, author date and subject. Where git does not say, it is not.
 */
async function inTrunk(
  git: (...args: string[]) => Promise<string>,
  trunk: string,
  commit: string,
): Promise<boolean> {
  const log = (...args: string[]) =>
    git(
      "log",
      "--no-show-signature",
      "--format=%an%x00%ae%x00%at%x00%s",
      ...args,
    );
  try {
    const base = await git("merge-base", commit, trunk);
    if (base === commit) return true;
    const own = await log("-1", commit);
    return (await log(`${base}..${trunk}`)).split("\n").includes(own);
  } catch {
    return false;
  }
}

/**
 * Takes off the repository's list what the finished phases of `plan` ended,
 * each where its own commit is in the trunk. That is asked now, whatever the
 * inspection saw and whatever became of the branch. What stays for it is `unfound`.
 */
async function retireLanded(
  exec: Exec,
  repo: Repository,
  plan: InstalledPlan | undefined,
): Promise<Pick<Archived, "checks" | "unfound">> {
  const ends = keptPhases(plan).filter(
    (p) => p.state === "done" && p.retires?.length,
  );
  const git = async (...args: string[]) => {
    const { code, stdout } = await exec.exec("git", args, { cwd: repo.root });
    if (code !== 0) throw new Error(`git ${args[0]} failed`);
    return stdout.trimEnd();
  };
  const tip = async () => {
    const name = await resolveTrunk(exec, repo.root);
    return name && git("rev-parse", "--verify", `${name}^{commit}`);
  };
  // One commit for all of them, and none goes once the trunk is at another.
  const trunk = ends.length && (await tip().catch(() => undefined));
  const landed: EndedCheck[] = [];
  const others: EndedCheck[] = [];
  for (const { commit, retires = [] } of ends) {
    const found = trunk && commit && (await inTrunk(git, trunk, commit));
    (found ? landed : others).push(...retires);
  }
  const checks = await retireChecks(repo, landed, async () => {
    if ((await tip()) !== trunk)
      throw new Error("the trunk moved while the work was looked for in it");
  });
  const still = stillListed(repo, others);
  // Which of them it has is not known then, and that is said once, of all.
  if ("unread" in still && others.length && !(checks && "copy" in checks)) {
    const ids = [...landed, ...others].map(({ check }) => check);
    return { checks: { ids: [...new Set(ids)], kept: still.unread } };
  }
  const unfound = ("ids" in still ? still.ids : []).filter(
    (id) => !checks?.ids.includes(id),
  );
  return {
    ...(checks ? { checks } : {}),
    ...(unfound.length ? { unfound } : {}),
  };
}

/** What the archive did, for the notice. */
export interface Archived {
  archive: Archive;
  /** The repository's checks that its plan ended by work that is in the trunk. */
  checks?: RetiredChecks;
  /** Those that stay on the list, since the work that ended them was not found there. */
  unfound?: string[];
  /** The `wip:` commit, when the tree was dirty. */
  wip?: string;
}

/**
 * Archives objective `key` as `inspection` found it. Holds the executor lock
 * throughout, so no loop runs or starts meanwhile, and re-checks that the
 * branch has not moved since it was inspected. `within` runs under that lock and
 * calls what archives: whatever else has to end first. Git first, the record last: an
 * interrupted archive leaves the objective listed, and archiving again
 * finishes it.
 */
export async function archiveObjectiveWorktree(
  exec: Exec,
  repo: Repository,
  inspection: ArchiveInspection,
  {
    now = new Date(),
    within = (archive) => archive(),
  }: {
    now?: Date;
    within?(archive: () => Promise<Archived>): Promise<Archived>;
  } = {},
): Promise<Archived> {
  const { objective } = inspection;
  // Before the first Git operation: the archive record is written last.
  readableRecords(repo, objective.key);
  let lock: ReturnType<typeof acquireOwnership>;
  try {
    lock = acquireOwnership(executorLock(repo, objective.key));
  } catch (error) {
    if (error instanceof OwnershipUnavailable)
      throw new Error(
        executorRefusal(
          repo,
          objective.key,
          `A build of ${objective.title} runs. ${stopThere(objective, "the build")}`,
        ),
      );
    throw error;
  }
  try {
    // Again, now that no build can start: a pass that began while git was
    // asked is nothing an archive ends, and `within` would end its session.
    if (lockPresent(planningLock(repo, objective.key)))
      throw new Error(planned(objective));
    return await within(() => remove(exec, repo, inspection, now));
  } finally {
    lock.release();
  }
}

async function remove(
  exec: Exec,
  repo: Repository,
  inspection: ArchiveInspection,
  now: Date,
): Promise<Archived> {
  const { objective } = inspection;
  // Under the records lock, as a spike's start reads it: from here to the
  // archive record no spike starts, in this session or another.
  let archiving: ReturnType<typeof acquireOwnership> | undefined;
  try {
    archiving = withRecords(repo, objective.key, () =>
      acquireOwnership(archiveLock(repo, objective.key)),
    );
    const git = integrationGit(exec, repo.commonDir);
    // Before anything is removed: a spike somebody still runs refuses the
    // archive, the others end here and leave no scratch worktree.
    await sweepSpikes(ownedExec, repo, objective.key, "refuse");
    if ((await branchTip(exec, repo, objective)) !== inspection.tip)
      throw new Error(
        `${objective.branch} moved while it was looked at, and nothing was removed; archive again`,
      );
    // Once more, right before anything is staged: still the objective's
    // checkout, wherever it or its branch went since the first look.
    const found = await checkout(exec, repo, objective).catch((error) => {
      throw new Error(`Nothing was removed: ${errorMessage(error)}`);
    });
    if (found.worktree !== inspection.worktree)
      throw new Error(
        `${path.basename(objective.worktree)} ${found.worktree ? "appeared" : "went"} while it was looked at, and nothing was removed; archive again`,
      );
    // It was found landed with nothing uncommitted: that covers nothing
    // written since, by the session that just ended either.
    if (inspection.landed && found.dirty.length)
      throw new Error(
        `${path.basename(objective.worktree)} got uncommitted changes while it was looked at, and nothing was removed; archive again, and it is set aside with them`,
      );
    let tip = inspection.tip;
    let wip: string | undefined;
    if (!inspection.landed && inspection.worktree) {
      const { dirty } = found;
      if (dirty.length) {
        await git.run(["add", "--all"], objective.worktree);
        await git.run(
          ["commit", "--no-verify", "-m", `wip: ${objective.title}`],
          objective.worktree,
        );
        wip = await git.run(["rev-parse", "HEAD"], objective.worktree);
        tip = wip;
      }
    }
    let ref: string | undefined;
    if (!inspection.landed && tip) {
      ref = archiveRef(objective.slug);
      const held = await git.resolve(ref).catch(() => undefined);
      // Another objective of the same slug set its tip aside already: this
      // one keeps its own under its key.
      if (held !== undefined && held !== tip) ref = archiveRef(objective.key);
      await git.run(["update-ref", ref, tip]);
    }
    // Unforced, git itself refuses one that was written to since the look
    // or the wip commit above, and nothing is lost. It never removes one
    // with repositories of its own that way: that one is looked at once
    // more, their own work included, and forced.
    if (inspection.worktree) {
      const kept = `${path.basename(objective.worktree)} was written to while it was archived, so it and ${objective.branch} are kept${ref ? ` (what was committed is at ${ref} too)` : ""}; archive again`;
      if (found.nested && (await porcelain(exec, objective.worktree)).length)
        throw new Error(kept);
      try {
        await git.removeWorktree(objective.worktree, { force: found.nested });
      } catch (error) {
        if (!fs.existsSync(objective.worktree)) throw error;
        // Locked since the look: writing there is not what keeps it.
        const entry = (await git.worktrees().catch(() => [])).find(
          (one) => real(one.path) === real(objective.worktree),
        );
        throw new Error(
          entry?.locked
            ? `${path.basename(objective.worktree)} was locked while it was archived, so it and ${objective.branch} are kept${ref ? ` (what was committed is at ${ref} too)` : ""}. git worktree unlock ${objective.worktree} unlocks it; archive again then (${errorMessage(error)})`
            : `${kept} (${errorMessage(error)})`,
        );
      }
    }
    await git.pruneWorktrees().catch(() => undefined);
    // Only where it is the commit that was saved: one that moved since is kept.
    if (tip !== undefined) {
      const head = `refs/heads/${objective.branch}`;
      try {
        await git.run(["update-ref", "-d", head, tip]);
      } catch (error) {
        throw new Error(
          `${objective.branch} moved while it was archived, so the branch is kept${inspection.worktree ? "; its worktree is removed" : ""}${ref ? `, and the commits that were looked at are at ${ref}` : ""}. Archive again (${errorMessage(error)})`,
        );
      }
      // What `git branch -D` would have taken with it.
      await git
        .run(["config", "--remove-section", `branch.${objective.branch}`])
        .catch(() => undefined);
    }
    const archive: Archive = {
      outcome: inspection.landed ? "landed" : "set-aside",
      at: now.toISOString(),
      ...(tip ? { tip } : {}),
      ...(ref ? { ref } : {}),
    };
    const plan = withRecords(repo, objective.key, () => {
      const plan = loadPlan(repo, objective.key);
      archiveObjective(repo, objective.key, archive);
      return plan;
    });
    return {
      archive,
      ...(wip ? { wip } : {}),
      // Archived already: whatever comes of this is only told.
      ...(await retireLanded(exec, repo, plan)),
    };
  } finally {
    archiving?.release();
  }
}

/**
 * The archived objective `ref` names, by key or slug: the newest one. Throws
 * when that one does not read, rather than passing it over for an older
 * archive of the same name or saying there is none.
 */
export function namedArchive(
  repo: Repository,
  ref: string,
): Objective | undefined {
  for (const key of objectiveKeys(repo).reverse()) {
    if (!namesObjective(key, ref)) continue;
    const unreadable = unreadableObjective(repo, key);
    if (unreadable?.archived) throw new Error(unreadable.refusal);
    if (unreadable) continue;
    const objective = loadObjective(repo, key);
    if (objective.archive) return objective;
  }
  return undefined;
}
/** The archived objectives, newest first: what `--undo` offers. */
export function archivedObjectives(repo: Repository): Objective[] {
  return objectiveKeys(repo)
    .reverse()
    .flatMap((key) => {
      try {
        const objective = loadObjective(repo, key);
        return objective.archive ? [objective] : [];
      } catch {
        return [];
      }
    });
}

/**
 * `--undo`: recreates `feature/<slug>` from the kept tip (the archive ref,
 * else the recorded tip of a landed objective), drops the archive ref, and
 * removes the archive record. The worktree comes back on the next
 * `/obj open`. Refused while the branch exists again, or when nothing was
 * kept.
 */
export async function restoreArchived(
  exec: Exec,
  repo: Repository,
  key: string,
): Promise<Objective> {
  const { objective } = readableRecords(repo, key);
  const archive = objective.archive;
  if (!archive) throw new Error(`${objective.title} is not archived`);
  const git = integrationGit(exec, repo.commonDir);
  if (await branchTip(exec, repo, objective))
    throw new Error(
      `Branch ${objective.branch} exists again; remove or rename it first`,
    );
  const kept = archive.ref
    ? await git.resolve(archive.ref).catch(() => undefined)
    : undefined;
  const commit =
    kept ??
    (archive.tip
      ? await git.resolve(archive.tip).catch(() => undefined)
      : undefined);
  if (commit === undefined)
    throw new Error(
      `Nothing of ${objective.title} was kept to restore${archive.ref ? ` (${archive.ref} is gone)` : ""}`,
    );
  await git.run(["branch", objective.branch, commit]);
  if (kept !== undefined && archive.ref)
    await git.run(["update-ref", "-d", archive.ref, kept]).catch(() => {});
  return archiveObjective(repo, key, undefined);
}

/**
 * Adds the objective worktree back when its directory is gone and its
 * branch exists (after `--undo`, or a worktree removed by hand): `true` when
 * it did, so the caller provisions and announces it. A missing branch is an
 * error the caller reports.
 */
export async function reattachWorktree(
  exec: Exec,
  repo: Repository,
  objective: Objective,
): Promise<boolean> {
  if (objective.archive || fs.existsSync(objective.worktree)) return false;
  const git = integrationGit(exec, repo.commonDir);
  if (!(await branchTip(exec, repo, objective)))
    throw new Error(
      `${path.basename(objective.worktree)} is gone and so is ${objective.branch}`,
    );
  await git.pruneWorktrees().catch(() => undefined);
  await git.createWorktree({
    path: objective.worktree,
    branch: objective.branch,
  });
  journal(repo, objective.key, "reattached", {});
  return true;
}
