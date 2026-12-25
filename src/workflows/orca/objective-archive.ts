import * as fs from "node:fs";
import * as path from "node:path";
import {
  acquireOwnership,
  type Exec,
  OwnershipUnavailable,
  ownedExec,
} from "../../core/execution/api.ts";
import { integrationGit } from "../../core/worktree/api.ts";
import type { Archive, Objective } from "./objective.ts";
import { spikeWaits } from "./objective.ts";
import { executorRefusal } from "./objective-owner.ts";
import { mergedIntoTrunk } from "./objective-session.ts";
import { sweepSpikes } from "./objective-spike.ts";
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

/** What archiving the objective would do, as inspected before asking. */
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
  /** Phases not done, as `P3 pending`, for the question. */
  unfinished: string[];
  /** The spikes that wait for the user's judgement, which an archive ends without one. */
  waiting?: string[];
}

const contains = (parent: string, child: string): boolean => {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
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
async function porcelain(exec: Exec, worktree: string): Promise<string[]> {
  const status = await exec.exec(
    "git",
    ["status", "--porcelain", "--untracked-files=all"],
    { cwd: worktree },
  );
  if (status.code !== 0)
    throw new Error(
      `Cannot read ${path.basename(worktree)}'s status: ${status.stderr.trim()}`,
    );
  return status.stdout.split("\n").filter((line) => line !== "");
}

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
        `A build holds ${objective.title}; stop it first (/obj stop)`,
      ),
    );
  if (lockPresent(planningLock(repo, key)))
    throw new Error(
      `${objective.title} is being planned; stop that first (/obj stop)`,
    );
  const phases = loadPlan(repo, key)?.phases ?? [];
  const worktree = fs.existsSync(objective.worktree);
  if (worktree && contains(objective.worktree, cwd))
    throw new Error(
      `This session is in ${path.basename(objective.worktree)}; switch to another worktree first (/worktree switch)`,
    );
  const tip = await branchTip(exec, repo, objective);
  if (worktree && tip === undefined)
    throw new Error(
      `Branch ${objective.branch} is gone but ${path.basename(objective.worktree)} is still there; remove or fix it first`,
    );
  const dirty = worktree ? await porcelain(exec, objective.worktree) : [];
  // Landed as the derived state says it (every phase done, the branch in
  // the trunk), and nothing uncommitted on top that would be lost.
  const landed =
    tip !== undefined &&
    phases.length > 0 &&
    phases.every((p) => p.state === "done") &&
    dirty.length === 0 &&
    (await mergedIntoTrunk(exec, repo, objective));
  const waiting = loadSpikes(repo, key)
    .filter(spikeWaits)
    .map((spike) => spike.id);
  return {
    objective,
    landed,
    ...(waiting.length ? { waiting } : {}),
    ...(tip ? { tip } : {}),
    dirty,
    worktree,
    unfinished: phases
      .filter((p) => p.state !== "done")
      .map((p) => `${p.id} ${p.state}`),
  };
}

/** The confirmation question's title and body for `inspection`. */
export function archiveQuestion(inspection: ArchiveInspection): {
  title: string;
  body: string;
} {
  const { objective, landed, dirty, tip, unfinished } = inspection;
  const name = path.basename(objective.worktree);
  const removes = [
    ...(inspection.worktree ? [`worktree ${name}`] : []),
    ...(tip ? [`branch ${objective.branch}`] : []),
  ];
  const waiting = inspection.waiting ?? [];
  const removed = `${
    removes.length
      ? `Removes ${removes.join(" and ")}.`
      : "Nothing left to remove."
  }${
    waiting.length
      ? ` Ends ${waiting.length === 1 ? "spike" : "spikes"} ${waiting.join(", ")}, which ${waiting.length === 1 ? "waits" : "wait"} for your judgement, without one: ${waiting.length === 1 ? "its code is" : "their code is"} saved and ${waiting.length === 1 ? "its worktree" : "their worktrees"} removed.`
      : ""
  }`;
  if (landed)
    return {
      title: `Archive ${objective.title}? It landed`,
      body: `${objective.branch} is merged into the trunk. ${removed}`,
    };
  return {
    title: `Set ${objective.title} aside? It has not landed`,
    body: [
      ...(unfinished.length ? [`Unfinished: ${unfinished.join(", ")}.`] : []),
      ...(dirty.length
        ? [
            `${dirty.length} uncommitted change${dirty.length === 1 ? "" : "s"} in ${name} become one "wip: ${objective.title}" commit.`,
          ]
        : []),
      tip
        ? `The tip is kept at ${archiveRef(objective.slug)}; /obj archive --undo ${objective.slug} restores the branch.`
        : "There is no branch to keep.",
      removed,
    ].join("\n"),
  };
}

/** What the archive did, for the notice. */
export interface Archived {
  archive: Archive;
  /** The `wip:` commit, when the tree was dirty. */
  wip?: string;
}

/**
 * Archives objective `key` as `inspection` found it. Holds the executor lock
 * throughout, so no loop runs or starts meanwhile, and re-checks that the
 * branch has not moved since the question. `within` runs under that lock and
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
          `A build holds ${objective.title}; stop it first (/obj stop)`,
        ),
      );
    throw error;
  }
  try {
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
        `${objective.branch} moved since the question; archive again`,
      );
    // The question said that nothing uncommitted would go: an answer to it
    // covers nothing written since, by the session that just ended either.
    if (
      inspection.landed &&
      inspection.worktree &&
      (await porcelain(exec, objective.worktree)).length
    )
      throw new Error(
        `${path.basename(objective.worktree)} has uncommitted changes since the question; archive again`,
      );
    let tip = inspection.tip;
    let wip: string | undefined;
    if (!inspection.landed && inspection.worktree) {
      const dirty = await porcelain(exec, objective.worktree);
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
    // Unforced, git itself refuses a landed one that was written to since the
    // look above. It never removes one with submodules that way.
    if (inspection.worktree)
      await git.removeWorktree(objective.worktree, {
        force:
          !inspection.landed ||
          fs.existsSync(path.join(objective.worktree, ".gitmodules")),
      });
    await git.pruneWorktrees().catch(() => undefined);
    if (inspection.tip !== undefined)
      await git.run(["branch", "-D", objective.branch]);
    const archive: Archive = {
      outcome: inspection.landed ? "landed" : "set-aside",
      at: now.toISOString(),
      ...(tip ? { tip } : {}),
      ...(ref ? { ref } : {}),
    };
    archiveObjective(repo, objective.key, archive);
    return { archive, ...(wip ? { wip } : {}) };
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
