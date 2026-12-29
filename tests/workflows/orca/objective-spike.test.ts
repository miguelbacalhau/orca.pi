import { type ChildProcess, spawn } from "node:child_process";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, vi } from "vitest";
import {
  acquireOwnership,
  currentExecutionScope,
  type Exec,
  type ExecutionScope,
  probeOwnership,
  STALE_MS,
} from "../../../src/core/execution/api.ts";
import { scratchIdentity } from "../../../src/core/worktree/api.ts";
import { refreshLogRoot } from "../../../src/session/agents/api.ts";
import type { Spike } from "../../../src/workflows/orca/objective.ts";
import { RESAVE } from "../../../src/workflows/orca/objective.ts";
import {
  archiveObjectiveWorktree,
  inspectArchive,
} from "../../../src/workflows/orca/objective-archive.ts";
import type { SnapshotAgent } from "../../../src/workflows/orca/objective-research.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  type SpikeOutcome,
  SpikeRunner,
  type SpikeRunnerOptions,
  spikeLeft,
  spikeNotes,
  spikesOwed,
  sweepSpikes,
} from "../../../src/workflows/orca/objective-spike.ts";
import {
  archiveLock,
  archiveObjective,
  beginSpikeRemoval,
  continueSpike,
  endSpike,
  journalEvents,
  judgeSpike,
  loadObjective,
  loadSpikes,
  objectiveDir,
  settleSpike,
  spikeLock,
  spikeScratchPrefix,
  startSpike,
} from "../../../src/workflows/orca/objective-store.ts";
import { shownError } from "../../../src/workflows/orca/refusals.ts";
import {
  type StageRunner,
  stageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import { commitFile, exec, git } from "../../core/worktree/fixture.ts";
import { it } from "../../shard.ts";
import { fixture } from "./fixture.ts";

const uuid = vi.hoisted(() => ({ fixed: undefined as string | undefined }));
vi.mock("node:crypto", async (original) => {
  const actual = await original<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: () => uuid.fixed ?? actual.randomUUID(),
  };
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  uuid.fixed = undefined;
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const findings = {
  verdict: "yes" as const,
  answer: "The library streams",
  tried: ["ran `node probe.js`: 3 chunks"],
  learned: ["It streams by default (probe.js)"],
  limits: ["Only tried small bodies"],
  faked: ["The body is a fixture, not a real upload"],
  look: "node probe.js",
};
const hanging = () => vi.fn<StageRunner>(() => new Promise<never>(() => {}));
async function setup(agent: StageRunner, options: SpikeRunnerOptions = {}) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const objective = await createObjectiveWorktree(exec, f.repo, {
    idea: "Add retry backoff",
    base: "main",
    cwd: f.bare.main,
  });
  const run: SnapshotAgent = {
    exec,
    ctx: f.ctx,
    repo: f.repo,
    agent,
    scopes: new Set<ExecutionScope>(),
  };
  const scratch = () =>
    fs.readdirSync(f.repo.root).filter((name) => name.includes("spike"));
  const ended: Array<{ spike: Spike; outcome: SpikeOutcome }> = [];
  const lost: unknown[] = [];
  const kept: string[][] = [];
  const spikes = new SpikeRunner({
    retry: 10,
    ...options,
    onKept: (_ctx, _repo, _key, why) => kept.push(why),
    onEnd: (_ctx, _repo, _key, spike, outcome) =>
      ended.push({ spike, outcome }),
    onLost: (_ctx, _repo, _key, _spike, error) => lost.push(error),
  });
  const registered = () => git(f.bare.main, "worktree", "list");
  return {
    ...f,
    objective,
    key: objective.key,
    run,
    scratch,
    spikes,
    ended,
    lost,
    kept,
    registered,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const types = (s: Setup) =>
  journalEvents(s.repo, s.key)
    .map((e) => e.type)
    .filter((type) => type.startsWith("spike"));
const lockOf = (s: Setup, id: string) =>
  probeOwnership(spikeLock(s.repo, s.key, id)).verdict;

/**
 * Has every directory get one inode, as if each took that of the last one
 * gone, and one time it was made: `later` moves that on.
 */
function reuseInodes(made = 1n): { later(): void } {
  const { lstatSync } = fs;
  const platform = vi
    .spyOn(process, "platform", "get")
    .mockReturnValue("linux");
  const numbered = (...args: Parameters<typeof lstatSync>) => {
    const stat = lstatSync(...args);
    if (stat?.isDirectory())
      Object.assign(
        stat,
        typeof stat.ino === "bigint"
          ? { ino: 1n, birthtimeNs: made }
          : { ino: 1 },
      );
    return stat;
  };
  Object.assign(nodeFs, { lstatSync: numbered });
  syncBuiltinESMExports();
  cleanups.push(() => {
    platform.mockRestore();
    Object.assign(nodeFs, { lstatSync });
    syncBuiltinESMExports();
  });
  return {
    later: () => {
      made += 1n;
    },
  };
}

describe("a spike", () => {
  it("answers its question in a writable scratch worktree at the branch tip, and keeps its findings and its code", async () => {
    let seen: { cwd: string; listed: string[]; held: boolean } | undefined;
    const agent = vi.fn<StageRunner>(async (request) => {
      const cwd = request.options.cwd as string;
      // The scratch tree is the agent's to break.
      fs.writeFileSync(path.join(cwd, "probe.js"), "console.log(1)\n");
      seen = {
        cwd,
        listed: fs.readdirSync(cwd),
        held: lockOf(s, "S1") === "held",
      };
      return findings as never;
    });
    const s = await setup(agent as StageRunner);
    const tip = commitFile(s.objective.worktree, "later.txt", "later\n");
    const active = await s.spikes.start(s.run, s.key, {
      question: " Does the library stream? ",
      minutes: 5,
    });
    // It returned at launch: the record says running, and the session owns it.
    expect(active.spike).toMatchObject({
      id: "S1",
      state: "running",
      question: "Does the library stream?",
      minutes: 5,
      commit: tip,
    });
    expect(active.row).toMatchObject({ model: "fake/model" });
    const cwd = active.spike.worktree as string;
    expect(path.dirname(cwd)).toBe(s.repo.root);
    expect(path.basename(cwd)).toMatch(
      new RegExp(`^orca\\.\\.spike-${s.key}-s1-[0-9a-f]{8}$`),
    );
    expect(s.spikes.active.size).toBe(1);
    const spike = await active.done;
    expect(spike).toMatchObject({ id: "S1", state: "done", ...findings });
    expect(spike.endedAt).toBeDefined();
    // Verified gone, so the record no longer names it.
    expect(spike.worktree).toBeUndefined();
    // What it wrote is on a ref of its own.
    expect(spike.ref).toBe(`refs/orca/${s.key}/S1`);
    expect(loadSpikes(s.repo, s.key)).toEqual([spike]);
    const request = agent.mock.calls[0][0];
    expect(request.stage).toBe("spike");
    expect(request.options).toMatchObject({
      model: "fake/model",
      noExtensions: true,
      tools: ["read", "grep", "find", "ls", "bash", "edit", "write"],
      web: true,
      subject: { objective: s.key },
    });
    expect(JSON.parse(request.prompt)).toMatchObject({
      spike: "S1",
      question: "Does the library stream?",
      timeboxMinutes: 5,
      notes: `${path.basename(cwd)}.notes.json`,
    });
    expect(seen?.cwd).toBe(cwd);
    expect(seen?.listed).toContain("later.txt");
    expect(seen?.held).toBe(true);
    // Nothing of the experiment is left: no worktree, no lock, no scope.
    expect(s.scratch()).toEqual([]);
    expect(s.registered()).not.toContain("spike");
    expect(git(s.objective.worktree, "rev-parse", "HEAD")).toBe(tip);
    expect(lockOf(s, "S1")).toBe("free");
    expect(s.run.scopes.size).toBe(0);
    expect(s.spikes.active.size).toBe(0);
    expect(s.ended).toEqual([{ spike, outcome: { stopped: false } }]);
    expect(types(s)).toEqual(["spike-started", "spike-ended"]);
    const document = fs.readFileSync(
      path.join(objectiveDir(s.repo, s.key), "spikes", "S1.md"),
      "utf8",
    );
    expect(document).toContain("# Spike S1");
    expect(document).toContain("Verdict: yes · 5 min timebox");
    expect(document).toContain("- It streams by default (probe.js)");
    // The next one takes the next id.
    const next = await s.spikes.start(s.run, s.key, { question: "And big?" });
    expect(next.spike).toMatchObject({ id: "S2", minutes: 20 });
    await next.done;
  });

  it("keeps the code it wrote on a ref of its own, without its notes, however it ends", async () => {
    const write = (cwd: string, body: string) => {
      fs.writeFileSync(path.join(cwd, "probe.js"), body);
      fs.writeFileSync(path.join(cwd, "README.md"), "changed by the spike\n");
      fs.writeFileSync(
        spikeNotes(cwd),
        JSON.stringify({ faked: ["no auth"], look: "node probe.js" }),
      );
    };
    const agent = vi
      .fn<StageRunner>()
      .mockImplementationOnce(async ({ options }) => {
        write(options.cwd as string, "answered\n");
        // Staged, its notes would be kept beside the work.
        git(options.cwd as string, "add", "-A");
        return findings as never;
      })
      .mockImplementationOnce(({ options }) => {
        write(options.cwd as string, "out of time\n");
        return new Promise<never>(() => {});
      })
      .mockImplementationOnce(async ({ options }) => {
        write(options.cwd as string, "failed\n");
        throw new Error("agent crashed");
      })
      .mockImplementationOnce(({ options }) => {
        write(options.cwd as string, "stopped\n");
        return new Promise<never>(() => {});
      });
    const s = await setup(agent as StageRunner, { minute: 20 });
    commitFile(s.objective.worktree, "README.md", "as the branch has it\n");
    const tip = git(s.objective.worktree, "rev-parse", "HEAD");
    const ended: Spike[] = [];
    for (const question of ["Answers?", "Times out?", "Fails?"])
      ended.push(
        await (await s.spikes.start(s.run, s.key, { question, minutes: 1 }))
          .done,
      );
    const stopped = await s.spikes.start(s.run, s.key, { question: "Stops?" });
    await vi.waitFor(() => expect(agent).toHaveBeenCalledTimes(4));
    stopped.stop("Stopped by the user");
    ended.push(await stopped.done);
    expect(ended.map(({ state, ref }) => [state, ref])).toEqual([
      ["done", `refs/orca/${s.key}/S1`],
      ["done", `refs/orca/${s.key}/S2`],
      ["abandoned", `refs/orca/${s.key}/S3`],
      ["done", `refs/orca/${s.key}/S4`],
    ]);
    // The one the user stopped keeps what it had noted by then.
    expect(ended[3]).toMatchObject({
      verdict: "inconclusive",
      faked: ["no auth"],
      look: "node probe.js",
      limits: [expect.stringMatching(/was cut off \(Stopped by the user\)/)],
    });
    // One ref each, and none beside it for what was staged.
    expect(
      git(s.bare.main, "for-each-ref", "--format=%(refname)", "refs/orca"),
    ).toBe([1, 2, 3, 4].map((n) => `refs/orca/${s.key}/S${n}`).join("\n"));
    // What the notes said of the code is in the findings of one out of time.
    expect(ended[1]).toMatchObject({
      faked: ["no auth"],
      look: "node probe.js",
    });
    expect(ended[0]).toMatchObject({
      faked: findings.faked,
      look: findings.look,
    });
    for (const [n, body] of [
      "answered",
      "out of time",
      "failed",
      "stopped",
    ].entries()) {
      const { ref, refCommit } = ended[n];
      expect(git(s.bare.main, "rev-parse", ref as string)).toBe(refCommit);
      // A commit on the tip the spike started from, and on no branch.
      expect(git(s.bare.main, "rev-parse", `${ref}^`)).toBe(tip);
      expect(git(s.bare.main, "show", `${ref}:probe.js`)).toBe(body);
      expect(git(s.bare.main, "show", `${ref}:README.md`)).toBe(
        "changed by the spike",
      );
      expect(
        git(s.bare.main, "ls-tree", "-r", "--name-only", ref as string),
      ).not.toContain("notes");
    }
    expect(git(s.objective.worktree, "rev-parse", "HEAD")).toBe(tip);
    expect(git(s.objective.worktree, "status", "--porcelain")).toBe("");
    expect(s.scratch()).toEqual([]);
    const document = fs.readFileSync(
      path.join(objectiveDir(s.repo, s.key), "spikes", "S1.md"),
      "utf8",
    );
    expect(document).toContain(
      `Its code is kept on refs/orca/${s.key}/S1, for reference only`,
    );
    expect(document).toContain("## Look\n\nnode probe.js");
    expect(document).toContain(
      "## Faked\n\n- The body is a fixture, not a real upload",
    );
  });

  it("keeps the worktree whose code cannot be saved, until a sweep can save it", async () => {
    const agent = vi
      .fn<StageRunner>()
      .mockImplementationOnce(async ({ options }) => {
        // A repository of its own: git would keep its commit and none of its files.
        const nested = path.join(options.cwd as string, "nested");
        fs.mkdirSync(nested);
        git(nested, "init", "-q");
        commitFile(nested, "inner.txt", "inner\n");
        fs.writeFileSync(path.join(options.cwd as string, "probe.js"), "x\n");
        return findings as never;
      })
      .mockImplementationOnce(async ({ options }) => {
        // No checkout any more: nothing says what its files are a change of.
        fs.rmSync(path.join(options.cwd as string, ".git"));
        return findings as never;
      })
      .mockResolvedValue(findings as never);
    const s = await setup(agent as StageRunner);
    const spike = await (
      await s.spikes.start(s.run, s.key, { question: "Nested?" })
    ).done;
    // Its findings are recorded, and nothing of its code is thrown away.
    expect(spike).toMatchObject({ state: "done", verdict: "yes" });
    expect(spike.unsaved).toMatch(/nested: a repository of its own/);
    expect(spike.ref).toBeUndefined();
    const cwd = spike.worktree as string;
    expect(fs.existsSync(path.join(cwd, "probe.js"))).toBe(true);
    expect(s.ended[0].outcome).toMatchObject({ stopped: false, unsaved: true });
    expect(s.ended[0].outcome.problem).toMatch(/could not be saved/);
    // Neither the next spike's sweep nor an archive's removes it unsaved,
    // and the next spike says that it is still there.
    const broken = await (
      await s.spikes.start(s.run, s.key, { question: "Broken?" })
    ).done;
    expect(s.kept).toHaveLength(1);
    expect(s.kept[0][0]).toMatch(/Spike S1's code could not be saved/);
    expect(fs.existsSync(cwd)).toBe(true);
    // Nor one that is no checkout any more, whose files nothing could save.
    expect(broken.unsaved).toMatch(/no checkout of the objective's repository/);
    expect(fs.existsSync(broken.worktree as string)).toBe(true);
    fs.rmSync(broken.worktree as string, { recursive: true });
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      /Spike S1's code could not be saved .* remove it yourself to give the code up/,
    );
    expect(fs.existsSync(cwd)).toBe(true);
    // Once it can be saved, it is, and only then removed.
    fs.rmSync(path.join(cwd, "nested"), { recursive: true });
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    const [saved, gone] = loadSpikes(s.repo, s.key);
    // The one the user removed has nothing left to save.
    expect(gone.unsaved).toBeUndefined();
    expect(gone.worktree).toBeUndefined();
    expect(saved).toMatchObject({
      state: "done",
      ref: `refs/orca/${s.key}/S1`,
    });
    expect(saved.unsaved).toBeUndefined();
    expect(saved.worktree).toBeUndefined();
    expect(git(s.bare.main, "show", `${saved.ref}:probe.js`)).toBe("x");
    expect(s.scratch()).toEqual([]);
  });

  it("keeps the worktree when files changed inside a submodule, which no commit would hold", async () => {
    const allow = ["-c", "protocol.file.allow=always"];
    const agent = vi
      .fn<StageRunner>()
      .mockImplementationOnce(async ({ options }) => {
        const cwd = options.cwd as string;
        git(cwd, ...allow, "submodule", "update", "--init", "-q");
        fs.writeFileSync(path.join(cwd, "sub ü", "inner.txt"), "changed\n");
        // A directory where its notes go is no notes file: it is left alone.
        fs.mkdirSync(spikeNotes(cwd));
        fs.writeFileSync(path.join(spikeNotes(cwd), "code.js"), "code\n");
        return findings as never;
      })
      .mockImplementationOnce(async ({ options }) => {
        // Where the submodule is not checked out, git looks at nothing.
        const sub = path.join(options.cwd as string, "sub ü");
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, "probe.js"), "probe\n");
        return findings as never;
      });
    const s = await setup(agent as StageRunner);
    const library = path.join(s.repo.root, "library");
    fs.mkdirSync(library);
    git(library, "init", "-q");
    commitFile(library, "inner.txt", "inner\n");
    git(
      s.objective.worktree,
      ...allow,
      ...["submodule", "add", "-q", library, "sub ü"],
    );
    git(s.objective.worktree, "commit", "-q", "-m", "add a submodule");
    const spike = await (
      await s.spikes.start(s.run, s.key, { question: "Inside?" })
    ).done;
    expect(spike.unsaved).toMatch(/sub ü: a repository of its own/);
    const cwd = spike.worktree as string;
    expect(fs.readFileSync(path.join(cwd, "sub ü", "inner.txt"), "utf8")).toBe(
      "changed\n",
    );
    expect(fs.existsSync(path.join(spikeNotes(cwd), "code.js"))).toBe(true);
    // A new file alone, where the user's git shows no untracked files.
    git(path.join(cwd, "sub ü"), "checkout", "-q", "--", "inner.txt");
    fs.rmSync(spikeNotes(cwd), { recursive: true });
    fs.writeFileSync(path.join(cwd, "sub ü", "new.txt"), "new\n");
    const hide = ["config", "status.showUntrackedFiles", "no"];
    git(path.join(cwd, "sub ü"), ...hide);
    git(cwd, ...hide);
    expect(git(cwd, "status", "--porcelain", "--ignore-submodules=none")).toBe(
      "",
    );
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      /sub ü: a repository of its own/,
    );
    expect(fs.existsSync(path.join(cwd, "sub ü", "new.txt"))).toBe(true);
    const beside = await (
      await s.spikes.start(s.run, s.key, { question: "Beside?" })
    ).done;
    expect(beside.unsaved).toMatch(/sub ü: a repository of its own/);
    expect(
      fs.existsSync(path.join(beside.worktree as string, "sub ü", "probe.js")),
    ).toBe(true);
  });

  it("ends every process of the agent when the timebox runs out, and only then reads its notes", async () => {
    let existed: boolean | undefined;
    let ending: boolean | undefined;
    const agent = vi.fn<StageRunner>((request) => {
      const cwd = request.options.cwd as string;
      const write = (notes: object) =>
        fs.writeFileSync(spikeNotes(cwd), JSON.stringify(notes));
      write({ verdict: "no", answer: "Early guess" });
      let killed: () => void = () => {};
      const exited = new Promise<void>((resolve) => {
        killed = resolve;
      }).then(async () => {
        // The process takes a while to die, and writes on its way out.
        await new Promise((resolve) => setTimeout(resolve, 40));
        existed = fs.existsSync(cwd);
        // Only its notes are left to read: no stop would change its end.
        ending = [...s.spikes.active.values()][0]?.ending();
        write({
          verdict: "partial",
          answer: "Streams, untested past 1 MB",
          tried: ["ran probe", 7, ""],
          learned: "not a list",
        });
      });
      currentExecutionScope()?.registerChild({
        kill: () => killed(),
        drain: () => exited,
      });
      return new Promise<never>(() => {});
    });
    const s = await setup(agent as StageRunner, { minute: 20 });
    const spike = await (
      await s.spikes.start(s.run, s.key, { question: "Streams?", minutes: 1 })
    ).done;
    // The notes the dying process wrote last are the ones recorded, and
    // the worktree was still there while it died.
    expect(existed).toBe(true);
    expect(ending).toBe(true);
    expect(s.ended[0].outcome).toEqual({ stopped: false });
    expect(spike).toMatchObject({
      state: "done",
      verdict: "partial",
      answer: "Streams, untested past 1 MB",
      tried: ["ran probe"],
      learned: [],
    });
    expect(spike.limits.at(-1)).toMatch(/^The 1 min timebox ran out/);
    expect(s.scratch()).toEqual([]);
    expect(s.run.scopes.size).toBe(0);
  });

  it("is inconclusive when the timebox runs out on no notes, whatever the branch tracks", async () => {
    const s = await setup(hanging() as StageRunner, { minute: 20 });
    // Notes the branch carries are code under test, never findings.
    commitFile(
      s.objective.worktree,
      "spike-notes.json",
      JSON.stringify({ verdict: "yes", answer: "Planted" }),
    );
    const spike = await (
      await s.spikes.start(s.run, s.key, { question: "Streams?", minutes: 1 })
    ).done;
    expect(spike).toMatchObject({
      state: "done",
      verdict: "inconclusive",
      tried: [],
      learned: [],
    });
    expect(spike.answer).toMatch(/timebox ran out/);
    expect(s.scratch()).toEqual([]);
  });

  it("runs no more once its turn is over, also when its lock could not be let go", async () => {
    const s = await setup(async () => findings as never);
    const lock = spikeLock(s.repo, s.key, "S1");
    const real = nodeFs.renameSync;
    const rename = vi
      .spyOn(nodeFs, "renameSync")
      .mockImplementation((from, to) => {
        if (from === lock && String(to).endsWith(".released.lock"))
          throw new Error("the disk is full");
        real(from, to);
      });
    syncBuiltinESMExports();
    try {
      const { done } = await s.spikes.start(s.run, s.key, {
        question: "Streams?",
      });
      await expect(done).rejects.toThrow("the disk is full");
      expect(loadSpikes(s.repo, s.key)).toMatchObject([{ state: "done" }]);
      // Whoever says what runs here reads this.
      expect([...s.spikes.active.keys()]).toEqual([]);
    } finally {
      rename.mockRestore();
      syncBuiltinESMExports();
    }
  });
  it("is abandoned, its worktree removed, when its agent fails or answers out of shape", async () => {
    const agent = vi
      .fn<StageRunner>()
      .mockRejectedValueOnce(new Error("agent crashed"))
      .mockResolvedValueOnce({ verdict: "maybe" } as never);
    const s = await setup(agent as StageRunner);
    const first = await (
      await s.spikes.start(s.run, s.key, { question: "Streams?" })
    ).done;
    expect(first).toMatchObject({
      id: "S1",
      state: "abandoned",
      error: "agent crashed",
    });
    expect(first.verdict).toBeUndefined();
    // It changed no file: there is no code to keep.
    expect(first.ref).toBeUndefined();
    expect(git(s.bare.main, "for-each-ref", "refs/orca")).toBe("");
    const second = await (
      await s.spikes.start(s.run, s.key, { question: "Streams?" })
    ).done;
    expect(second).toMatchObject({ id: "S2", state: "abandoned" });
    expect(second.error).toMatch(/spike findings/);
    expect(s.scratch()).toEqual([]);
    expect(types(s)).toEqual([
      "spike-started",
      "spike-ended",
      "spike-started",
      "spike-ended",
    ]);
  });

  it("is abandoned for the reason it was stopped, and says it was stopped", async () => {
    const hang = hanging();
    const s = await setup(hang as StageRunner);
    const one = await s.spikes.start(s.run, s.key, { question: "One?" });
    const two = await s.spikes.start(s.run, s.key, { question: "Two?" });
    await vi.waitFor(() => expect(hang).toHaveBeenCalledTimes(2));
    await s.spikes.stop(s.key, "The objective was archived");
    expect(await one.done).toMatchObject({
      state: "abandoned",
      error: "The objective was archived",
    });
    expect(await two.done).toMatchObject({ id: "S2", state: "abandoned" });
    expect(s.ended.map((e) => e.outcome)).toEqual([
      { stopped: true },
      { stopped: true },
    ]);
    expect(s.scratch()).toEqual([]);
    expect(s.spikes.active.size).toBe(0);
    // A stop that lands right behind the answer, before the spike took it.
    let answer: (value: unknown) => void = () => {};
    hang.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve as never;
        }),
    );
    const late = await s.spikes.start(s.run, s.key, { question: "Late?" });
    await vi.waitFor(() => expect(hang).toHaveBeenCalledTimes(3));
    expect(late.ending()).toBe(false);
    answer(findings);
    late.stop("Stopped by the user");
    expect(late.ending()).toBe(true);
    expect(await late.done).toMatchObject({
      state: "abandoned",
      error: "Stopped by the user",
    });
    // Stopped while its worktree was still being added: the add finishes,
    // so git is left no half-made, locked registration.
    const early = await s.spikes.start(s.run, s.key, { question: "Three?" });
    await s.spikes.stopAll("Its session ended before it did");
    expect(await early.done).toMatchObject({
      id: "S4",
      state: "abandoned",
      error: "Its session ended before it did",
    });
    expect(hang).toHaveBeenCalledTimes(3);
    expect(s.scratch()).toEqual([]);
    expect(s.registered()).not.toContain("spike");
    expect(s.run.scopes.size).toBe(0);
  });

  it("ends a real agent of the stage runner, every process of it, when stopped and when out of time", async () => {
    const s = await setup(stageRunner({} as never), { minute: 1500 });
    Object.assign(s.ctx, {
      sessionManager: { getSessionId: () => "spike-session" },
    });
    await refreshLogRoot(exec, s.bare.main);
    s.run.agent = stageRunner(s.ctx);
    // The sweep of what still works in the worktree finds nothing here (no
    // `lsof`, and the agent leaves the directory, for where /proc is read),
    // so only the end of the agent's own scope can end these processes.
    s.run.exec = {
      exec: (command, args, options) =>
        command === "lsof"
          ? Promise.resolve({
              stdout: "",
              stderr: "",
              code: 0,
              killed: false,
              truncated: false,
            })
          : exec.exec(command, args, options),
    };
    // A `pi` that works on in a process of its own and never answers.
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "orca-fake-pi-"));
    const pids = path.join(bin, "pids");
    let over = false;
    cleanups.unshift(() => {
      // Whatever a failed assertion left running.
      if (!over && fs.existsSync(pids))
        for (const pid of fs.readFileSync(pids, "utf8").split(/\s+/))
          try {
            if (pid) process.kill(Number(pid), "SIGKILL");
          } catch {
            // Gone, as it should be.
          }
      fs.rmSync(bin, { recursive: true, force: true });
    });
    fs.writeFileSync(
      path.join(bin, "pi"),
      `#!/bin/sh
printf '{"verdict":"partial","answer":"Halfway"}' > "$(basename "$PWD").notes.json"
cd /
sleep 600 &
echo "$$ $!" >> ${JSON.stringify(pids)}
wait
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    /** The nth agent's own pid and its child's, once both are written. */
    const started = (count: number) =>
      vi.waitFor(() => {
        const lines = [
          ...fs.readFileSync(pids, "utf8").matchAll(/^(\d+) (\d+)\n/gm),
        ];
        expect(lines).toHaveLength(count);
        return lines[count - 1].slice(1).map(Number);
      });
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const stopped = await s.spikes.start(s.run, s.key, {
      question: "Stopped?",
      minutes: 100,
    });
    const first = await started(1);
    expect(first.every(alive)).toBe(true);
    stopped.stop("Stopped by the user");
    expect(await stopped.done).toMatchObject({
      state: "done",
      verdict: "partial",
      answer: "Halfway",
    });
    expect(first.some(alive)).toBe(false);
    expect(s.ended[0].outcome).toEqual({ stopped: true });
    // Out of time: the same end, and the notes the real agent left are read.
    const timed = await s.spikes.start(s.run, s.key, {
      question: "Timed?",
      minutes: 1,
    });
    const second = await started(2);
    expect(second.every(alive)).toBe(true);
    expect(await timed.done).toMatchObject({
      state: "done",
      verdict: "partial",
      answer: "Halfway",
    });
    expect(second.some(alive)).toBe(false);
    over = true;
    expect(s.scratch()).toEqual([]);
    expect(s.registered()).not.toContain("spike");
    expect(s.run.scopes.size).toBe(0);
  });

  it("refuses an empty question, a timebox out of range, a branch that does not resolve and an archived objective, writing nothing", async () => {
    const agent = vi.fn<StageRunner>(async () => findings as never);
    const s = await setup(agent as StageRunner);
    await expect(
      s.spikes.start(s.run, s.key, { question: "  " }),
    ).rejects.toThrow("A spike needs its question");
    for (const minutes of [0, 1.5, 121])
      await expect(
        s.spikes.start(s.run, s.key, { question: "Q?", minutes }),
      ).rejects.toThrow("1 to 120 minutes");
    // No tip, no spike: never the base commit in its place.
    const branch = `refs/heads/${s.objective.branch}`;
    const tip = git(s.bare.main, "rev-parse", branch);
    git(s.bare.main, "update-ref", "-d", branch);
    await expect(
      s.spikes.start(s.run, s.key, { question: "Q?" }),
    ).rejects.toThrow("does not resolve, so there is no tip to spike on");
    git(s.bare.main, "update-ref", branch, tip);
    archiveObjective(s.repo, s.key, {
      outcome: "set-aside",
      at: new Date().toISOString(),
    });
    await expect(
      s.spikes.start(s.run, s.key, { question: "Q?" }),
    ).rejects.toThrow("is archived");
    expect(agent).not.toHaveBeenCalled();
    expect(loadSpikes(s.repo, s.key)).toEqual([]);
    expect(s.scratch()).toEqual([]);
  });

  it("refuses a scratch path that already exists, and leaves what is there alone", async () => {
    const agent = vi.fn<StageRunner>(async () => findings as never);
    const s = await setup(agent as StageRunner);
    const taken = path.join(
      s.repo.root,
      `${spikeScratchPrefix(s.key, "S1")}deadbeef`,
    );
    fs.mkdirSync(taken);
    fs.writeFileSync(path.join(taken, "mine.txt"), "not a spike's\n");
    uuid.fixed = "deadbeef-0000-4000-8000-000000000000";
    await expect(
      s.spikes.start(s.run, s.key, { question: "Q?" }),
    ).rejects.toThrow("EEXIST");
    uuid.fixed = undefined;
    expect(fs.readFileSync(path.join(taken, "mine.txt"), "utf8")).toBe(
      "not a spike's\n",
    );
    expect(loadSpikes(s.repo, s.key)).toEqual([]);
    expect(lockOf(s, "S1")).toBe("free");
    expect(agent).not.toHaveBeenCalled();
    // The id was never given, so the next start takes it, elsewhere.
    const spike = await (await s.spikes.start(s.run, s.key, { question: "Q?" }))
      .done;
    expect(spike).toMatchObject({ id: "S1", state: "done" });
    expect(fs.existsSync(path.join(taken, "mine.txt"))).toBe(true);
  });

  it("never removes the worktree under processes it could not end, until somebody saw them gone", async () => {
    const agent = vi.fn<StageRunner>(async (request) => {
      currentExecutionScope()?.registerChild({
        kill: () => {},
        drain: () => Promise.reject(new Error("pid 7 would not die")),
      });
      fs.writeFileSync(path.join(request.options.cwd as string, "p.js"), "p\n");
      return findings as never;
    });
    const s = await setup(agent as StageRunner);
    const stuck = await (
      await s.spikes.start(s.run, s.key, { question: "One?" })
    ).done;
    expect(stuck).toMatchObject({
      state: "done",
      verdict: "yes",
      undrained: "pid 7 would not die",
    });
    const cwd = stuck.worktree as string;
    expect(fs.existsSync(cwd)).toBe(true);
    expect(s.ended[0].outcome).toEqual({
      stopped: false,
      problem: "pid 7 would not die",
      undrained: true,
      // What it wrote is on no ref until they are seen gone.
      unsaved: true,
    });
    expect(
      fs.readFileSync(
        path.join(objectiveDir(s.repo, s.key), "spikes", "S1.md"),
        "utf8",
      ),
    ).toContain(`remove ${cwd} once they are gone`);
    // Its lock is free, and still no sweep takes the tree: not the next
    // spike's, not an archive's.
    expect(lockOf(s, "S1")).toBe("free");
    // Nothing saved its code while its processes might still write.
    expect(stuck.ref).toBeUndefined();
    await sweepSpikes(exec, s.repo, s.key);
    expect(fs.existsSync(cwd)).toBe(true);
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      `remove ${cwd} yourself once they are gone`,
    );
    expect(fs.existsSync(cwd)).toBe(true);
    // The sweep found nothing working there any more, and saved it.
    expect(loadSpikes(s.repo, s.key)[0]).toMatchObject({
      worktree: cwd,
      ref: `refs/orca/${s.key}/S1`,
    });
    expect(git(s.bare.main, "show", `refs/orca/${s.key}/S1:p.js`)).toBe("p");
    // Nor when an older Orca recorded its identity in another form.
    const record = path.join(objectiveDir(s.repo, s.key), "spikes", "S1.json");
    const older = { ...stuck, worktreeIdentity: "1:1" };
    fs.writeFileSync(record, JSON.stringify(older));
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      `remove ${cwd} yourself once they are gone`,
    );
    expect(loadSpikes(s.repo, s.key)[0]).toMatchObject({ worktree: cwd });
    // The user removed it: the record forgets it, findings kept.
    git(s.bare.main, "worktree", "remove", "--force", cwd);
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    const [swept] = loadSpikes(s.repo, s.key);
    expect(swept).toMatchObject({ state: "done", verdict: "yes" });
    expect(swept.worktree).toBeUndefined();
    expect(swept.undrained).toBeUndefined();
  });

  it("keeps the worktree of a stopped spike whose processes would not end, marked undrained", async () => {
    const agent = vi.fn<StageRunner>(() => {
      currentExecutionScope()?.registerChild({
        kill: () => {},
        drain: () => Promise.reject(new Error("pid 7 would not die")),
      });
      return new Promise<never>(() => {});
    });
    const s = await setup(agent as StageRunner);
    const active = await s.spikes.start(s.run, s.key, { question: "One?" });
    await vi.waitFor(() => expect(agent).toHaveBeenCalled());
    active.stop("Stopped by the user");
    const spike = await active.done;
    expect(spike).toMatchObject({
      state: "abandoned",
      error: "Stopped by the user",
      undrained: "pid 7 would not die",
    });
    expect(s.ended[0].outcome).toEqual({
      stopped: true,
      problem: "pid 7 would not die",
      undrained: true,
      // What it wrote is on no ref until they are seen gone.
      unsaved: true,
    });
    await sweepSpikes(exec, s.repo, s.key);
    expect(fs.existsSync(spike.worktree as string)).toBe(true);
  });

  it("keeps the worktree named in the record while git still registers it, for a later sweep", async () => {
    // With a time it was made, whatever file system this runs on.
    reuseInodes();
    const agent = vi.fn<StageRunner>(async () => findings as never);
    const s = await setup(agent as StageRunner);
    // Git refuses the removal and prunes nothing: the directory goes, the
    // registration stays.
    const failing: Exec = {
      exec: (command, args, options) =>
        args.includes("remove") || args.includes("prune")
          ? Promise.resolve({
              stdout: "",
              stderr: args.includes("remove") ? "index.lock exists" : "",
              code: args.includes("remove") ? 1 : 0,
              killed: false,
              truncated: false,
            })
          : exec.exec(command, args, options),
    };
    const unremoved = await (
      await s.spikes.start({ ...s.run, exec: failing }, s.key, {
        question: "One?",
      })
    ).done;
    expect(unremoved).toMatchObject({ id: "S1", state: "done" });
    const cwd = unremoved.worktree as string;
    expect(fs.existsSync(cwd)).toBe(false);
    expect(s.registered()).toContain(path.basename(cwd));
    expect(s.ended[0].outcome.problem).toMatch(
      /could not be removed: .*index\.lock exists/s,
    );
    expect(s.ended[0].outcome.undrained).toBeUndefined();
    expect(lockOf(s, "S1")).toBe("free");
    // The sweep finishes it, keeps what it found, and forgets the path.
    await sweepSpikes(exec, s.repo, s.key);
    const [swept] = loadSpikes(s.repo, s.key);
    expect(swept).toMatchObject({ id: "S1", state: "done", verdict: "yes" });
    expect(swept.worktree).toBeUndefined();
    expect(s.registered()).not.toContain("spike");
  });

  it("keeps the worktree of an undrained spike whose end could not be recorded either", async () => {
    const agent = vi.fn<StageRunner>(async () => {
      currentExecutionScope()?.registerChild({
        kill: () => {},
        drain: () => Promise.reject(new Error("pid 7 would not die")),
      });
      // The records stop reading while the spike works.
      fs.appendFileSync(journalFile, "not json\n");
      return findings as never;
    });
    const s = await setup(agent as StageRunner);
    const journalFile = path.join(objectiveDir(s.repo, s.key), "journal.jsonl");
    const was = fs.readFileSync(journalFile, "utf8");
    const active = await s.spikes.start(s.run, s.key, { question: "One?" });
    const cwd = active.spike.worktree as string;
    await expect(active.done).rejects.toThrow();
    expect(s.lost).toHaveLength(1);
    fs.writeFileSync(
      journalFile,
      was +
        fs
          .readFileSync(journalFile, "utf8")
          .slice(was.length)
          .replace("not json\n", ""),
    );
    // Unowned and still running on record: the mark alone keeps the tree.
    expect(loadSpikes(s.repo, s.key)[0]).toMatchObject({ state: "running" });
    expect(lockOf(s, "S1")).toBe("free");
    await sweepSpikes(exec, s.repo, s.key);
    expect(fs.existsSync(cwd)).toBe(true);
    expect(loadSpikes(s.repo, s.key)[0]).toMatchObject({
      state: "done",
      verdict: "yes",
      worktree: cwd,
      undrained: "pid 7 would not die",
    });
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      `remove ${cwd} yourself once they are gone`,
    );
    expect(fs.existsSync(cwd)).toBe(true);
    git(s.bare.main, "worktree", "remove", "--force", cwd);
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    expect(loadSpikes(s.repo, s.key)[0].worktree).toBeUndefined();
    expect(
      fs
        .readdirSync(path.join(objectiveDir(s.repo, s.key), "spikes"))
        .filter((name) => name.endsWith(".undrained")),
    ).toEqual([]);
  });

  it("ends what the experiment left running in the worktree before removing it", async () => {
    let pid = 0;
    const agent = vi.fn<StageRunner>(async (request) => {
      // A server the experiment started in the background, in a process
      // group of its own: no harness process, so no drain reaches it.
      const child = spawn("sleep", ["300"], {
        cwd: request.options.cwd as string,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      pid = child.pid as number;
      return findings as never;
    });
    const s = await setup(agent as StageRunner);
    const spike = await (
      await s.spikes.start(s.run, s.key, { question: "Serves?" })
    ).done;
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      expect(pid).toBeGreaterThan(0);
      await vi.waitFor(() => expect(alive()).toBe(false));
      expect(spike).toMatchObject({ state: "done", verdict: "yes" });
      expect(spike.worktree).toBeUndefined();
      expect(s.scratch()).toEqual([]);
    } finally {
      if (alive()) process.kill(pid, "SIGKILL");
    }
  });

  it.each([
    "as here",
    "with the inode of the one that is gone",
    "with that inode, and git saying that it failed",
  ])(
    "removes nothing put at its path while git was removing the worktree, and prunes no other registration: %s",
    async (how) => {
      const inodes = how === "as here" ? undefined : reuseInodes();
      const failed = how.endsWith("failed");
      const agent = vi.fn<StageRunner>(async () => findings as never);
      const s = await setup(agent as StageRunner);
      // Another worktree whose directory is away: prunable, and not a spike's.
      const away = path.join(s.repo.root, "elsewhere");
      git(s.bare.main, "worktree", "add", "--detach", away);
      fs.rmSync(away, { recursive: true });
      let replaced = "";
      const racing: Exec = {
        exec: async (command, args, options) => {
          const result = await exec.exec(command, args, options);
          if (args.includes("remove")) {
            replaced = args.at(-1) as string;
            fs.mkdirSync(replaced);
            fs.writeFileSync(path.join(replaced, "mine.txt"), "kept\n");
            // Only the time tells the two apart then.
            if (failed) {
              inodes?.later();
              return { ...result, code: 1, stderr: "index.lock exists" };
            }
          }
          return result;
        },
      };
      const spike = await (
        await s.spikes.start({ ...s.run, exec: racing }, s.key, {
          question: "One?",
        })
      ).done;
      expect(spike).toMatchObject({ state: "done" });
      expect(spike.worktree).toBeUndefined();
      expect(fs.readFileSync(path.join(replaced, "mine.txt"), "utf8")).toBe(
        "kept\n",
      );
      expect(s.ended[0].outcome).toEqual({ stopped: false });
      expect(s.registered()).toContain("elsewhere");
      fs.rmSync(replaced, { recursive: true });
    },
  );

  it("keeps what git would not remove where nothing tells it from another directory", async () => {
    // No time it was made, as on some FUSE file systems.
    reuseInodes(0n);
    const agent = vi.fn<StageRunner>(async () => findings as never);
    const s = await setup(agent as StageRunner);
    const failing: Exec = {
      exec: async (command, args, options) => {
        const result = await exec.exec(command, args, options);
        if (!args.includes("remove")) return result;
        const cwd = args.at(-1) as string;
        fs.mkdirSync(cwd, { recursive: true });
        fs.writeFileSync(path.join(cwd, "mine.txt"), "kept\n");
        return { ...result, code: 1, stderr: "index.lock exists" };
      },
    };
    const spike = await (
      await s.spikes.start({ ...s.run, exec: failing }, s.key, {
        question: "One?",
      })
    ).done;
    const cwd = spike.worktree as string;
    expect(spike).toMatchObject({ state: "done", verdict: "yes" });
    expect(s.ended[0].outcome.problem).toContain(`${cwd} could not be removed`);
    expect(fs.readFileSync(path.join(cwd, "mine.txt"), "utf8")).toBe("kept\n");
    // Whoever knows what it is removes it, and the record forgets it.
    fs.rmSync(cwd, { recursive: true });
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    expect(loadSpikes(s.repo, s.key)[0].worktree).toBeUndefined();
  });

  it("tries again to record its end, and says so when it cannot", async () => {
    let release: (value: unknown) => void = () => {};
    const agent = vi.fn<StageRunner>(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }) as never,
    );
    const s = await setup(agent as StageRunner);
    const journalFile = path.join(objectiveDir(s.repo, s.key), "journal.jsonl");
    const corrupt = () => {
      const was = fs.readFileSync(journalFile, "utf8");
      fs.appendFileSync(journalFile, "not json\n");
      return () => fs.writeFileSync(journalFile, was);
    };
    // Unreadable for a moment: the second try records it.
    const first = await s.spikes.start(s.run, s.key, { question: "One?" });
    await vi.waitFor(() => expect(agent).toHaveBeenCalledOnce());
    const restore = corrupt();
    setTimeout(restore, 5);
    release(findings);
    expect(await first.done).toMatchObject({ state: "done", verdict: "yes" });
    expect(s.lost).toEqual([]);
    // Unreadable for good: the failure is surfaced, never swallowed, and
    // the spike is left for a sweep.
    const second = await s.spikes.start(s.run, s.key, { question: "Two?" });
    await vi.waitFor(() => expect(agent).toHaveBeenCalledTimes(2));
    const repair = corrupt();
    release(findings);
    await expect(second.done).rejects.toThrow();
    expect(s.lost).toHaveLength(1);
    expect(s.ended).toHaveLength(1);
    expect(s.spikes.active.size).toBe(0);
    repair();
    const [, unrecorded] = loadSpikes(s.repo, s.key);
    expect(unrecorded).toMatchObject({ state: "running" });
    expect(lockOf(s, "S2")).toBe("free");
    // Its worktree is gone while its record still names the path: whatever
    // is put there since is not the spike's, and no sweep touches it.
    const reused = unrecorded.worktree as string;
    expect(fs.existsSync(reused)).toBe(false);
    fs.mkdirSync(reused);
    fs.writeFileSync(path.join(reused, "mine.txt"), "kept\n");
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    const [, swept] = loadSpikes(s.repo, s.key);
    // What it had found was on record before its cleanup: it stands.
    expect(swept).toMatchObject({ state: "done", verdict: "yes" });
    expect(swept.settling).toBeUndefined();
    expect(swept.worktree).toBeUndefined();
    expect(fs.readFileSync(path.join(reused, "mine.txt"), "utf8")).toBe(
      "kept\n",
    );
    fs.rmSync(reused, { recursive: true });
    // A link in its place is not followed either.
    const third = await s.spikes.start(s.run, s.key, { question: "Three?" });
    await vi.waitFor(() => expect(agent).toHaveBeenCalledTimes(3));
    const again = corrupt();
    release(findings);
    await expect(third.done).rejects.toThrow();
    again();
    const linked = loadSpikes(s.repo, s.key)[2].worktree as string;
    fs.symlinkSync(s.objective.worktree, linked);
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    expect(fs.existsSync(s.objective.worktree)).toBe(true);
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    fs.rmSync(linked);
  });
});

describe("what is said of a scratch folder that is left", () => {
  const at = { id: "S2", worktree: "/w/orca..spike-ab12" };
  const says = (
    state: "waiting" | "done",
    outcome: { undrained?: boolean; unsaved?: boolean },
  ) =>
    spikeLeft(
      { ...at, state },
      { stopped: false, problem: "EPERM", ...outcome },
    ).split("\n");

  it("says what is the matter, what becomes of the code and what to do, in sentences of their own", () => {
    expect(says("waiting", { undrained: true })).toEqual([
      "Spike S2: some of its processes are still running (EPERM) in /w/orca..spike-ab12.",
      "Its latest changes are not saved yet. Ending the spike saves them.",
      "To continue the spike instead: wait for the processes to end, then delete that folder. Unsaved changes are lost; it continues from the last saved code.",
    ]);
    expect(says("waiting", { unsaved: true })).toEqual([
      "Spike S2: its code could not be saved (EPERM). The only copy is in /w/orca..spike-ab12.",
      "Orca tries to save it again before the spike's next turn and when the spike ends.",
    ]);
    expect(says("done", { undrained: true })).toEqual([
      "Spike S2: some of its processes are still running (EPERM), so /w/orca..spike-ab12 is kept.",
      "Its code is not saved yet. Once the processes have ended, the next spike or /obj archive saves it.",
      "Delete the folder after that. Deleting it before gives the code up.",
    ]);
    expect(says("done", { unsaved: true })).toEqual([
      "Spike S2: its code could not be saved (EPERM), so /w/orca..spike-ab12 is kept.",
      "The next spike or /obj archive tries again. Deleting the folder yourself gives the code up.",
    ]);
    expect(says("done", {})).toEqual([
      "Spike S2: its scratch folder /w/orca..spike-ab12 could not be removed (EPERM).",
      "The next spike or /obj archive tries again, or delete it yourself.",
    ]);
  });
});

describe("a spike the user judges", () => {
  /** An agent that writes `mock.html` as `body`, and answers with what it is told. */
  const writes =
    (body: string, answer = findings): StageRunner =>
    async ({ options }) => {
      fs.writeFileSync(path.join(options.cwd as string, "mock.html"), body);
      return answer as never;
    };
  const refs = (s: Setup) =>
    git(s.bare.main, "for-each-ref", "--format=%(refname)", "refs/orca");

  it("waits with its worktree once its agent answered, goes on with their feedback, and ends with their words", async () => {
    const seen: Array<{ cwd: string; prompt: Record<string, unknown> }> = [];
    const agent = vi.fn<StageRunner>(async (request) => {
      const cwd = request.options.cwd as string;
      seen.push({ cwd, prompt: JSON.parse(request.prompt) });
      if (seen.length === 3) throw new Error("agent crashed");
      const before = fs.existsSync(path.join(cwd, "mock.html"))
        ? fs.readFileSync(path.join(cwd, "mock.html"), "utf8")
        : "";
      return writes(
        `${before}turn ${seen.length}\n`,
        seen.length === 1
          ? findings
          : { ...findings, answer: "Blue it is", look: "open mock.html" },
      )(request);
    });
    const s = await setup(agent as StageRunner);
    const waiting = await (
      await s.spikes.start(s.run, s.key, {
        question: "Does the mock read well?",
        minutes: 5,
        judge: true,
      })
    ).done;
    // Its agent is over, and nothing of it runs: it is the user's now.
    expect(waiting).toMatchObject({
      id: "S1",
      state: "waiting",
      judge: true,
      turns: 1,
      ...findings,
      ref: `refs/orca/${s.key}/S1`,
    });
    expect(waiting.endedAt).toBeUndefined();
    const cwd = waiting.worktree as string;
    expect(fs.readFileSync(path.join(cwd, "mock.html"), "utf8")).toBe(
      "turn 1\n",
    );
    expect(seen[0].prompt).toMatchObject({ judged: expect.any(String) });
    expect(seen[0].prompt).not.toHaveProperty("feedback");
    expect(lockOf(s, "S1")).toBe("free");
    expect(s.spikes.active.size).toBe(0);
    expect(s.run.scopes.size).toBe(0);
    expect(s.ended).toEqual([{ spike: waiting, outcome: { stopped: false } }]);
    expect(types(s)).toEqual(["spike-started", "spike-waiting"]);
    // No sweep takes it, the next spike's least of all.
    await sweepSpikes(exec, s.repo, s.key);
    expect(loadSpikes(s.repo, s.key)).toEqual([waiting]);
    expect(fs.existsSync(cwd)).toBe(true);
    // Another session goes on with it: the same worktree, a new timebox.
    const later = new SpikeRunner({ retry: 10 });
    await expect(
      later.continue(s.run, s.key, "S1", { feedback: " " }),
    ).rejects.toThrow("what the user wants changed");
    await expect(
      later.continue(s.run, s.key, "S2", { feedback: "Bluer" }),
    ).rejects.toThrow("The objective has no spike S2");
    const going = await later.continue(s.run, s.key, "S1", {
      feedback: " Make the header blue ",
      minutes: 9,
    });
    expect(going.spike).toMatchObject({
      state: "running",
      minutes: 9,
      feedback: ["Make the header blue"],
      worktree: cwd,
      // What it found so far stays while it works.
      ...findings,
    });
    expect(later.active.size).toBe(1);
    expect(lockOf(s, "S1")).toBe("held");
    await expect(
      later.continue(s.run, s.key, "S1", { feedback: "Again" }),
    ).rejects.toThrow("Spike S1 does not wait for a judgement: it is running");
    const second = await going.done;
    expect(second).toMatchObject({
      state: "waiting",
      turns: 2,
      answer: "Blue it is",
      look: "open mock.html",
      worktree: cwd,
      ref: `refs/orca/${s.key}/S1-2`,
    });
    expect(seen[1].cwd).toBe(cwd);
    expect(seen[1].prompt).toMatchObject({
      spike: "S1",
      question: "Does the mock read well?",
      timeboxMinutes: 9,
      feedback: "Make the header blue",
      earlierFeedback: [],
      findings,
    });
    expect(seen[1].prompt.instructions).toMatch(/holds your code as you left/);
    expect(git(s.bare.main, "show", `${second.ref}:mock.html`)).toBe(
      "turn 1\nturn 2",
    );
    // A turn that fails loses nothing of the one before it.
    const failed = await (
      await later.continue(s.run, s.key, "S1", { feedback: "And rounder" })
    ).done;
    expect(failed).toMatchObject({
      state: "waiting",
      turns: 2,
      answer: "Blue it is",
      error: "agent crashed",
      feedback: ["Make the header blue", "And rounder"],
      worktree: cwd,
    });
    expect(fs.existsSync(path.join(cwd, "mock.html"))).toBe(true);
    // Their words end it, and only then does its worktree go.
    await expect(later.end(s.run, s.key, "S1", " ")).rejects.toThrow(
      "what the user said",
    );
    const { spike: judged, outcome } = await later.end(
      s.run,
      s.key,
      "S1",
      " The blue one, without the banner ",
    );
    expect(outcome).toEqual({ stopped: false });
    expect(judged).toMatchObject({
      state: "done",
      judgement: "The blue one, without the banner",
      answer: "Blue it is",
      ref: `refs/orca/${s.key}/S1-2`,
    });
    expect(judged.worktree).toBeUndefined();
    expect(judged.endedAt).toBeDefined();
    expect(s.scratch()).toEqual([]);
    expect(s.registered()).not.toContain("spike");
    expect(lockOf(s, "S1")).toBe("free");
    expect(types(s)).toEqual([
      "spike-started",
      "spike-waiting",
      "spike-continued",
      "spike-waiting",
      "spike-continued",
      "spike-waiting",
      "spike-ended",
    ]);
    await expect(later.end(s.run, s.key, "S1", "Again")).rejects.toThrow(
      "Spike S1 does not wait for a judgement: it has ended",
    );
    const document = fs.readFileSync(
      path.join(objectiveDir(s.repo, s.key), "spikes", "S1.md"),
      "utf8",
    );
    expect(document).toContain(
      "## Your judgement\n\nThe blue one, without the banner",
    );
    expect(document).toContain("## Your feedback\n\n- Make the header blue");
  });

  it("makes its worktree again from its ref when that is gone, and keeps what a turn out of time had noted", async () => {
    let restored: string | undefined;
    const agent = vi
      .fn<StageRunner>()
      .mockImplementationOnce(writes("as judged\n"))
      .mockImplementationOnce(({ options }) => {
        const cwd = options.cwd as string;
        restored = fs.readFileSync(path.join(cwd, "mock.html"), "utf8");
        fs.writeFileSync(path.join(cwd, "mock.html"), "half changed\n");
        fs.writeFileSync(
          spikeNotes(cwd),
          JSON.stringify({ answer: "Rounder, so far", faked: ["no data"] }),
        );
        return new Promise<never>(() => {});
      });
    const s = await setup(agent as StageRunner, { minute: 20 });
    const waiting = await (
      await s.spikes.start(s.run, s.key, { question: "Mock?", judge: true })
    ).done;
    const first = waiting.worktree as string;
    git(s.bare.main, "worktree", "remove", "--force", first);
    const timed = await (
      await s.spikes.continue(s.run, s.key, "S1", {
        feedback: "Rounder",
        minutes: 1,
      })
    ).done;
    // Another directory, with the code its ref held.
    expect(timed.worktree).not.toBe(first);
    expect(restored).toBe("as judged\n");
    expect(JSON.parse(agent.mock.calls[1][0].prompt).instructions).toMatch(
      /holds your code as you left/,
    );
    // What the turn before found stands whole: the notes only add to it.
    expect(timed).toMatchObject({
      state: "waiting",
      turns: 2,
      verdict: "yes",
      answer: findings.answer,
      tried: findings.tried,
      learned: findings.learned,
      faked: [...findings.faked, "no data"],
      look: findings.look,
      ref: `refs/orca/${s.key}/S1-2`,
    });
    expect(timed.limits.slice(0, -1)).toEqual(findings.limits);
    expect(timed.limits.at(-1)).toMatch(
      /1 min timebox of the turn on "Rounder" ran out.*Its notes said: Rounder, so far$/,
    );
    expect(git(s.bare.main, "show", `${timed.ref}:mock.html`)).toBe(
      "half changed",
    );
    // The turn before is still where it was saved.
    expect(git(s.bare.main, "show", `refs/orca/${s.key}/S1:mock.html`)).toBe(
      "as judged",
    );
    expect(refs(s).split("\n")).toHaveLength(2);
    expect(s.scratch()).toEqual([path.basename(timed.worktree as string)]);
    expect(s.kept).toEqual([]);
  });

  it("ends for good when the user or an archive stops its turn, and waits on when its session ends", async () => {
    const agent = vi
      .fn<StageRunner>()
      .mockImplementationOnce(writes("one\n"))
      .mockImplementationOnce(writes("two\n"))
      .mockImplementation(() => new Promise<never>(() => {}));
    const s = await setup(agent as StageRunner);
    for (const question of ["One?", "Two?"])
      await (await s.spikes.start(s.run, s.key, { question, judge: true }))
        .done;
    const stopped = await s.spikes.continue(s.run, s.key, "S1", {
      feedback: "More",
    });
    const left = await s.spikes.continue(s.run, s.key, "S2", {
      feedback: "More",
    });
    await vi.waitFor(() => expect(agent).toHaveBeenCalledTimes(4));
    stopped.stop("Stopped by the user");
    expect(await stopped.done).toMatchObject({
      state: "done",
      verdict: "yes",
      error: "Stopped by the user",
    });
    expect((await stopped.done).judgement).toBeUndefined();
    await s.spikes.stopAll("Its session ended before it did");
    const [, waits] = loadSpikes(s.repo, s.key);
    expect(waits).toMatchObject({
      state: "waiting",
      verdict: "yes",
      error: "Its session ended before it did",
    });
    expect(waits).toEqual(await left.done);
    expect(s.scratch()).toEqual([path.basename(waits.worktree as string)]);
    expect(s.ended.map(({ outcome }) => outcome.stopped)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    // A first turn has found nothing to wait with.
    const begun = await s.spikes.start(s.run, s.key, {
      question: "Three?",
      judge: true,
    });
    await vi.waitFor(() => expect(agent).toHaveBeenCalledTimes(5));
    await s.spikes.stopAll("Its session ended before it did");
    expect(await begun.done).toMatchObject({ state: "abandoned" });
  });

  it("keeps what a first turn left when its session or the user ends it, for the user or else for the planner", async () => {
    const turn =
      (notes?: object): StageRunner =>
      ({ options }) => {
        const cwd = options.cwd as string;
        fs.writeFileSync(path.join(cwd, "mock.html"), "half\n");
        if (notes) fs.writeFileSync(spikeNotes(cwd), JSON.stringify(notes));
        return new Promise<never>(() => {});
      };
    const partial = { verdict: "partial", look: "open mock.html" };
    const agent = vi
      .fn<StageRunner>()
      .mockImplementationOnce(turn(partial))
      .mockImplementationOnce(turn())
      .mockImplementationOnce(turn(partial));
    const s = await setup(agent as StageRunner);
    const begin = async (question: string, n: number) => {
      const spike = await s.spikes.start(s.run, s.key, {
        question,
        judge: true,
      });
      await vi.waitFor(() => expect(agent).toHaveBeenCalledTimes(n));
      return spike;
    };
    await begin("Noted?", 1);
    await begin("Nothing noted?", 2);
    await s.spikes.stopAll("Its session ended before it did");
    const stopped = await begin("Stopped?", 3);
    stopped.stop("Stopped by the user");
    await stopped.done;
    const [noted, bare, ended] = loadSpikes(s.repo, s.key);
    expect(noted).toMatchObject({ state: "waiting", ...partial });
    expect(bare).toMatchObject({
      state: "abandoned",
      forPlan: true,
      ref: `refs/orca/${s.key}/S2`,
    });
    expect(ended).toMatchObject({ state: "done", ...partial });
  });

  it("never loses code a later turn could not save, and lets no turn change code that is on no ref", async () => {
    /** A repository of its own, which git would keep none of the files of. */
    const nest = (cwd: string) => {
      const nested = path.join(cwd, "nested");
      fs.mkdirSync(nested);
      git(nested, "init", "-q");
      commitFile(nested, "inner.txt", "inner\n");
    };
    const agent = vi
      .fn<StageRunner>()
      .mockImplementationOnce(writes("one\n"))
      .mockImplementationOnce(async (request) => {
        nest(request.options.cwd as string);
        return writes("two\n")(request);
      })
      .mockImplementationOnce(writes("three\n"))
      .mockImplementationOnce(async ({ options }) => {
        // What the user asked to be taken out again.
        fs.rmSync(path.join(options.cwd as string, "mock.html"));
        return findings as never;
      });
    const s = await setup(agent as StageRunner);
    await (
      await s.spikes.start(s.run, s.key, { question: "Mock?", judge: true })
    ).done;
    const second = await (
      await s.spikes.continue(s.run, s.key, "S1", { feedback: "Nest it" })
    ).done;
    // The first turn's ref is not the code that is there now.
    expect(second).toMatchObject({
      state: "waiting",
      turns: 2,
      ref: `refs/orca/${s.key}/S1`,
    });
    expect(second.unsaved).toMatch(/nested: a repository of its own/);
    const cwd = second.worktree as string;
    // No agent is let at the only copy of it.
    const refused = await (
      await s.spikes.continue(s.run, s.key, "S1", { feedback: "More" })
    ).done;
    expect(agent).toHaveBeenCalledTimes(2);
    expect(refused).toMatchObject({ state: "waiting", turns: 2 });
    expect(refused.error).toMatch(/Its code so far could not be saved/);
    // An archive ends nothing that waits for them, and says how they end it.
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      "Spike S1 waits for your judgement, and an archive would end it without one.\n/obj open add-retry-backoff goes to the objective. There, judge it in the chat, or end it unjudged: /obj spike stop S1",
    );
    expect(loadSpikes(s.repo, s.key)[0]).toMatchObject({ state: "waiting" });
    // Nor does its end remove it for the ref it has.
    await s.spikes.end(s.run, s.key, "S1");
    expect(fs.readFileSync(path.join(cwd, "mock.html"), "utf8")).toBe("two\n");
    expect(loadSpikes(s.repo, s.key)[0]).toMatchObject({ state: "done" });
    // Once it can be saved it is, and then it goes.
    fs.rmSync(path.join(cwd, "nested"), { recursive: true });
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    const [saved] = loadSpikes(s.repo, s.key);
    expect(saved.ref).toBe(`refs/orca/${s.key}/S1-2`);
    expect(saved.unsaved).toBeUndefined();
    expect(git(s.bare.main, "show", `${saved.ref}:mock.html`)).toBe("two");
    expect(s.scratch()).toEqual([]);
    // A turn that leaves the worktree as the branch has it leaves no ref
    // that says otherwise, and the next turn brings nothing back.
    await (
      await s.spikes.start(s.run, s.key, { question: "Again?", judge: true })
    ).done;
    const clean = await (
      await s.spikes.continue(s.run, s.key, "S2", { feedback: "Take it out" })
    ).done;
    expect(agent).toHaveBeenCalledTimes(4);
    expect(clean).toMatchObject({ state: "waiting", turns: 2 });
    expect(clean.ref).toBeUndefined();
    expect(clean.refCommit).toBeUndefined();
  });

  it("keeps a waiting spike's worktree under processes that would not end, from a further turn and from its end", async () => {
    const agent = vi.fn<StageRunner>(async (request) => {
      currentExecutionScope()?.registerChild({
        kill: () => {},
        drain: () => Promise.reject(new Error("pid 7 would not die")),
      });
      return writes("mock\n")(request);
    });
    const s = await setup(agent as StageRunner);
    const stuck = await (
      await s.spikes.start(s.run, s.key, { question: "Mock?", judge: true })
    ).done;
    expect(stuck).toMatchObject({
      state: "waiting",
      undrained: "pid 7 would not die",
    });
    const cwd = stuck.worktree as string;
    await expect(
      s.spikes.continue(s.run, s.key, "S1", { feedback: "More" }),
    ).rejects.toThrow(/processes could not be ended \(pid 7 would not die\)/);
    expect(lockOf(s, "S1")).toBe("free");
    expect(loadSpikes(s.repo, s.key)[0]).toEqual(stuck);
    // Their judgement is recorded; the worktree is still nobody's to remove.
    const { spike: judged, outcome } = await s.spikes.end(
      s.run,
      s.key,
      "S1",
      "Good enough",
    );
    expect(outcome).toMatchObject({ stopped: false, undrained: true });
    expect(outcome.problem).toMatch(/remove .* yourself once they are gone/);
    expect(judged).toMatchObject({
      state: "done",
      judgement: "Good enough",
      undrained: "pid 7 would not die",
      worktree: cwd,
      ref: `refs/orca/${s.key}/S1`,
    });
    expect(fs.existsSync(cwd)).toBe(true);
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      /processes could not be ended/,
    );
    expect(fs.existsSync(cwd)).toBe(true);
  });

  it("makes the worktree again when making it was cut off, and saves nothing of the half", async () => {
    const agent = vi.fn<StageRunner>(writes("whole\n"));
    const s = await setup(agent as StageRunner);
    const waiting = await (
      await s.spikes.start(s.run, s.key, { question: "Mock?", judge: true })
    ).done;
    git(
      s.bare.main,
      "worktree",
      "remove",
      "--force",
      waiting.worktree as string,
    );
    // A session that died as it made the worktree again: a directory, on
    // record, with half of the code.
    let half = "";
    continueSpike(s.repo, s.key, "S1", { feedback: "More", minutes: 5 }, () => {
      half = path.join(s.repo.root, `${spikeScratchPrefix(s.key, "S1")}half`);
      fs.mkdirSync(half);
      return { worktree: half, worktreeIdentity: scratchIdentity(half) };
    });
    git(
      s.bare.main,
      "worktree",
      "add",
      "-q",
      "--detach",
      "--force",
      half,
      waiting.commit,
    );
    fs.writeFileSync(path.join(half, "mock.html"), "ha");
    expect(loadSpikes(s.repo, s.key)[0]).toMatchObject({
      state: "running",
      preparing: true,
    });
    await sweepSpikes(exec, s.repo, s.key);
    const [recovered] = loadSpikes(s.repo, s.key);
    // The half is nothing to look at: it goes, and the ref stays as it was.
    expect(recovered).toMatchObject({
      state: "waiting",
      ref: waiting.ref,
      refCommit: waiting.refCommit,
    });
    expect(recovered.worktree).toBeUndefined();
    expect(recovered.preparing).toBeUndefined();
    expect(fs.existsSync(half)).toBe(false);
    let seen: string | undefined;
    agent.mockImplementationOnce(async ({ options }) => {
      seen = fs.readFileSync(
        path.join(options.cwd as string, "mock.html"),
        "utf8",
      );
      return findings as never;
    });
    const next = await (
      await s.spikes.continue(s.run, s.key, "S1", { feedback: "Again" })
    ).done;
    expect(seen).toBe("whole\n");
    expect(next.worktree).not.toBe(half);
    expect(next.preparing).toBeUndefined();
    expect(fs.existsSync(half)).toBe(false);
    expect(refs(s)).toBe(waiting.ref);
  });

  it("forgets what git knows of a worktree whose making was cut off and whose directory is gone", async () => {
    const agent = vi.fn<StageRunner>(writes("whole\n"));
    const s = await setup(agent as StageRunner);
    const waiting = await (
      await s.spikes.start(s.run, s.key, { question: "Mock?", judge: true })
    ).done;
    const first = waiting.worktree as string;
    git(s.bare.main, "worktree", "remove", "--force", first);
    let half = "";
    continueSpike(s.repo, s.key, "S1", { feedback: "More", minutes: 5 }, () => {
      half = path.join(s.repo.root, `${spikeScratchPrefix(s.key, "S1")}half`);
      fs.mkdirSync(half);
      return { worktree: half, worktreeIdentity: scratchIdentity(half) };
    });
    git(
      s.bare.main,
      ...["worktree", "add", "-q", "--detach", "--force", "--lock"],
      half,
      waiting.commit,
    );
    fs.rmSync(half, { recursive: true });
    expect(s.registered()).toContain("half");
    await sweepSpikes(exec, s.repo, s.key);
    expect(s.registered()).not.toContain("half");
    const [recovered] = loadSpikes(s.repo, s.key);
    expect(recovered).toMatchObject({ state: "waiting", ref: waiting.ref });
    expect(recovered.worktree).toBeUndefined();
  });

  it("saves what the user changed since its last turn before anything removes it, and is ended without a worktree too", async () => {
    const agent = vi.fn<StageRunner>(writes("mock\n"));
    const s = await setup(agent as StageRunner);
    for (const question of ["One?", "Two?"])
      await (await s.spikes.start(s.run, s.key, { question, judge: true }))
        .done;
    const [one, two] = loadSpikes(s.repo, s.key);
    // Ended, by whoever did not get to save it: the record says so.
    fs.writeFileSync(path.join(one.worktree as string, "mock.html"), "mine\n");
    expect(judgeSpike(s.repo, s.key, "S1", "Mine is better")).toMatchObject({
      state: "done",
      ref: one.ref,
      unsaved: RESAVE,
    });
    // A turn that could not make its worktree again leaves none on record.
    git(s.bare.main, "worktree", "remove", "--force", two.worktree as string);
    continueSpike(
      s.repo,
      s.key,
      "S2",
      { feedback: "More", minutes: 5 },
      () => undefined,
    );
    const failed = endSpike(
      s.repo,
      s.key,
      "S2",
      { state: "waiting", error: "no worktree" },
      "removed",
    );
    expect(failed.worktree).toBeUndefined();
    await s.spikes.end(s.run, s.key, "S2");
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    const [saved, archived] = loadSpikes(s.repo, s.key);
    expect(saved).toMatchObject({
      state: "done",
      judgement: "Mine is better",
      ref: `refs/orca/${s.key}/S1-2`,
    });
    expect(saved.unsaved).toBeUndefined();
    expect(git(s.bare.main, "show", `${saved.ref}:mock.html`)).toBe("mine");
    expect(failed.state).toBe("waiting");
    expect(archived).toMatchObject({ state: "done" });
    expect(s.scratch()).toEqual([]);
  });

  it("is judged with what it had found when a later turn died with its session", async () => {
    const agent = vi.fn<StageRunner>(writes("mock\n"));
    const s = await setup(agent as StageRunner);
    const waiting = await (
      await s.spikes.start(s.run, s.key, { question: "Mock?", judge: true })
    ).done;
    continueSpike(
      s.repo,
      s.key,
      "S1",
      { feedback: "More", minutes: 5 },
      () => undefined,
    );
    fs.writeFileSync(
      path.join(waiting.worktree as string, "mock.html"),
      "cut off\n",
    );
    const { spike, outcome } = await new SpikeRunner().end(
      s.run,
      s.key,
      "S1",
      "The first one was enough",
    );
    expect(outcome).toEqual({ stopped: false });
    expect(spike).toMatchObject({
      state: "done",
      judgement: "The first one was enough",
      answer: findings.answer,
      error: "Its session ended before its turn did",
      ref: `refs/orca/${s.key}/S1-2`,
    });
    expect(spike.unsaved).toBeUndefined();
    expect(git(s.bare.main, "show", `${spike.ref}:mock.html`)).toBe("cut off");
    expect(s.scratch()).toEqual([]);
  });

  it("is left to the user by a sweep, and refuses an archive until they end it", async () => {
    const agent = vi.fn<StageRunner>(writes("mock\n"));
    const s = await setup(agent as StageRunner);
    for (const question of ["One?", "Two?"])
      await (await s.spikes.start(s.run, s.key, { question, judge: true }))
        .done;
    // A later turn whose session died: nobody holds it.
    continueSpike(
      s.repo,
      s.key,
      "S2",
      { feedback: "More", minutes: 5 },
      () => undefined,
    );
    const dead = loadSpikes(s.repo, s.key)[1];
    expect(dead).toMatchObject({ state: "running" });
    fs.writeFileSync(path.join(dead.worktree as string, "mock.html"), "cut\n");
    // A write of the first one's turn that was cut off after its record.
    const directory = objectiveDir(s.repo, s.key);
    const journalFile = path.join(directory, "journal.jsonl");
    const lines = fs.readFileSync(journalFile, "utf8").trimEnd().split("\n");
    const lost = lines.findIndex((line) => line.includes("spike-waiting"));
    fs.writeFileSync(
      journalFile,
      `${lines.filter((_, at) => at !== lost).join("\n")}\n`,
    );
    fs.rmSync(path.join(directory, "spikes", "S1.md"));
    await sweepSpikes(exec, s.repo, s.key);
    await sweepSpikes(exec, s.repo, s.key);
    expect(types(s).filter((type) => type === "spike-waiting")).toHaveLength(3);
    expect(
      fs.readFileSync(path.join(directory, "spikes", "S1.md"), "utf8"),
    ).toContain("Waits for your judgement");
    const [one, two] = loadSpikes(s.repo, s.key);
    expect(one).toMatchObject({ state: "waiting" });
    // What the dead turn had written is saved as its session would have.
    expect(two).toMatchObject({
      state: "waiting",
      verdict: "yes",
      error: "Its session ended before its turn did",
      ref: `refs/orca/${s.key}/S2-2`,
    });
    expect(git(s.bare.main, "show", `${two.ref}:mock.html`)).toBe("cut");
    expect(s.scratch()).toHaveLength(2);
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      "Spikes S1, S2 wait for your judgement, and an archive would end them without one.\n/obj open add-retry-backoff goes to the objective. There, judge them in the chat, or end each unjudged: /obj spike stop S1, /obj spike stop S2",
    );
    expect(s.scratch()).toHaveLength(2);
    // Said before anything of the objective is looked at or ended.
    await expect(
      inspectArchive(exec, s.repo, s.key, s.bare.main),
    ).rejects.toThrow(/^Spikes S1, S2 wait for your judgement/);
    for (const id of ["S1", "S2"]) await s.spikes.end(s.run, s.key, id);
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    for (const spike of loadSpikes(s.repo, s.key)) {
      expect(spike).toMatchObject({ state: "done", judge: true });
      expect(spike.judgement).toBeUndefined();
      expect(spike.worktree).toBeUndefined();
      expect(spike.ref).toBeDefined();
    }
    expect(s.scratch()).toEqual([]);
    expect(
      fs.readFileSync(
        path.join(objectiveDir(s.repo, s.key), "spikes", "S1.md"),
        "utf8",
      ),
    ).toContain("It was ended without your judgement.");
  });
});

describe("sweeping spikes", () => {
  /** A running spike with a registered scratch worktree and no session. */
  const stranded = (s: Setup, held: boolean, lock = false) => {
    let owner: ReturnType<typeof acquireOwnership> | undefined;
    const spike = startSpike(
      s.repo,
      s.key,
      {
        question: "Left behind?",
        minutes: 5,
        commit: s.objective.base.commit,
      },
      (id) => {
        if (held) owner = acquireOwnership(spikeLock(s.repo, s.key, id));
        const made = path.join(
          s.repo.root,
          `${spikeScratchPrefix(s.key, id)}0badc0de`,
        );
        fs.mkdirSync(made);
        return { worktree: made, worktreeIdentity: scratchIdentity(made) };
      },
    );
    const cwd = spike.worktree as string;
    git(
      s.bare.main,
      "worktree",
      "add",
      "--detach",
      ...(lock ? ["--lock"] : []),
      cwd,
      spike.commit,
    );
    return { spike, cwd, release: () => owner?.release() };
  };
  const spikeFile = (s: Setup, id: string) =>
    path.join(objectiveDir(s.repo, s.key), "spikes", `${id}.json`);

  it("abandons a running spike nobody holds and removes its worktree, leaving a held one", async () => {
    const s = await setup(vi.fn<StageRunner>() as StageRunner);
    const dead = stranded(s, false);
    const live = stranded(s, true);
    fs.writeFileSync(path.join(dead.cwd, "half.js"), "half done\n");
    // Refused before anything is written or removed.
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      "Spike S2 is still running",
    );
    expect(loadSpikes(s.repo, s.key)).toMatchObject([
      { id: "S1", state: "running" },
      { id: "S2", state: "running" },
    ]);
    expect(fs.existsSync(dead.cwd)).toBe(true);
    expect(lockOf(s, "S1")).toBe("free");
    await sweepSpikes(exec, s.repo, s.key);
    const [first, second] = loadSpikes(s.repo, s.key);
    expect(first).toMatchObject({
      id: "S1",
      state: "abandoned",
      error: "Its session ended before it did",
    });
    expect(first.worktree).toBeUndefined();
    // What its session left in the worktree is saved before that goes.
    expect(first.ref).toBe(`refs/orca/${s.key}/S1`);
    // Nobody saw what it left: the next planner is given it.
    expect(first.forPlan).toBe(true);
    expect(git(s.bare.main, "show", `${first.ref}:half.js`)).toBe("half done");
    expect(second).toMatchObject({ id: "S2", state: "running" });
    expect(fs.existsSync(dead.cwd)).toBe(false);
    expect(fs.existsSync(live.cwd)).toBe(true);
    expect(lockOf(s, "S1")).toBe("free");
    live.release();
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    expect(loadSpikes(s.repo, s.key)[1]).toMatchObject({ state: "abandoned" });
    expect(s.scratch()).toEqual([]);
    expect(s.registered()).not.toContain("spike");
  });

  it("makes an archive wait for a spike another process is opening, and reclaims it once that process is dead", async () => {
    const s = await setup(vi.fn<StageRunner>() as StageRunner);
    const inspection = await inspectArchive(exec, s.repo, s.key, s.bare.main);
    const ready = path.join(s.repo.root, "ready");
    const cwd = path.join(
      s.repo.root,
      `${spikeScratchPrefix(s.key, "S1")}0badc0de`,
    );
    const module = (file: string) => JSON.stringify(path.resolve("src", file));
    // Another session, half way through opening a spike: it holds the
    // records and the spike's own lock, and nothing is on record yet.
    const child: ChildProcess = spawn(
      "bun",
      [
        "-e",
        `import * as fs from "node:fs";
        import { acquireOwnership } from ${module("core/execution/api.ts")};
        import { scratchIdentity } from ${module("core/worktree/api.ts")};
        import { executorLock, spikeLock, startSpike } from ${module("workflows/orca/objective-store.ts")};
        const repo = ${JSON.stringify(s.repo)};
        const key = ${JSON.stringify(s.key)};
        const cwd = ${JSON.stringify(cwd)};
        startSpike(repo, key, { question: "Mine?", minutes: 5, commit: ${JSON.stringify(s.objective.base.commit)} }, (id) => {
          acquireOwnership(spikeLock(repo, key, id));
          fs.mkdirSync(cwd);
          fs.writeFileSync(${JSON.stringify(ready)}, "");
          // Until the archive has begun, and is on its way to the records.
          const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
          for (let i = 0; i < 6000 && !fs.existsSync(executorLock(repo, key)); i++) pause(10);
          // Never without the archive: that would be no contention.
          if (!fs.existsSync(executorLock(repo, key))) process.exit(9);
          pause(200);
          return { worktree: cwd, worktreeIdentity: scratchIdentity(cwd) };
        });
        setTimeout(() => {}, 600000);`,
      ],
      { stdio: "ignore" },
    );
    const closed = new Promise((resolve) =>
      child.on("close", (code, signal) => resolve(signal ?? code)),
    );
    cleanups.unshift(() => child.kill("SIGKILL"));
    await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), {
      interval: 5,
    });
    expect(loadSpikes(s.repo, s.key)).toEqual([]);
    // The archive waits for the records, and then finds the spike it would
    // have missed: nothing of the objective is removed.
    await expect(
      archiveObjectiveWorktree(exec, s.repo, inspection),
    ).rejects.toThrow("Spike S1 is still running");
    expect(fs.existsSync(s.objective.worktree)).toBe(true);
    expect(loadObjective(s.repo, s.key).archive).toBeUndefined();
    git(s.bare.main, "worktree", "add", "--detach", cwd);
    // Its session dies. Until its beat is old it may still be alive.
    child.kill("SIGKILL");
    expect(await closed).toBe("SIGKILL");
    const lock = spikeLock(s.repo, s.key, "S1");
    expect(probeOwnership(lock).owner?.pid).toBe(child.pid);
    await sweepSpikes(exec, s.repo, s.key);
    expect(loadSpikes(s.repo, s.key)).toMatchObject([{ state: "running" }]);
    expect(fs.existsSync(cwd)).toBe(true);
    const old = new Date(Date.now() - STALE_MS - 5000);
    fs.utimesSync(path.join(lock, "owner.json"), old, old);
    expect(probeOwnership(lock).verdict).toBe("stale");
    await archiveObjectiveWorktree(exec, s.repo, inspection);
    expect(loadSpikes(s.repo, s.key)).toMatchObject([
      { state: "abandoned", error: "Its session ended before it did" },
    ]);
    expect(fs.existsSync(cwd)).toBe(false);
    expect(s.registered()).not.toContain("spike");
    expect(lockOf(s, "S1")).toBe("free");
  });

  it("completes an end an interrupted write left partial", async () => {
    const s = await setup(
      vi.fn<StageRunner>(async () => findings as never) as StageRunner,
    );
    await (await s.spikes.start(s.run, s.key, { question: "One?" })).done;
    const directory = objectiveDir(s.repo, s.key);
    const journalFile = path.join(directory, "journal.jsonl");
    const lines = fs.readFileSync(journalFile, "utf8").trimEnd().split("\n");
    fs.writeFileSync(journalFile, `${lines.slice(0, -1).join("\n")}\n`);
    fs.rmSync(path.join(directory, "spikes", "S1.md"));
    expect(types(s)).toEqual(["spike-started"]);
    await sweepSpikes(exec, s.repo, s.key);
    await sweepSpikes(exec, s.repo, s.key);
    expect(types(s)).toEqual(["spike-started", "spike-ended"]);
    expect(
      fs.readFileSync(path.join(directory, "spikes", "S1.md"), "utf8"),
    ).toContain("Verdict: yes");
  });

  it("removes the locked registration an interrupted worktree add leaves", async () => {
    const s = await setup(vi.fn<StageRunner>() as StageRunner);
    const locked = stranded(s, false, true);
    expect(s.registered()).toContain("0badc0de");
    await sweepSpikes(exec, s.repo, s.key);
    expect(fs.existsSync(locked.cwd)).toBe(false);
    expect(s.registered()).not.toContain("spike");
    // One whose directory never appeared, too.
    const missing = stranded(s, false, true);
    fs.rmSync(missing.cwd, { recursive: true, force: true });
    await sweepSpikes(exec, s.repo, s.key);
    expect(s.registered()).not.toContain("spike");
    expect(loadSpikes(s.repo, s.key).map((spike) => spike.worktree)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("ends a spike as its turn ended when its session was cut off in the cleanup", async () => {
    // What the record holds as the cleanup of an answered turn begins.
    let during: Spike | undefined;
    const agent = vi.fn<StageRunner>(async () => findings as never);
    const s = await setup(agent as StageRunner);
    const watching: Exec = {
      exec: (command, args, options) => {
        if (agent.mock.calls.length) during ??= loadSpikes(s.repo, s.key)[0];
        return exec.exec(command, args, options);
      },
    };
    const ended = await (
      await s.spikes.start({ ...s.run, exec: watching }, s.key, {
        question: "One?",
      })
    ).done;
    expect(during).toMatchObject({
      state: "running",
      settling: { state: "done", ...findings },
    });
    expect(ended.settling).toBeUndefined();
    // A session that was cut off there: still running on record, held by
    // nobody, its notes gone with the save that was under way.
    const cut = stranded(s, false);
    fs.writeFileSync(path.join(cut.cwd, "probe.js"), "probe\n");
    settleSpike(s.repo, s.key, "S2", { state: "done", ...findings });
    await sweepSpikes(exec, s.repo, s.key);
    const [, swept] = loadSpikes(s.repo, s.key);
    expect(swept).toMatchObject({
      state: "done",
      turns: 1,
      ...findings,
      ref: `refs/orca/${s.key}/S2`,
    });
    expect(swept.settling).toBeUndefined();
    expect(swept.error).toBeUndefined();
    expect(swept.worktree).toBeUndefined();
    expect(git(s.bare.main, "show", `${swept.ref}:probe.js`)).toBe("probe");
    expect(s.scratch()).toEqual([]);
    // One the user judges waits for them, with its worktree: an archive
    // recovers it as any sweep does, and is refused, as by any that waits.
    for (const live of ["leave", "refuse"] as const) {
      const judged = stranded(s, false);
      const id = judged.spike.id;
      fs.writeFileSync(
        spikeFile(s, id),
        JSON.stringify({ ...judged.spike, judge: true }),
      );
      settleSpike(s.repo, s.key, id, { state: "waiting", ...findings });
      const sweep = sweepSpikes(exec, s.repo, s.key, live);
      if (live === "leave") await sweep;
      else
        await expect(sweep).rejects.toThrow(
          `Spike ${id} waits for your judgement, and an archive would end it without one.\n/obj open add-retry-backoff goes to the objective. There, judge it in the chat, or end it unjudged: /obj spike stop ${id}`,
        );
      const found = loadSpikes(s.repo, s.key).find((spike) => spike.id === id);
      expect(found).toMatchObject({ state: "waiting", verdict: "yes" });
      expect(found?.worktree).toBe(judged.cwd);
      await s.spikes.end(s.run, s.key, id);
    }
    expect(s.scratch()).toEqual([]);
  });

  it.each(["with its checkout still readable", "with its .git gone"])(
    "removes what a removal cut off left, and saves none of it: %s",
    async (how) => {
      const agent = vi.fn<StageRunner>(async ({ options }) => {
        fs.writeFileSync(
          path.join(options.cwd as string, "mock.html"),
          "mock\n",
        );
        return findings as never;
      });
      const s = await setup(agent as StageRunner);
      // The record says that the removal begins before git removes anything.
      let marked: boolean | undefined;
      const watching: Exec = {
        exec: (command, args, options) => {
          if (args.includes("remove"))
            marked = loadSpikes(s.repo, s.key)[0].removing;
          return exec.exec(command, args, options);
        },
      };
      const first = await (
        await s.spikes.start({ ...s.run, exec: watching }, s.key, {
          question: "One?",
        })
      ).done;
      expect(marked).toBe(true);
      expect(first.removing).toBeUndefined();
      // A removal cut off half way: saved, ended, and part of it deleted.
      const waiting = await (
        await s.spikes.start(s.run, s.key, { question: "Mock?", judge: true })
      ).done;
      const cwd = waiting.worktree as string;
      judgeSpike(s.repo, s.key, "S2", undefined);
      beginSpikeRemoval(s.repo, s.key, "S2", cwd);
      fs.rmSync(path.join(cwd, "mock.html"));
      fs.rmSync(path.join(cwd, "README.md"), { force: true });
      if (how.endsWith("gone")) fs.rmSync(path.join(cwd, ".git"));
      expect(loadSpikes(s.repo, s.key)[1]).toMatchObject({
        state: "done",
        removing: true,
        unsaved: RESAVE,
      });
      // Whoever came to work there since keeps it, and nothing is saved.
      const child = spawn("sleep", ["300"], {
        cwd,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      cleanups.unshift(() => child.kill("SIGKILL"));
      await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
        `whose removal had begun, is kept: pid ${child.pid} works in it`,
      );
      expect(fs.existsSync(cwd)).toBe(true);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
      await sweepSpikes(exec, s.repo, s.key, "refuse");
      const [, swept] = loadSpikes(s.repo, s.key);
      expect(swept).toMatchObject({
        ref: waiting.ref,
        refCommit: waiting.refCommit,
      });
      expect(swept.worktree).toBeUndefined();
      expect(swept.removing).toBeUndefined();
      expect(swept.unsaved).toBeUndefined();
      expect(swept.refEarlier).toBeUndefined();
      // The remains are on no ref, and the code is as it was saved.
      expect(
        git(s.bare.main, "for-each-ref", "--format=%(refname)", "refs/orca"),
      ).toBe(`${first.ref}\n${waiting.ref}`);
      expect(git(s.bare.main, "show", `${swept.ref}:mock.html`)).toBe("mock");
      expect(fs.existsSync(cwd)).toBe(false);
      expect(s.registered()).not.toContain("spike");
    },
  );

  it("signals nothing in the worktree of a spike whose session died, and removes it once nothing works there", async () => {
    const s = await setup(vi.fn<StageRunner>() as StageRunner);
    const dead = stranded(s, false);
    fs.writeFileSync(path.join(dead.cwd, "half.js"), "half done\n");
    // Without a terminal, as what the experiment left and as a preview
    // the user started from an editor since: nothing tells them apart.
    const child = spawn("sleep", ["300"], {
      cwd: dead.cwd,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    const pid = child.pid as number;
    cleanups.unshift(() => child.kill("SIGKILL"));
    const kept = await sweepSpikes(exec, s.repo, s.key);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(kept).toEqual([expect.stringContaining(`pid ${pid} works in it`)]);
    expect(kept[0]).toContain(dead.cwd);
    const [left] = loadSpikes(s.repo, s.key);
    expect(left).toMatchObject({ state: "abandoned", worktree: dead.cwd });
    expect(left.unsaved).toContain("something still works there");
    // Nothing marks it as the spike's own to be seen gone by hand.
    expect(left.undrained).toBeUndefined();
    expect(fs.existsSync(dead.cwd)).toBe(true);
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      `pid ${pid} works in it`,
    );
    expect(() => process.kill(pid, 0)).not.toThrow();
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    const [swept] = loadSpikes(s.repo, s.key);
    expect(swept.worktree).toBeUndefined();
    expect(swept.unsaved).toBeUndefined();
    expect(git(s.bare.main, "show", `${swept.ref}:half.js`)).toBe("half done");
    expect(s.scratch()).toEqual([]);
  });

  it("removes only what a spike's record names and a spike made", async () => {
    const s = await setup(vi.fn<StageRunner>() as StageRunner);
    const dead = stranded(s, false);
    await sweepSpikes(exec, s.repo, s.key);
    // Something else at an ended spike's old path is nobody's to sweep.
    fs.mkdirSync(dead.cwd);
    fs.writeFileSync(path.join(dead.cwd, "mine.txt"), "kept\n");
    await sweepSpikes(exec, s.repo, s.key, "refuse");
    expect(fs.existsSync(path.join(dead.cwd, "mine.txt"))).toBe(true);
    fs.rmSync(dead.cwd, { recursive: true });
    // A record that names anything but its own scratch directory removes nothing.
    const other = stranded(s, false);
    const record = JSON.parse(fs.readFileSync(spikeFile(s, "S2"), "utf8"));
    fs.writeFileSync(
      spikeFile(s, "S2"),
      JSON.stringify({ ...record, worktree: s.objective.worktree }),
    );
    await expect(sweepSpikes(exec, s.repo, s.key, "refuse")).rejects.toThrow(
      "is not a scratch worktree of spike S2",
    );
    expect(fs.existsSync(s.objective.worktree)).toBe(true);
    expect(loadSpikes(s.repo, s.key)[1]).toMatchObject({
      state: "abandoned",
      worktree: s.objective.worktree,
    });
    git(s.bare.main, "worktree", "remove", "--force", other.cwd);
  });

  it("is part of an archive, which a spike left running refuses on its own", async () => {
    const s = await setup(vi.fn<StageRunner>() as StageRunner);
    const dead = stranded(s, false);
    // The record alone refuses a running spike: the sweep is what ends it.
    expect(() =>
      archiveObjective(s.repo, s.key, {
        outcome: "set-aside",
        at: new Date().toISOString(),
      }),
    ).toThrow("S1 still running; archive again");
    const inspection = await inspectArchive(exec, s.repo, s.key, s.bare.main);
    await archiveObjectiveWorktree(exec, s.repo, inspection);
    expect(loadObjective(s.repo, s.key).archive).toBeDefined();
    expect(loadSpikes(s.repo, s.key)).toMatchObject([{ state: "abandoned" }]);
    expect(fs.existsSync(dead.cwd)).toBe(false);
    expect(s.scratch()).toEqual([]);
    expect(probeOwnership(archiveLock(s.repo, s.key)).verdict).toBe("free");
  });

  it("lets no spike start from the archive's sweep to its record", async () => {
    const s = await setup(vi.fn<StageRunner>() as StageRunner);
    commitFile(s.objective.worktree, "work.txt", "work\n");
    const inspection = await inspectArchive(exec, s.repo, s.key, s.bare.main);
    const refused: string[] = [];
    // Another session trying at every git operation of the archive.
    const interleaved: Exec = {
      exec: async (command, args, options) => {
        try {
          startSpike(s.repo, s.key, {
            question: "Meanwhile?",
            minutes: 5,
            commit: s.objective.base.commit,
          });
        } catch (error) {
          refused.push((error as Error).message);
        }
        return exec.exec(command, args, options);
      },
    };
    const archived = await archiveObjectiveWorktree(
      interleaved,
      s.repo,
      inspection,
    );
    expect(refused.length).toBeGreaterThan(2);
    expect(new Set(refused)).toEqual(
      new Set([`Objective ${s.key} is being archived`]),
    );
    expect(loadSpikes(s.repo, s.key)).toEqual([]);
    // Archived whole, its tip kept.
    expect(archived.archive.ref).toBeDefined();
    expect(git(s.bare.main, "rev-parse", archived.archive.ref as string)).toBe(
      inspection.tip,
    );
    // Held only for the archive: a spike refused afterwards is refused as archived.
    expect(() =>
      startSpike(s.repo, s.key, {
        question: "After?",
        minutes: 5,
        commit: s.objective.base.commit,
      }),
    ).toThrow("is archived");
  });

  it("keeps an archive from removing anything while somebody runs a spike", async () => {
    const s = await setup(vi.fn<StageRunner>() as StageRunner);
    const live = stranded(s, true);
    const inspection = await inspectArchive(exec, s.repo, s.key, s.bare.main);
    await expect(
      archiveObjectiveWorktree(exec, s.repo, inspection),
    ).rejects.toThrow("Spike S1 is still running");
    expect(fs.existsSync(s.objective.worktree)).toBe(true);
    expect(loadObjective(s.repo, s.key).archive).toBeUndefined();
    expect(probeOwnership(archiveLock(s.repo, s.key)).verdict).toBe("free");
    live.release();
    git(s.bare.main, "worktree", "remove", "--force", live.cwd);
  });
});

describe("spikesOwed", () => {
  it("tells the model how to end one on the user's word, and the user what they can do", () => {
    const said = spikesOwed(["S1"], "a-slug");
    expect(said).toContain("hub_stop with `spike`");
    expect(said).toContain("obj_spike with `spike` and `stop: true`");
    expect(shownError(said)).toBe(
      "Spike S1 waits for your judgement, and an archive would end it without one.\n/obj open a-slug goes to the objective. There, judge it in the chat, or end it unjudged: /obj spike stop S1",
    );
  });
});
