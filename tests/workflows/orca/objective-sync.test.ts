import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireOwnership,
  type ExecutionScope,
} from "../../../src/core/execution/api.ts";
import { checksFile } from "../../../src/workflows/orca/checks.ts";
import { buildOf, LoopExecutor } from "../../../src/workflows/orca/loop.ts";
import { type Phase, verdict } from "../../../src/workflows/orca/objective.ts";
import { inspectArchive } from "../../../src/workflows/orca/objective-archive.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  executorLock,
  installPlan,
  journal,
  journalEvents,
  loadRecords,
  objectiveDir,
  saveDecision,
  saveProposal,
  spikeLock,
  startSpike,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { SyncRunner } from "../../../src/workflows/orca/objective-sync.ts";
import {
  liveDigest,
  objectiveSignature,
  objectiveView,
} from "../../../src/workflows/orca/objective-view.ts";
import { commitFile, exec, git } from "../../core/worktree/fixture.ts";
import {
  contextOf,
  fixture,
  type StageScriptRequest,
  scriptRunner,
} from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Scripted agents: the implementer writes its phase's files, everybody else is content. */
function scripted() {
  const reviews: string[] = [];
  const agent = scriptRunner((async (request: StageScriptRequest) => {
    const context = contextOf(request);
    if (request.stage === "implement") {
      for (const file of context.item.files)
        fs.writeFileSync(
          path.join(request.options.cwd as string, file),
          `${context.item.id}\n`,
        );
      return {
        message: `feat: ${context.item.title}`,
        summary: "Wrote it",
        declines: [],
        status: "done",
        questions: [],
        readings: [],
      };
    }
    if (request.stage === "review") {
      reviews.push(JSON.stringify(context));
      return { findings: [] };
    }
    if (request.stage === "verify")
      return {
        coverage: ["R1", "R2"].map((briefId) => ({
          briefId,
          met: true,
          evidence: briefId,
        })),
        blockers: [],
      };
    throw new Error(`Unexpected stage ${request.stage}`);
  }) as never);
  return { agent, reviews };
}

type Check = { id: string; run: string };
async function setup(check: string | Check[] = "true", base = "main") {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const objectiveOf = async (idea: string, phases: Phase[]) => {
    const { key, worktree } = await createObjectiveWorktree(exec, f.repo, {
      idea,
      base,
      cwd: f.bare.main,
    });
    updateObjective(f.repo, key, {
      outcome: "Two files",
      requirements: [
        { id: "R1", text: "Deliver a.txt" },
        { id: "R2", text: "Deliver b.txt" },
      ],
      constraints: [{ id: "C1", text: "Only those" }],
    });
    saveDecision(f.repo, key, {
      question: "Which line ending?",
      state: "decided",
      source: "discussion",
      options: [],
      decision: "LF",
    });
    installPlan(f.repo, key, saveProposal(f.repo, key, draft(phases)).number);
    return { key, worktree };
  };
  const { key, worktree } = await objectiveOf("Two files", [
    phase(1),
    phase(2),
  ]);
  fs.mkdirSync(path.dirname(checksFile(f.repo.root)), { recursive: true });
  fs.writeFileSync(
    checksFile(f.repo.root),
    JSON.stringify({
      provenance: { derivedAt: "2026-11-06T12:00:00.000Z", sources: {} },
      checks: (typeof check === "string"
        ? [{ id: "suite", run: check }]
        : check
      ).map((one) => ({ ...one, timeout: 60, gate: "phase" })),
    }),
  );
  const { agent, reviews } = scripted();
  const executor = new LoopExecutor(f.pi, {
    agent,
    preflight: async () => {},
  });
  const syncs = new SyncRunner();
  const scopes = new Set<ExecutionScope>();
  const told: string[] = [];
  const sync = (of = key) =>
    syncs.run(
      {
        exec,
        ctx: f.ctx,
        repo: f.repo,
        agent,
        scopes,
        tell: (said) => told.push(said),
      },
      of,
    );
  const build = async (options = {}) =>
    (await executor.start(f.ctx, f.repo, key, options)).done;
  const records = () => loadRecords(f.repo, key);
  const types = () => journalEvents(f.repo, key).map(({ type }) => type);
  const trunk = (file: string, content: string) =>
    commitFile(f.bare.main, file, content);
  const hook = (name: string, script: string) => {
    const file = path.join(f.bare.commonDir, "hooks", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return file;
  };
  /** What a refusal, a conflict and an answer of "up to date" must leave alone. */
  const state = () => ({
    head: git(worktree, "rev-parse", "HEAD"),
    status: git(worktree, "status", "--porcelain"),
    index: git(worktree, "write-tree"),
    main: git(f.bare.main, "rev-parse", "HEAD"),
    base: records().objective.base,
  });
  return {
    ...f,
    ...{ key, worktree, reviews, syncs, scopes, told, sync, build },
    ...{ records, types, trunk, state, objectiveOf, hook },
  };
}

describe("/obj sync", { timeout: 60_000 }, () => {
  it("merges the base with a merge commit, proves it, and has the objective accepted again", async () => {
    const s = await setup();
    await s.build();
    const before = s.state();
    const tip = before.head;
    const verdictNow = () =>
      verdict(
        s.records().report,
        s.records().verification,
        git(s.worktree, "rev-parse", "HEAD"),
      );
    expect(verdictNow()).toBe("verified");
    const phases = s.records().plan?.phases;
    const commit = s.trunk("t.txt", "t\n");

    const { said, level } = await s.sync();
    expect(level).toBe("success");
    expect(said).toContain(`Merged 1 commit of main (${commit.slice(0, 7)})`);
    expect(said).toContain("nothing was fetched");
    expect(said).toContain("Checks passed: suite");
    expect(said).toContain("Final acceptance is pending again");
    expect(git(s.worktree, "log", "-1", "--format=%P")).toBe(
      `${tip} ${commit}`,
    );
    expect(s.state()).toMatchObject({
      status: "",
      main: commit,
      base: { ref: "main", commit },
    });
    // The phases keep their commits; the acceptance of the old tip is worth nothing.
    expect(s.records().plan?.phases).toEqual(phases);
    expect(s.records().verification.pending).toBe(true);
    expect(verdictNow()).toBe("stale");
    expect(
      (await inspectArchive(exec, s.repo, s.key, s.bare.main)).landed,
    ).toBe(false);
    expect(s.scopes.size).toBe(0);

    await s.build();
    expect(verdictNow()).toBe("verified");
    expect(s.records().verification.last?.commit).toBe(s.state().head);
  });

  it("says it is up to date, or landed, and changes nothing", async () => {
    const s = await setup();
    const before = s.state();
    const events = s.types();
    expect((await s.sync()).said).toContain("is up to date with main");
    await s.build();
    git(s.bare.main, "merge", "--no-ff", "--no-edit", "feature/two-files");
    const landed = s.state();
    expect((await s.sync()).said).toContain("has landed");
    expect(s.state()).toEqual(landed);
    expect(before.base).toEqual(landed.base);
    expect(s.types().slice(0, events.length)).toEqual(events);
    expect(s.types()).not.toContain("synced");
  });

  it("names the files in conflict and leaves nothing; what is merged by hand is recorded and checked", async () => {
    const s = await setup();
    await s.build({ until: "P1" });
    const commit = s.trunk("a.txt", "theirs\n");
    const before = s.state();
    const events = s.types();
    const { said, level } = await s.sync();
    expect(level).toBe("warning");
    expect(said).toContain("conflicts with feature/two-files in a.txt");
    expect(s.state()).toEqual(before);
    expect(s.types()).toEqual(events);
    expect(() => git(s.worktree, "rev-parse", "MERGE_HEAD")).toThrow();

    expect(() => git(s.worktree, "merge", "main")).toThrow();
    // Somebody is at it: their work is not dropped.
    await expect(s.sync()).rejects.toThrow("A merge is under way");
    fs.writeFileSync(path.join(s.worktree, "a.txt"), "both\n");
    git(s.worktree, "add", "a.txt");
    await expect(s.sync()).rejects.toThrow("A merge is under way");
    git(s.worktree, "commit", "--no-edit");
    expect((await s.sync()).said).toContain("was merged into");
    expect(s.records()).toMatchObject({
      objective: { base: { commit } },
      sync: { last: { red: [] } },
    });
  });

  it("undoes the merge when a hook of the repository refuses it", async () => {
    const s = await setup();
    s.trunk("t.txt", "t\n");
    const before = s.state();
    s.hook("pre-merge-commit", "echo no merges >&2\nexit 1");
    await expect(s.sync()).rejects.toThrow("no merges");
    expect(s.state()).toEqual(before);
    expect(s.records().sync).toBeUndefined();
  });

  it("refuses what is not between phases", async () => {
    const s = await setup();
    s.trunk("t.txt", "t\n");
    const before = s.state();
    fs.writeFileSync(path.join(s.worktree, "x.txt"), "x\n");
    await expect(s.sync()).rejects.toThrow("uncommitted changes (x.txt)");
    fs.rmSync(path.join(s.worktree, "x.txt"));

    const lock = acquireOwnership(executorLock(s.repo, s.key));
    await expect(s.sync()).rejects.toThrow("A build of Two files is running");
    lock.release();
    const planning = acquireOwnership(
      path.join(objectiveDir(s.repo, s.key), "planning-owner"),
    );
    await expect(s.sync()).rejects.toThrow("A planning pass");
    planning.release();

    let spike: ReturnType<typeof acquireOwnership> | undefined;
    const { id } = startSpike(
      s.repo,
      s.key,
      { question: "?", minutes: 1, commit: before.head },
      (id) => {
        spike = acquireOwnership(spikeLock(s.repo, s.key, id));
        return { worktree: "/nowhere", worktreeIdentity: "none" };
      },
    );
    await expect(s.sync()).rejects.toThrow(`Spike ${id} is still running`);
    spike?.release();

    updatePhase(s.repo, s.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    await expect(s.sync()).rejects.toThrow("P1 is under way");
    expect(s.state()).toEqual(before);
  });

  it("keeps a merge that breaks a check, and says it is the merge's", async () => {
    // Red once both the phase's file and the trunk's are there.
    const s = await setup("! { test -f a.txt && test -f t.txt; }");
    await s.build();
    const commit = s.trunk("t.txt", "t\n");
    const { said, level } = await s.sync();
    expect(level).toBe("warning");
    expect(said).toContain("suite failed (it passes on main alone)");
    expect(s.records()).toMatchObject({
      objective: { base: { commit } },
      baseline: [],
      verification: { pending: true },
      sync: { last: { red: [{ check: "suite", trunk: false }] } },
    });
    const shown = await objectiveView(exec, s.repo, s.key);
    expect(shown.sync).toContain("suite failed (it passes on main alone)");
    // Asked again, it says so again and does nothing.
    const events = s.types();
    expect(await s.sync()).toMatchObject({
      level: "warning",
      said: expect.stringContaining("suite failed"),
    });
    expect(s.types()).toEqual(events);
    expect(git(s.bare.main, "worktree", "list")).not.toContain("orca..");
  });

  it("tells a check that is red on the base alone too", async () => {
    const s = await setup("! test -f t.txt");
    s.trunk("t.txt", "t\n");
    expect((await s.sync()).said).toContain(
      "suite failed (it fails on main alone too)",
    );
    expect(s.records().baseline).toEqual([]);
  });

  it("reviews a later phase against the merge, without the base's changes", async () => {
    const s = await setup();
    await s.build({ until: "P1" });
    s.trunk("t.txt", "from the trunk\n");
    await s.sync();
    expect(s.records().verification.pending).toBe(false);
    s.reviews.length = 0;
    await s.build();
    expect(s.reviews[0]).toContain("b.txt");
    expect(s.reviews.join()).not.toContain("from the trunk");
    // Its own checks ran on it since: nothing is left to say of the sync.
    expect(s.records().sync).toBeUndefined();
  });

  it("settles a sync that died before, in and after its merge", async () => {
    const s = await setup();
    await s.build();
    const commit = s.trunk("t.txt", "t\n");
    const tip = s.state().head;
    const announce = () => journal(s.repo, s.key, "syncing", { tip, commit });
    // In it: git merged and never committed.
    announce();
    expect(s.records().verification.pending).toBe(true);
    git(s.worktree, "merge", "--no-ff", "--no-commit", commit);
    await expect(s.build()).rejects.toThrow("/obj sync finishes it first");
    expect(await liveDigest(exec, s.repo, s.key)).toContain(
      "Sync: interrupted; /obj sync finishes it",
    );
    expect((await s.sync()).said).toContain("Merged 1 commit");
    expect(s.types()).toContain("sync-undone");
    expect(git(s.worktree, "log", "-1", "--format=%P")).toBe(
      `${tip} ${commit}`,
    );

    // Killed as git wrote the files: nobody can tell whose they are.
    journal(s.repo, s.key, "syncing", { tip: s.state().head, commit });
    fs.writeFileSync(path.join(s.worktree, "half.txt"), "t\n");
    await expect(s.sync()).rejects.toThrow("may have left them");
    fs.rmSync(path.join(s.worktree, "half.txt"));

    // After it: the merge is there, the record is not.
    const next = s.trunk("u.txt", "u\n");
    journal(s.repo, s.key, "syncing", { tip: s.state().head, commit: next });
    git(s.worktree, "merge", "--no-ff", "--no-edit", next);
    const { head } = s.state();
    expect((await s.sync()).said).toContain("was merged into");
    expect(s.state().head).toBe(head);
    expect(s.records().objective.base.commit).toBe(next);
    expect(s.records().sync?.open).toBeUndefined();
  });

  it("drops no merge but the one it announced", async () => {
    const s = await setup();
    const commit = s.trunk("t.txt", "t\n");
    const tip = s.state().head;
    // To look at what git makes of it, before it is committed.
    git(s.worktree, "merge", "--no-ff", "--no-commit", commit);
    const before = s.state();
    await expect(s.sync()).rejects.toThrow("A merge is under way");
    // Announced from another tip, then with another commit.
    const other = git(s.worktree, "commit-tree", "-m", "x", `${tip}^{tree}`);
    for (const open of [
      { tip: other, commit },
      { tip, commit: other },
    ]) {
      journal(s.repo, s.key, "syncing", open);
      await expect(s.sync()).rejects.toThrow("A merge is under way");
    }
    expect(s.state()).toEqual(before);
    expect(git(s.worktree, "rev-parse", "MERGE_HEAD")).toBe(commit);
    journal(s.repo, s.key, "syncing", { tip, commit });
    expect((await s.sync()).said).toContain("Merged 1 commit");
  });

  it("overwrites no file that git ignores", async () => {
    const s = await setup();
    fs.appendFileSync(
      path.join(s.bare.commonDir, "info", "exclude"),
      "\nlocal*\n",
    );
    const mine = (file: string) => path.join(s.worktree, file);
    fs.writeFileSync(mine("local.env"), "mine\n");
    fs.mkdirSync(mine("local"));
    fs.writeFileSync(mine("local/deep"), "mine\n");
    fs.writeFileSync(mine("local-file"), "mine\n");
    fs.writeFileSync(mine("local-other"), "mine\n");
    // The file itself, a file for a directory, and a directory for a file.
    for (const file of ["local.env", "local", "local-file/x", "t.txt"]) {
      const at = path.join(s.bare.main, file);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, "theirs\n");
    }
    git(s.bare.main, "add", "-f", ".");
    git(s.bare.main, "commit", "-m", "feat: track them");
    const before = s.state();
    await expect(s.sync()).rejects.toThrow(
      /does not track: local-file, local\.env, local\/deep\. Move/,
    );
    expect(s.state()).toEqual(before);
    expect(s.types()).not.toContain("syncing");
    for (const file of ["local.env", "local/deep", "local-file"]) {
      expect(fs.readFileSync(mine(file), "utf8")).toBe("mine\n");
      fs.rmSync(mine(file));
    }
    expect((await s.sync()).said).toContain("Merged 1 commit");
    expect(fs.readFileSync(mine("local-other"), "utf8")).toBe("mine\n");
  });

  it("overwrites no ignored file whose name begins with a space", async () => {
    const s = await setup();
    fs.appendFileSync(
      path.join(s.bare.commonDir, "info", "exclude"),
      "\n*.env\n",
    );
    const mine = path.join(s.worktree, " local.env");
    fs.writeFileSync(mine, "mine\n");
    fs.writeFileSync(path.join(s.bare.main, " local.env"), "theirs\n");
    git(s.bare.main, "add", "-f", ".");
    git(s.bare.main, "commit", "-m", "feat: track it");
    await expect(s.sync()).rejects.toThrow("does not track");
    expect(fs.readFileSync(mine, "utf8")).toBe("mine\n");
  });

  it("merges into no other branch that was checked out meanwhile", async () => {
    const s = await setup();
    commitFile(s.worktree, "both.txt", "ours\n");
    s.trunk("both.txt", "theirs\n");
    const { head } = s.state();
    git(s.worktree, "branch", "elsewhere");
    // Git runs it on each trial, and the second is right before the merge.
    const calls = path.join(s.bare.commonDir, "calls");
    const driver = s.hook(
      "driver",
      `echo x >> '${calls}'\n[ $(wc -l < '${calls}') -lt 2 ] || git -C '${s.worktree}' symbolic-ref HEAD refs/heads/elsewhere`,
    );
    git(s.bare.main, "config", "merge.slow.driver", `'${driver}'`);
    fs.writeFileSync(
      path.join(s.bare.commonDir, "info", "attributes"),
      "both.txt merge=slow\n",
    );
    await expect(s.sync()).rejects.toThrow("nothing was merged");
    expect(git(s.worktree, "rev-parse", "elsewhere")).toBe(head);
    expect(s.types()).not.toContain("syncing");
  });

  it("records no sync that lost what the branch had", async () => {
    const s = await setup();
    commitFile(s.worktree, "mine.txt", "mine\n");
    const tip = s.state().head;
    const commit = s.trunk("t.txt", "t\n");
    journal(s.repo, s.key, "syncing", { tip, commit });
    git(s.worktree, "reset", "--hard", commit);
    await expect(s.sync()).rejects.toThrow(`git reset --hard ${tip}`);
    expect(s.types()).not.toContain("synced");
    git(s.worktree, "reset", "--hard", tip);
    expect((await s.sync()).said).toContain("Merged 1 commit");
  });

  it("records no sync when HEAD moved to anything but the merge", async () => {
    const s = await setup();
    const { base, head } = s.state();
    s.trunk("t.txt", "t\n");
    // Somebody commits in the worktree while git merges, which git then refuses.
    const hook = s.hook(
      "pre-merge-commit",
      `git update-ref HEAD $(git commit-tree -p HEAD -m own HEAD^{tree})\nexit 1`,
    );
    await expect(s.sync()).rejects.toThrow("is not that merge");
    expect(s.state().head).not.toBe(head);
    expect(s.records().objective.base).toEqual(base);
    expect(s.types()).not.toContain("synced");
    expect(s.records().sync?.open).toMatchObject({ tip: head });
    // Not from the announced tip: theirs to end. Then the next one settles it.
    await expect(s.sync()).rejects.toThrow("A merge is under way");
    git(s.worktree, "merge", "--abort");
    fs.rmSync(hook);
    expect((await s.sync()).said).toContain("Merged 1 commit");
    expect(s.types()).toContain("sync-undone");
  });

  it("takes a commit that a hook made on top of the merge", async () => {
    const s = await setup();
    const commit = s.trunk("t.txt", "t\n");
    s.hook("post-merge", "git commit -q --allow-empty -m stamp");
    expect((await s.sync()).level).toBe("success");
    expect(git(s.worktree, "log", "-1", "--format=%s")).toBe("stamp");
    expect(s.records().sync?.last?.tip).toBe(s.state().head);
    expect(s.records().objective.base.commit).toBe(commit);
  });

  it("resolves a base of HEAD where the objective was made, not in its worktree", async () => {
    const s = await setup("true", "HEAD");
    expect(git(s.bare.commonDir, "symbolic-ref", "HEAD")).toBe(
      "refs/heads/main",
    );
    await s.build({ until: "P1" });
    expect((await s.sync()).said).toContain("up to date");
    const commit = s.trunk("a.txt", "theirs\n");
    // What it says to do has to mean the same in the worktree.
    expect((await s.sync()).said).toContain(
      `git merge ${commit.slice(0, 12)},`,
    );
    s.trunk("t.txt", "t\n");
    git(s.bare.main, "rm", "-q", "a.txt");
    git(s.bare.main, "commit", "-m", "chore: drop it");
    expect((await s.sync()).said).toContain("Merged 3 commits of HEAD");
    expect(s.records().objective.base.commit).toBe(s.state().main);

    git(
      s.bare.commonDir,
      "symbolic-ref",
      "HEAD",
      "refs/heads/feature/two-files",
    );
    await expect(s.sync()).rejects.toThrow("is feature/two-files itself now");
  });

  it("checks a merge made by hand though its record was cut short", async () => {
    const s = await setup();
    await s.build();
    const commit = s.trunk("t.txt", "t\n");
    git(s.worktree, "merge", "--no-edit", "main");
    await s.sync();
    // As if it had died between the new base and the event that says so.
    const file = path.join(objectiveDir(s.repo, s.key), "journal.jsonl");
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const synced = lines.findIndex((line) => line.includes('"synced"'));
    expect(lines[synced - 1]).toContain('"syncing"');
    fs.writeFileSync(file, `${lines.slice(0, synced).join("\n")}\n`);
    expect(s.records().objective.base.commit).toBe(commit);
    expect(s.records().verification.pending).toBe(true);
    expect((await s.sync()).said).toContain("Checks passed: suite");
    expect(s.records().sync?.open).toBeUndefined();
  });

  it("ends git and its hooks when its Pi is killed, and settles what they left", async () => {
    const s = await setup();
    const commit = s.trunk("t.txt", "t\n");
    const pids = path.join(s.bare.commonDir, "pids");
    const hook = s.hook(
      "pre-merge-commit",
      `echo $$ $PPID > ${pids}.new && mv ${pids}.new ${pids}\nsleep 60`,
    );
    const script = new URL("objective-sync-child.ts", import.meta.url);
    const pi = spawn(
      process.execPath,
      [
        ...["--no-warnings", "--experimental-transform-types"],
        ...[fileURLToPath(script), JSON.stringify(s.repo), s.key],
      ],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    cleanups.unshift(() => pi.kill("SIGKILL"));
    await expect
      .poll(() => fs.existsSync(pids), { timeout: 20_000 })
      .toBe(true);
    const running = fs.readFileSync(pids, "utf8").trim().split(" ").map(Number);
    expect(running).toHaveLength(2);
    // No spike starts under it, as no sync starts under a spike.
    expect(() =>
      startSpike(s.repo, s.key, { question: "?", minutes: 1, commit }),
    ).toThrow("is being synced");
    expect((await objectiveView(exec, s.repo, s.key)).sync).toBeUndefined();

    const gone = new Promise((resolve) => pi.on("exit", resolve));
    pi.kill("SIGKILL");
    await gone;
    const alive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    await expect
      .poll(() => running.filter(alive), { timeout: 10_000 })
      .toEqual([]);
    // Its lock is not stale yet, and nobody shows it as a sync that runs.
    expect(fs.existsSync(path.join(executorLock(s.repo, s.key), "sync"))).toBe(
      true,
    );
    expect((await objectiveView(exec, s.repo, s.key)).sync).toContain(
      "interrupted",
    );
    expect(await liveDigest(exec, s.repo, s.key)).toContain(
      "Sync: interrupted; /obj sync finishes it",
    );
    await expect(s.sync()).rejects.toThrow("is being recovered");

    fs.rmSync(hook);
    // Git runs that hook before it writes MERGE_HEAD: nothing proves whose
    // the files are.
    await expect
      .poll(() => s.sync().then(({ said }) => said, String), {
        timeout: 30_000,
        interval: 1000,
      })
      .toContain("may have left them");
    git(s.worktree, "reset", "--hard");
    expect((await s.sync()).said).toContain("Merged 1 commit");
    expect(s.types().filter((type) => type.startsWith("sync"))).toEqual([
      ...["syncing", "sync-undone", "syncing", "synced", "sync-checked"],
    ]);
  });

  it("runs on the base what a failed check needs, or says nothing of it", async () => {
    const test = { id: "test", run: "test -f out.log && ! test -f t.txt" };
    const setUp = async (build: string) => {
      const s = await setup([{ id: "build", run: build }, test]);
      fs.appendFileSync(
        path.join(s.bare.commonDir, "info", "exclude"),
        "\nout.log\n",
      );
      s.trunk("t.txt", "t\n");
      return s;
    };
    const s = await setUp("touch out.log");
    expect((await s.sync()).said).toContain(
      "test failed (it fails on main alone too)",
    );
    // The branch has what it needs, and the base does not.
    const other = await setUp("test -f made.txt && touch out.log");
    commitFile(other.worktree, "made.txt", "");
    await other.sync();
    expect(other.records().sync?.last?.red).toEqual([{ check: "test" }]);
  });

  it("is shown while it runs, can be stopped, and runs unfinished checks again", async () => {
    const s = await setup("test -f go || exec sleep 30");
    const commit = s.trunk("t.txt", "t\n");
    const running = s.sync();
    await expect
      .poll(() => s.told.join(), { timeout: 10_000 })
      .toContain("Running the checks");
    expect(buildOf(s.repo, s.key)).toMatchObject({ sync: true });
    expect((await objectiveView(exec, s.repo, s.key)).executor).toBeUndefined();
    await expect(s.build()).rejects.toThrow("being synced with its base");
    expect(s.syncs.stop("another")).toBe(false);
    expect(s.syncs.stop(s.key)).toBe(true);
    expect((await running).said).toContain("Stopped before its checks");
    expect(s.records().objective.base.commit).toBe(commit);
    expect(s.records().sync?.last?.red).toBeUndefined();
    expect(buildOf(s.repo, s.key)).toBeUndefined();

    fs.writeFileSync(path.join(s.worktree, "go"), "");
    git(s.worktree, "add", "go");
    git(s.worktree, "commit", "-m", "chore: go");
    expect((await s.sync()).said).toContain("Checks passed: suite");
  });
});

describe("what an objective says of its base and the others", {
  timeout: 60_000,
}, () => {
  it("tells how far it is behind, and notices when the base moves", async () => {
    const s = await setup();
    const signature = () => objectiveSignature(s.repo, [s.key], undefined);
    expect(await objectiveView(exec, s.repo, s.key)).not.toHaveProperty(
      "behind",
    );
    const before = signature();
    s.trunk("t.txt", "t\n");
    s.trunk("u.txt", "u\n");
    expect(signature()).not.toBe(before);
    expect(await objectiveView(exec, s.repo, s.key)).toMatchObject({
      behind: 2,
    });
    expect(await liveDigest(exec, s.repo, s.key)).toContain(
      "Behind main: 2 commits; /obj sync merges them in",
    );
  });

  it("names who else plans the same files, until they are done or archived", async () => {
    const s = await setup();
    const other = await s.objectiveOf("Another one", [
      phase(1, { files: ["a.txt", "src/x.ts"] }),
      phase(2, { files: ["c.txt"] }),
    ]);
    const overlaps = async () =>
      (await objectiveView(exec, s.repo, s.key)).overlaps;
    expect(await overlaps()).toEqual([
      {
        key: other.key,
        slug: "another-one",
        title: "Another one",
        files: ["a.txt"],
      },
    ]);
    expect(await liveDigest(exec, s.repo, s.key)).toContain(
      "Plans the same files as Another one (another-one): a.txt",
    );
    updatePhase(s.repo, other.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    expect(await overlaps()).toHaveLength(1);
    archiveObjective(s.repo, other.key, {
      outcome: "set-aside",
      at: "2026-11-07T00:00:00.000Z",
    });
    expect(await overlaps()).toEqual([]);
  });

  it("does not count a phase that is done", async () => {
    const s = await setup();
    await s.objectiveOf("Another one", [
      phase(1, { files: ["a.txt"] }),
      phase(2, { files: ["c.txt"] }),
    ]);
    await s.build({ until: "P1" });
    expect((await objectiveView(exec, s.repo, s.key)).overlaps).toEqual([]);
  });
});
