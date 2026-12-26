import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import {
  archivedObjectives,
  archivedSays,
  archiveObjectiveWorktree,
  inspectArchive,
  namedArchive,
  reattachWorktree,
  restoreArchived,
} from "../../../src/workflows/orca/objective-archive.ts";
import {
  createObjectiveWorktree,
  readAtTip,
} from "../../../src/workflows/orca/objective-session.ts";
import {
  executorLock,
  installPlan,
  journalEvents,
  loadObjective,
  loadRecords,
  objectiveDir,
  planningLock,
  saveProposal,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { commitFile, exec, git } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
async function setup(idea = "Ship it") {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const objective = await createObjectiveWorktree(exec, f.repo, {
    idea,
    base: "main",
    cwd: f.bare.main,
  });
  return { ...f, objective, key: objective.key };
}
/** A one-phase plan, its phase built (done) on the objective branch. */
function built(f: Awaited<ReturnType<typeof setup>>): string {
  updateObjective(f.repo, f.key, { requirements: [{ id: "R1", text: "a" }] });
  saveProposal(f.repo, f.key, {
    ...draft([phase(1)]),
    constraints: [],
    direction: [],
  });
  installPlan(f.repo, f.key, 1);
  const commit = commitFile(f.objective.worktree, "a.txt", "a\n");
  updatePhase(f.repo, f.key, "P1", {
    state: "active",
    executor: { kind: "loop" },
  });
  updatePhase(f.repo, f.key, "P1", { state: "done", commit });
  return commit;
}
const branchExists = (f: { bare: { main: string } }, branch: string) => {
  try {
    git(f.bare.main, "rev-parse", "--verify", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
};

describe("archiving an objective", () => {
  it("loses nothing that is written while it archives, and keeps a branch that moved", async () => {
    const f = await setup();
    fs.writeFileSync(path.join(f.objective.worktree, "draft.txt"), "draft\n");
    const inspection = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    // A file is saved once the wip commit is made, as the ref is written.
    const late = path.join(f.objective.worktree, "late.txt");
    const writing: typeof exec = {
      exec: (command, args, options) => {
        if (
          command === "git" &&
          args.includes("update-ref") &&
          !args.includes("-d")
        )
          fs.writeFileSync(late, "late\n");
        return exec.exec(command, args, options);
      },
    };
    await expect(
      archiveObjectiveWorktree(writing, f.repo, inspection),
    ).rejects.toThrow(
      /^orca-ship-it was written to while it was archived, so it and feature\/ship-it are kept \(what was committed is at refs\/orca\/archive\/ship-it too\); archive again/,
    );
    expect(fs.readFileSync(late, "utf8")).toBe("late\n");
    expect(branchExists(f, "feature/ship-it")).toBe(true);
    expect(loadObjective(f.repo, f.key).archive).toBeUndefined();

    // The branch moves between the removal and its deletion: it is kept.
    const again = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    let moved: string | undefined;
    const moving: typeof exec = {
      exec: async (command, args, options) => {
        if (command === "git" && args.includes("prune") && !moved) {
          git(f.bare.main, "branch", "-f", "feature/ship-it", "main");
          moved = git(f.bare.main, "rev-parse", "main");
        }
        return exec.exec(command, args, options);
      },
    };
    await expect(
      archiveObjectiveWorktree(moving, f.repo, again),
    ).rejects.toThrow(
      /^feature\/ship-it moved while it was archived, so the branch is kept; its worktree is removed, and the commits that were looked at are at refs\/orca\/archive\/\S*ship-it\. Archive again/,
    );
    expect(git(f.bare.main, "rev-parse", "feature/ship-it")).toBe(moved);
    // Under its key: the slug's ref has what the first attempt committed.
    expect(
      git(f.bare.main, "show", `refs/orca/archive/${f.key}:late.txt`),
    ).toBe("late");
    expect(loadObjective(f.repo, f.key).archive).toBeUndefined();
  });

  it("refuses a checkout that is on another branch, before and after it looked", async () => {
    const f = await setup();
    commitFile(f.objective.worktree, "a.txt", "a\n");
    const tip = git(f.bare.main, "rev-parse", "feature/ship-it");
    const inspection = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    git(f.objective.worktree, "checkout", "-q", "-b", "other");
    fs.writeFileSync(path.join(f.objective.worktree, "theirs.txt"), "t\n");
    const refusal =
      "orca-ship-it is on other, not on feature/ship-it, so what is there is not this objective's to set aside. Check feature/ship-it out there first (or finish a rebase that is under way)";
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow(refusal);
    // Switched after the look: nothing of the other branch is committed.
    await expect(
      archiveObjectiveWorktree(exec, f.repo, inspection),
    ).rejects.toThrow(`Nothing was removed: ${refusal}`);
    expect(git(f.objective.worktree, "rev-parse", "other")).toBe(tip);
    expect(git(f.bare.main, "rev-parse", "feature/ship-it")).toBe(tip);
    expect(fs.existsSync(path.join(f.objective.worktree, "theirs.txt"))).toBe(
      true,
    );
    git(f.objective.worktree, "checkout", "-q", "--detach");
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow("orca-ship-it is on no branch, not on feature/ship-it");
  });

  it("commits and removes only in the worktree this repository registered for the objective's branch", async () => {
    const f = await setup();
    const tip = commitFile(f.objective.worktree, "a.txt", "a\n");
    const dir = f.objective.worktree;
    const inspection = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    // Moved: the recorded directory is gone, and the branch still checked out.
    const moved = `${dir}-moved`;
    git(f.bare.main, "worktree", "move", dir, moved);
    const elsewhere =
      /feature\/ship-it is checked out in \S*orca-ship-it-moved, which is not the worktree this objective has on record/;
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow(elsewhere);
    await expect(
      archiveObjectiveWorktree(exec, f.repo, inspection),
    ).rejects.toThrow(elsewhere);
    expect(git(f.bare.main, "rev-parse", "feature/ship-it")).toBe(tip);
    // Another repository in its place, on a branch of the same name.
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "feature/ship-it");
    fs.writeFileSync(path.join(dir, "theirs.txt"), "theirs\n");
    for (const refused of [
      () => inspectArchive(exec, f.repo, f.key, f.bare.main),
      () => archiveObjectiveWorktree(exec, f.repo, inspection),
    ])
      await expect(refused()).rejects.toThrow(elsewhere);
    git(f.bare.main, "worktree", "remove", moved);
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow(/orca-ship-it is no worktree of this repository/);
    // Nothing was staged or committed there, and the branch is where it was.
    expect(git(dir, "status", "--porcelain")).toBe("?? theirs.txt");
    expect(git(f.bare.main, "rev-parse", "feature/ship-it")).toBe(tip);
    expect(loadObjective(f.repo, f.key).archive).toBeUndefined();
  });

  it("refuses work that one commit of everything would not keep, and a locked worktree", async () => {
    const f = await setup();
    const dir = f.objective.worktree;
    commitFile(dir, "a.txt", "a\n");
    const clean = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    // Staged in one version, changed again since.
    fs.writeFileSync(path.join(dir, "a.txt"), "staged\n");
    git(dir, "add", "a.txt");
    fs.writeFileSync(path.join(dir, "a.txt"), "later\n");
    const staged =
      "orca-ship-it has work that is only staged: a.txt is staged in one version and changed again since, and an archive would keep only the later one. Commit or unstage it there first";
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow(staged);
    await expect(archiveObjectiveWorktree(exec, f.repo, clean)).rejects.toThrow(
      `Nothing was removed: ${staged}`,
    );
    expect(git(dir, "show", ":a.txt")).toBe("staged");
    git(dir, "checkout", "-q", "HEAD", "--", "a.txt");
    // A repository of its own whose work git is told to pass over.
    const lib = path.join(f.bare.root, "lib-source");
    fs.mkdirSync(lib);
    git(lib, "init", "-q", "-b", "main");
    commitFile(lib, "lib.txt", "lib\n");
    git(
      dir,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "--quiet",
      "add",
      lib,
      "lib",
    );
    git(dir, "config", "-f", ".gitmodules", "submodule.lib.ignore", "all");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "add lib");
    fs.writeFileSync(path.join(dir, "lib", "lib.txt"), "work\n");
    expect(git(dir, "status", "--porcelain")).toBe("");
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow(
      "orca-ship-it has a repository of its own with work that an archive would not keep (lib)",
    );
    expect(fs.readFileSync(path.join(dir, "lib", "lib.txt"), "utf8")).toBe(
      "work\n",
    );
    git(path.join(dir, "lib"), "checkout", "-q", "--", "lib.txt");
    const sub = path.join(dir, "lib");
    const own = git(sub, "rev-parse", "--absolute-git-dir");
    const published = git(sub, "rev-parse", "HEAD");
    const refuses = (why: string) =>
      expect(inspectArchive(exec, f.repo, f.key, f.bare.main)).rejects.toThrow(
        why,
      );
    // A commit of its own that no remote of it has: it lives nowhere else.
    git(sub, "checkout", "-q", "--detach");
    commitFile(sub, "lib.txt", "next\n");
    const nested = git(sub, "rev-parse", "HEAD");
    git(dir, "add", "--force", "lib");
    await refuses(
      `orca-ship-it has a repository of its own, lib, with commits that no remote of it has, and they go with the worktree. Push them from there first (git --git-dir=${own} push origin HEAD:refs/heads/<a branch>)`,
    );
    // Named by an earlier commit of the branch only, the submodule being
    // back on what is published: still the one copy of it.
    git(dir, "commit", "-q", "-m", "move lib");
    git(sub, "checkout", "-q", "--detach", published);
    git(dir, "add", "--force", "lib");
    git(dir, "commit", "-q", "-m", "move lib back");
    await refuses(
      `orca-ship-it has a repository of its own, lib, and feature/ship-it names a commit of it that no remote of it has (${nested.slice(0, 7)}), which goes with the worktree. Push it first (git --git-dir=${own} push origin ${nested}:refs/heads/<a branch>)`,
    );
    // As it says: pushed, it is past that.
    git(
      dir,
      `--git-dir=${own}`,
      "push",
      "-q",
      "origin",
      `${nested}:refs/heads/next`,
    );
    await inspectArchive(exec, f.repo, f.key, f.bare.main);
    // A stash in one that was deinitialized since: its repository is still there.
    fs.writeFileSync(path.join(sub, "lib.txt"), "aside\n");
    git(sub, "stash", "-q");
    git(dir, "submodule", "--quiet", "deinit", "-f", "lib");
    await refuses(
      `orca-ship-it has a repository of its own, lib, with a stash, which goes with the worktree. Apply or drop it there first (git --git-dir=${own} stash list shows it; git submodule update --init checks out one that is not)`,
    );
    git(
      dir,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "--quiet",
      "update",
      "--init",
      "lib",
    );
    git(sub, "stash", "drop", "-q");
    // A new commit of it that a remote has, staged here: the branch's own change.
    git(sub, "checkout", "-q", "--detach", nested);
    git(dir, "add", "--force", "lib");
    // Locked: said as that, before and after the look.
    const unlocked = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    expect(unlocked.dirty).toEqual(["M  lib"]);
    git(f.bare.main, "worktree", "lock", "--reason", "on a stick", dir);
    const locked = `orca-ship-it is locked (on a stick), and git removes no locked worktree. git worktree unlock ${dir} unlocks it`;
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow(locked);
    await expect(
      archiveObjectiveWorktree(exec, f.repo, unlocked),
    ).rejects.toThrow(`Nothing was removed: ${locked}`);
    // And of a directory that is away, as on storage that is: the branch stays.
    fs.renameSync(dir, `${dir}-away`);
    await expect(
      archiveObjectiveWorktree(exec, f.repo, unlocked),
    ).rejects.toThrow(`Nothing was removed: ${locked}`);
    fs.renameSync(`${dir}-away`, dir);
    expect(branchExists(f, "feature/ship-it")).toBe(true);
    // Unlocked, it goes, its submodule with it: nothing there was changed.
    git(f.bare.main, "worktree", "unlock", dir);
    await archiveObjectiveWorktree(exec, f.repo, unlocked);
    expect(fs.existsSync(dir)).toBe(false);
    // The commit the kept gitlink names is still to be had.
    expect(git(lib, "cat-file", "-t", nested)).toBe("commit");
  });

  it("removes a landed objective's worktree and branch, and records it archived", async () => {
    const f = await setup();
    const commit = built(f);
    git(f.bare.main, "merge", "--ff-only", "feature/ship-it");
    const inspection = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    expect(inspection).toMatchObject({
      landed: true,
      tip: commit,
      dirty: [],
      worktree: true,
      unfinished: [],
    });
    const archived = await archiveObjectiveWorktree(exec, f.repo, inspection, {
      now: new Date("2026-11-07T00:00:00Z"),
    });
    const { archive, wip } = archived;
    // Said once it happened: what went, and how to take it back.
    expect(archivedSays(inspection, archived)).toBe(
      [
        "Archived Ship it: it is merged into the trunk.",
        "Removed the worktree orca-ship-it and the branch feature/ship-it.",
        "/obj archive --undo ship-it brings it back.",
      ].join("\n"),
    );
    expect(wip).toBeUndefined();
    expect(archive).toEqual({
      outcome: "landed",
      at: "2026-11-07T00:00:00.000Z",
      tip: commit,
    });
    expect(fs.existsSync(f.objective.worktree)).toBe(false);
    expect(branchExists(f, "feature/ship-it")).toBe(false);
    expect(git(f.bare.main, "worktree", "list")).not.toContain("orca-ship-it");
    expect(
      (await readAtTip(exec, f.repo, loadRecords(f.repo, f.key))).state,
    ).toBe("archived");
    expect(journalEvents(f.repo, f.key).at(-1)?.type).toBe("archived");
    // The executor lock it held is released.
    acquireOwnership(executorLock(f.repo, f.key)).release();
  });

  it("keeps what was written in a landed objective's worktree while it asked", async () => {
    const f = await setup();
    built(f);
    git(f.bare.main, "merge", "--ff-only", "feature/ship-it");
    const landed = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    expect(landed.landed).toBe(true);
    const late = path.join(f.objective.worktree, "late.txt");
    fs.writeFileSync(late, "late");
    await expect(
      archiveObjectiveWorktree(exec, f.repo, landed),
    ).rejects.toThrow(
      "got uncommitted changes while it was looked at, and nothing was removed; archive again",
    );
    expect(fs.readFileSync(late, "utf8")).toBe("late");
    expect(branchExists(f, "feature/ship-it")).toBe(true);
    expect(loadObjective(f.repo, f.key).archive).toBeUndefined();
    // Written once that was looked at, git keeps it.
    fs.rmSync(late);
    let looks = 0;
    const racing: typeof exec = {
      exec: async (command, args, options) => {
        const result = await exec.exec(command, args, options);
        if (args[0] === "status" && ++looks === 1)
          fs.writeFileSync(late, "late");
        return result;
      },
    };
    await expect(
      archiveObjectiveWorktree(racing, f.repo, landed),
    ).rejects.toThrow();
    expect(looks).toBe(1);
    expect(fs.readFileSync(late, "utf8")).toBe("late");
    expect(branchExists(f, "feature/ship-it")).toBe(true);
    // Asked again, it is said to be dirty, and kept as a commit.
    const again = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    expect(again).toMatchObject({ landed: false, dirty: ["?? late.txt"] });
    const { wip } = await archiveObjectiveWorktree(exec, f.repo, again);
    expect(git(f.bare.main, "show", `${wip}:late.txt`)).toBe("late");
  });
  it("sets aside one not landed: a dirty tree as one wip commit, its tip kept, then undo and reopen", async () => {
    const f = await setup();
    const commit = built(f);
    fs.writeFileSync(path.join(f.objective.worktree, "a.txt"), "changed\n");
    fs.mkdirSync(path.join(f.objective.worktree, "notes"));
    fs.writeFileSync(path.join(f.objective.worktree, "notes", "b.txt"), "b\n");
    const inspection = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    expect(inspection).toMatchObject({
      landed: false,
      tip: commit,
      worktree: true,
    });
    expect(inspection.dirty).toHaveLength(2);
    const archived = await archiveObjectiveWorktree(exec, f.repo, inspection);
    const { archive, wip } = archived;
    expect(archivedSays(inspection, archived)).toBe(
      [
        "Set Ship it aside: it has not landed.",
        `Its uncommitted changes were committed as "wip: Ship it" (${wip?.slice(0, 7)}).`,
        "Removed the worktree orca-ship-it and the branch feature/ship-it.",
        "Its commits are kept at refs/orca/archive/ship-it. /obj archive --undo ship-it brings it back.",
      ].join("\n"),
    );
    expect(wip).toBeDefined();
    expect(archive).toMatchObject({
      outcome: "set-aside",
      tip: wip,
      ref: "refs/orca/archive/ship-it",
    });
    expect(git(f.bare.main, "rev-parse", "refs/orca/archive/ship-it")).toBe(
      wip,
    );
    expect(git(f.bare.main, "log", "-1", "--format=%s %P", wip ?? "")).toBe(
      `wip: Ship it ${commit}`,
    );
    expect(git(f.bare.main, "show", `${wip}:notes/b.txt`)).toBe("b");
    expect(fs.existsSync(f.objective.worktree)).toBe(false);
    expect(branchExists(f, "feature/ship-it")).toBe(false);
    expect(
      (await readAtTip(exec, f.repo, loadRecords(f.repo, f.key))).state,
    ).toBe("abandoned");
    expect(archivedObjectives(f.repo).map((o) => o.key)).toEqual([f.key]);
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow("Ship it is already archived (set-aside)");

    // Undo: the branch is back at the kept tip, the ref and record gone.
    const restored = await restoreArchived(exec, f.repo, f.key);
    expect(restored.archive).toBeUndefined();
    expect(git(f.bare.main, "rev-parse", "feature/ship-it")).toBe(wip);
    expect(() =>
      git(f.bare.main, "rev-parse", "--verify", "refs/orca/archive/ship-it"),
    ).toThrow();
    expect(journalEvents(f.repo, f.key).at(-1)?.type).toBe("restored");
    // Every phase is done and no final acceptance was settled.
    expect(
      (await readAtTip(exec, f.repo, loadRecords(f.repo, f.key))).state,
    ).toBe("verify");
    // Opening adds the worktree back on the branch, once.
    expect(
      await reattachWorktree(exec, f.repo, loadObjective(f.repo, f.key)),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(f.objective.worktree, "notes", "b.txt"),
        "utf8",
      ),
    ).toBe("b\n");
    expect(git(f.objective.worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
      "feature/ship-it",
    );
    expect(
      await reattachWorktree(exec, f.repo, loadObjective(f.repo, f.key)),
    ).toBe(false);
  });

  it("refuses to archive or restore an objective whose records cannot all be read, before any Git operation", async () => {
    const f = await setup();
    const commit = built(f);
    fs.writeFileSync(path.join(f.objective.worktree, "a.txt"), "changed\n");
    const inspection = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    const reportFile = path.join(objectiveDir(f.repo, f.key), "report.json");
    const report = fs.readFileSync(reportFile, "utf8");
    const old = JSON.stringify({ ...JSON.parse(report), version: 1 });
    fs.writeFileSync(reportFile, old);
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow("report.json is a version 1 record");
    await expect(
      archiveObjectiveWorktree(exec, f.repo, inspection),
    ).rejects.toThrow("report.json is a version 1 record");
    // Nothing committed, removed or deleted; the lock is not left behind.
    expect(git(f.bare.main, "rev-parse", "refs/heads/feature/ship-it")).toBe(
      commit,
    );
    expect(git(f.objective.worktree, "status", "--porcelain")).toContain(
      "a.txt",
    );
    expect(fs.existsSync(f.objective.worktree)).toBe(true);
    expect(() =>
      git(f.bare.main, "rev-parse", "--verify", "refs/orca/archive/ship-it"),
    ).toThrow();
    // Set aside while it reads, then unreadable again: undo changes nothing.
    fs.writeFileSync(reportFile, report);
    const { wip } = await archiveObjectiveWorktree(exec, f.repo, inspection);
    fs.writeFileSync(reportFile, old);
    await expect(restoreArchived(exec, f.repo, f.key)).rejects.toThrow(
      "report.json is a version 1 record",
    );
    expect(branchExists(f, "feature/ship-it")).toBe(false);
    expect(git(f.bare.main, "rev-parse", "refs/orca/archive/ship-it")).toBe(
      wip,
    );
    fs.writeFileSync(reportFile, report);
    // Named, an archive that does not read is refused by name: it is not
    // passed over, and an unknown name is still simply not there.
    expect(namedArchive(f.repo, "ship-it")?.key).toBe(f.key);
    expect(namedArchive(f.repo, f.key)?.key).toBe(f.key);
    expect(namedArchive(f.repo, "nothing")).toBeUndefined();
    const objectiveFile = path.join(
      objectiveDir(f.repo, f.key),
      "objective.json",
    );
    const stored = fs.readFileSync(objectiveFile, "utf8");
    fs.writeFileSync(
      objectiveFile,
      JSON.stringify({ ...JSON.parse(stored), version: 1 }),
    );
    for (const ref of ["ship-it", f.key])
      expect(() => namedArchive(f.repo, ref)).toThrow(
        "objective.json is a version 1 record",
      );
    expect(archivedObjectives(f.repo)).toEqual([]);
    fs.writeFileSync(objectiveFile, stored);
    expect(
      (await restoreArchived(exec, f.repo, f.key)).archive,
    ).toBeUndefined();
  });
  it("sets aside a merged branch whose tree is dirty, so nothing is lost", async () => {
    const f = await setup();
    built(f);
    git(f.bare.main, "merge", "--ff-only", "feature/ship-it");
    fs.writeFileSync(path.join(f.objective.worktree, "late.txt"), "late\n");
    const inspection = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    expect(inspection.landed).toBe(false);
    const { archive } = await archiveObjectiveWorktree(
      exec,
      f.repo,
      inspection,
    );
    expect(archive.outcome).toBe("set-aside");
    expect(git(f.bare.main, "show", "refs/orca/archive/ship-it:late.txt")).toBe(
      "late",
    );
  });

  it("keeps a second set-aside objective of the same slug under its key", async () => {
    const f = await setup();
    const first = await archiveObjectiveWorktree(
      exec,
      f.repo,
      await inspectArchive(exec, f.repo, f.key, f.bare.main),
    );
    expect(first.archive.ref).toBe("refs/orca/archive/ship-it");
    commitFile(f.bare.main, "main.txt", "moved\n");
    // Keys are per second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const again = await createObjectiveWorktree(exec, f.repo, {
      idea: "Ship it",
      base: "main",
      cwd: f.bare.main,
    });
    commitFile(again.worktree, "second.txt", "2\n");
    const second = await archiveObjectiveWorktree(
      exec,
      f.repo,
      await inspectArchive(exec, f.repo, again.key, f.bare.main),
    );
    expect(second.archive.ref).toBe(`refs/orca/archive/${again.key}`);
    expect(git(f.bare.main, "rev-parse", "refs/orca/archive/ship-it")).toBe(
      first.archive.tip,
    );
    // Undo of either while the other's branch is back is refused.
    await restoreArchived(exec, f.repo, again.key);
    await expect(restoreArchived(exec, f.repo, f.key)).rejects.toThrow(
      "Branch feature/ship-it exists again; remove or rename it first",
    );
  });

  it("refuses while an executor holds it, or from inside its worktree", async () => {
    const f = await setup();
    const lock = acquireOwnership(executorLock(f.repo, f.key));
    await expect(
      inspectArchive(exec, f.repo, f.key, f.bare.main),
    ).rejects.toThrow(
      "A build of Ship it runs. /obj open ship-it goes to it, and /obj stop there stops the build",
    );
    // Taken between the question and the archive: refused, nothing removed.
    lock.release();
    const inspection = await inspectArchive(exec, f.repo, f.key, f.bare.main);
    const again = acquireOwnership(executorLock(f.repo, f.key));
    await expect(
      archiveObjectiveWorktree(exec, f.repo, inspection),
    ).rejects.toThrow("A build of Ship it runs.");
    again.release();
    expect(fs.existsSync(f.objective.worktree)).toBe(true);

    await expect(
      inspectArchive(
        exec,
        f.repo,
        f.key,
        path.join(f.objective.worktree, "sub"),
      ),
    ).rejects.toThrow("This session is in orca-ship-it");

    // Planning began while git was asked: an archive ends no pass.
    const planning = acquireOwnership(planningLock(f.repo, f.key));
    let ended = false;
    await expect(
      archiveObjectiveWorktree(exec, f.repo, inspection, {
        within: async (archive) => {
          ended = true;
          return archive();
        },
      }),
    ).rejects.toThrow(
      "Ship it is being planned. /obj open ship-it goes to it, and /obj stop there stops the planning",
    );
    expect(ended).toBe(false);
    planning.release();

    // The branch moved after the question.
    commitFile(f.objective.worktree, "moved.txt", "m\n");
    await expect(
      archiveObjectiveWorktree(exec, f.repo, inspection),
    ).rejects.toThrow(
      "feature/ship-it moved while it was looked at, and nothing was removed; archive again",
    );
  });
});
