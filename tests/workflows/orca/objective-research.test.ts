import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireOwnership,
  type ExecutionScope,
  ManualRecovery,
  STALE_MS,
} from "../../../src/core/execution/api.ts";
import { scratchIdentity } from "../../../src/core/worktree/api.ts";
import { VERSION } from "../../../src/workflows/orca/contracts.ts";
import {
  investigateObjective,
  researchObjective,
  type SnapshotAgent,
  withCheckout,
  withSnapshot,
} from "../../../src/workflows/orca/objective-research.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  archiveObjective,
  executorLock,
  journal,
  journalEvents,
  loadInvestigations,
  loadResearch,
  objectiveDir,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  objectiveSessions,
  recordedAgents,
} from "../../../src/workflows/orca/sessions.ts";
import type { StageRunner } from "../../../src/workflows/orca/stage-runner.ts";
import { spawnScripted } from "../../core/subagents/fixtures/children.ts";
import { commitFile, exec, git } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const answer = {
  currentBehavior: "Current behavior",
  decisions: [],
  tensions: ["A tension"],
  unknowns: [],
  approaches: ["One way: cheap, leaves the cap open"],
};
const findings = {
  explanation: "Because",
  evidence: ["file.ts:1"],
  solutions: [{ correction: "Do this", tradeoffs: "None" }],
  recommendation: "Do this",
  unknowns: [],
};
async function setup(agent: StageRunner) {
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
  const snapshots = () =>
    fs.readdirSync(f.repo.root).filter((name) => name.includes("snapshot"));
  /** What is on record of snapshots, and the locks held on them. */
  const records = () => fs.readdirSync(path.join(f.repo.storage, "snapshots"));
  const registered = async () =>
    (await exec.exec("git", ["worktree", "list"], { cwd: f.bare.main })).stdout;
  return { ...f, objective, run, snapshots, records, registered };
}

const appears = (file: string) =>
  vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
/** Puts `script` before the real `name` on the PATH, until `unstubAllEnvs`. */
function shim(name: string, script: string): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "orca-shim-"));
  cleanups.push(() => fs.rmSync(bin, { recursive: true, force: true }));
  const was = process.env.PATH;
  fs.writeFileSync(
    path.join(bin, name),
    `#!/bin/sh\nPATH='${was}'\n${script}\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${bin}:${was}`);
}
/**
 * Has the next `git status` first leave `mark`, and then run `script`:
 * what happens to a worktree while it is looked at.
 */
const atStatus = (mark: string, script: string) =>
  shim(
    "git",
    `case " $* " in *" status "*) if [ ! -e '${mark}' ]; then : > '${mark}'; ${script}; fi;; esac\nexec git "$@"`,
  );

describe("researchObjective", () => {
  it("runs on what the user named for it, keeps that, and records nothing where it is not offered", async () => {
    const agent = vi.fn<StageRunner>(async () => answer as never);
    const s = await setup(agent as StageRunner);
    const { key } = s.objective;
    await expect(
      researchObjective(s.run, key, undefined, { model: "no-such" }),
    ).rejects.toThrow("no-such");
    expect(agent).not.toHaveBeenCalled();
    const { research } = await researchObjective(s.run, key, undefined, {
      model: "fake/other",
    });
    expect(agent.mock.calls[0][0].options.model).toBe("fake/other");
    expect(research.runs).toMatchObject({ harness: "pi", model: "fake/other" });
  });
  it("researches the idea once, at the base commit, in a snapshot it removes", async () => {
    const agent = vi.fn<StageRunner>(async () => answer as never);
    const s = await setup(agent as StageRunner);
    commitFile(s.objective.worktree, "later.txt", "later\n");
    // A title the discussion rewrote first: the idea is what is researched.
    updateObjective(s.repo, s.objective.key, { title: "Backoff" });
    const first = await researchObjective(s.run, s.objective.key);
    expect(first.restored).toBe(false);
    expect(first.research).toMatchObject({
      status: "completed",
      commit: s.objective.base.commit,
      detail: JSON.stringify(answer),
    });
    const request = agent.mock.calls[0][0];
    expect(request.stage).toBe("research");
    // The schema the agent receives must require approaches.
    const { approaches: _approaches, ...incomplete } = answer;
    expect(Check(request.schema, answer)).toBe(true);
    expect(Check(request.schema, incomplete)).toBe(false);
    expect(request.prompt).toBe("Add retry backoff");
    expect(request.options).toMatchObject({
      model: "fake/model",
      noExtensions: true,
      // A shell to look things up with, and nothing that edits a file.
      tools: ["read", "grep", "find", "ls", "bash"],
      web: true,
    });
    const cwd = request.options.cwd as string;
    expect(path.basename(cwd)).toMatch(/^orca\.\.research-snapshot-/);
    expect(s.snapshots()).toEqual([]);
    expect(s.run.scopes.size).toBe(0);
    const again = await researchObjective(s.run, s.objective.key);
    expect(again).toEqual({ research: first.research, restored: true });
    expect(agent).toHaveBeenCalledOnce();
    expect(
      journalEvents(s.repo, s.objective.key).filter(
        (e) => e.type === "researched",
      ),
    ).toHaveLength(1);
  });
  it("launches nothing for an objective whose records cannot all be read", async () => {
    const agent = vi.fn<StageRunner>(async () => answer as never);
    const s = await setup(agent as StageRunner);
    const journalFile = path.join(
      objectiveDir(s.repo, s.objective.key),
      "journal.jsonl",
    );
    fs.appendFileSync(
      journalFile,
      '{"version":1,"at":"x","type":"updated","data":{}}\n',
    );
    const was = fs.readFileSync(journalFile, "utf8");
    await expect(researchObjective(s.run, s.objective.key)).rejects.toThrow(
      "version 1 record",
    );
    await expect(
      investigateObjective(s.run, s.objective.key, {
        kind: "research",
        question: "Why?",
      }),
    ).rejects.toThrow("version 1 record");
    expect(agent).not.toHaveBeenCalled();
    expect(s.snapshots()).toEqual([]);
    expect(fs.readFileSync(journalFile, "utf8")).toBe(was);
  });
  it("records a failure, removes the snapshot, and never researches again", async () => {
    const agent = vi.fn<StageRunner>(async () => {
      throw new Error("agent crashed");
    });
    const s = await setup(agent as StageRunner);
    const { research } = await researchObjective(s.run, s.objective.key);
    expect(research.status).toBe("failed");
    expect(research.detail).toBe(
      "Research unavailable: agent crashed. Continue from the idea.",
    );
    expect(s.snapshots()).toEqual([]);
    expect(s.records()).toEqual([]);
    expect(await s.registered()).not.toContain("snapshot");
    expect(loadResearch(s.repo, s.objective.key)).toEqual(research);
    await researchObjective(s.run, s.objective.key);
    expect(agent).toHaveBeenCalledOnce();
  });
  it("tells the agent about a failed snapshot provisioning", async () => {
    const agent = vi.fn<StageRunner>(async () => answer as never);
    const s = await setup(agent as StageRunner);
    fs.mkdirSync(path.join(s.repo.root, ".orca"), { recursive: true });
    fs.writeFileSync(path.join(s.repo.root, ".orca", "setup"), "exit 4\n");
    await researchObjective(s.run, s.objective.key);
    expect(agent.mock.calls[0][0].prompt).toMatch(
      /^Add retry backoff\n\nProvisioning: FAILED \(rc 4\)/,
    );
  });
});

describe("withSnapshot", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const take = (s: Setup, body: (cwd: string) => unknown = () => {}) =>
    withSnapshot(s.run, s.objective.key, "main", "plan", async ({ cwd }) =>
      body(cwd),
    );
  const ready = () => setup(async () => answer as never);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Runs `script` in `cwd`, in a process group of its own; ended with the test. */
  function worker(cwd: string, script: string): number {
    const child = spawn("sh", ["-c", script], {
      cwd,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    const pid = child.pid as number;
    cleanups.unshift(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    });
    return pid;
  }

  it("ends what its body left running there, and what that starts as it ends", async () => {
    const s = await ready();
    let pid = 0;
    await expect(
      take(s, async (cwd) => {
        pid = worker(
          cwd,
          'trap "sleep 300 & exit 0" TERM; : > ready; while :; do sleep 0.05; done',
        );
        await appears(path.join(cwd, "ready"));
        throw new Error("failed");
      }),
    ).rejects.toThrow(/^failed$/);
    await vi.waitFor(() => expect(alive(-pid)).toBe(false));
    expect(s.snapshots()).toEqual([]);
    expect(s.records()).toEqual([]);
  });

  it("stays while a shell in a terminal works there, which is not signalled", async () => {
    const s = await ready();
    const pidFile = path.join(s.repo.root, "shell.pid");
    let kept = "";
    await take(s, async (cwd) => {
      kept = path.basename(cwd);
      const shell = `cd '${cwd}' && echo $$ > '${pidFile}.new' && mv '${pidFile}.new' '${pidFile}' && exec sleep 300`;
      const command = path.join(s.repo.root, "shell.sh");
      fs.writeFileSync(command, shell);
      // The terminal itself works elsewhere, as a person's does.
      worker(
        s.repo.root,
        process.platform === "darwin"
          ? `exec script -q /dev/null sh '${command}'`
          : `exec script -qec "sh '${command}'" /dev/null`,
      );
      await appears(pidFile);
    });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    cleanups.unshift(() => alive(pid) && process.kill(pid, "SIGKILL"));
    expect(alive(pid)).toBe(true);
    expect(s.snapshots()).toEqual([kept]);
    // Nobody holds it, and each later snapshot looks again, in this process too.
    expect(s.records()).toEqual([`${kept}.json`]);
    await take(s);
    expect(alive(pid)).toBe(true);
    expect(s.snapshots()).toEqual([kept]);
    expect(s.records()).toEqual([`${kept}.json`]);
    process.kill(pid, "SIGKILL");
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
    await take(s);
    expect(s.snapshots()).toEqual([]);
    expect(s.records()).toEqual([]);
    expect(await s.registered()).not.toContain("snapshot");
  });

  // Linux says it in /proc.
  it.skipIf(fs.existsSync("/proc/self/cwd"))(
    "stays while the system does not say what works there",
    async () => {
      const s = await ready();
      let pid = 0;
      shim("lsof", "exit 1");
      await take(s, (cwd) => {
        pid = worker(cwd, "exec sleep 300");
      });
      expect(alive(pid)).toBe(true);
      expect(s.snapshots()).toHaveLength(1);
      await take(s);
      expect(s.snapshots()).toHaveLength(2);
      vi.unstubAllEnvs();
      process.kill(pid, "SIGKILL");
      await vi.waitFor(() => expect(alive(pid)).toBe(false));
      await take(s);
      expect(s.snapshots()).toEqual([]);
    },
  );

  it("removes nothing put in its place", async () => {
    const s = await ready();
    let mine = "";
    await take(s, (cwd) => {
      fs.rmSync(cwd, { recursive: true });
      fs.mkdirSync(cwd);
      mine = path.join(cwd, "mine.txt");
      fs.writeFileSync(mine, "kept\n");
    });
    await take(s);
    expect(fs.readFileSync(mine, "utf8")).toBe("kept\n");
    expect(s.records()).toEqual([]);
  });

  it("ends nothing in a checkout linked in its place", async () => {
    const s = await ready();
    const other = path.join(s.repo.root, "elsewhere");
    git(s.bare.main, "worktree", "add", "--detach", other);
    let pid = 0;
    await take(s, async (cwd) => {
      pid = worker(other, ": > ready; exec sleep 300");
      await appears(path.join(other, "ready"));
      fs.rmSync(cwd, { recursive: true });
      fs.symlinkSync(other, cwd);
    });
    expect(alive(pid)).toBe(true);
    expect(fs.existsSync(path.join(other, "ready"))).toBe(true);
  });

  it("takes no answer of an agent that changed it, lets no other read there, and makes one other", async () => {
    let tries = 0;
    const seen: string[] = [];
    let changes = (cwd: string) => {
      fs.writeFileSync(path.join(cwd, "tried.txt"), "tried\n");
    };
    let times = 1;
    const s = await setup(async ({ stage, options }) => {
      const cwd = String(options.cwd);
      seen.push(`${stage} ${fs.existsSync(path.join(cwd, "tried.txt"))}`);
      if (stage === "planner" && tries++ < times) changes(cwd);
      return { tries } as never;
    });
    const planned = () => {
      tries = 0;
      seen.length = 0;
      return withSnapshot(
        s.run,
        s.objective.key,
        "main",
        "plan",
        async ({ cwd, ask }) => {
          // What is there before an agent begins is none of its doing.
          fs.writeFileSync(path.join(cwd, "made.txt"), "by the setup\n");
          await ask("planner", "spec", "Plan", Type.Any());
          return ask("plan-review", "plan-review", "Review", Type.Any());
        },
      );
    };
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd });
    for (const change of [
      changes,
      // One that no status shows, and one that only the index has.
      (cwd: string) => {
        run(cwd, "update-index", "--assume-unchanged", "README.md");
        fs.writeFileSync(path.join(cwd, "README.md"), "changed\n");
      },
      (cwd: string) => run(cwd, "rm", "--cached", "-q", "README.md"),
      (cwd: string) =>
        run(cwd, "commit", "-q", "--allow-empty", "-m", "chore: x"),
    ]) {
      changes = change;
      expect(await planned()).toEqual({ tries: 2 });
      expect(seen).toEqual([
        "planner false",
        "planner false",
        "plan-review false",
      ]);
    }
    [changes] = [
      (cwd: string) => fs.writeFileSync(path.join(cwd, "tried.txt"), "x"),
    ];
    times = 2;
    await expect(planned()).rejects.toThrow(
      "The planner agent changed the checkout it was to read only, so its answer is about no commit (tried.txt)",
    );
    expect(seen).toEqual(["planner false", "planner false"]);
    expect(s.snapshots()).toEqual([]);
  });
  it("sweeps no worktree by a record that is not named as a snapshot", async () => {
    const s = await ready();
    const other = path.join(s.repo.root, "elsewhere");
    git(s.bare.main, "worktree", "add", "--detach", other);
    await take(s);
    const record = path.join(s.repo.storage, "snapshots", "elsewhere.json");
    fs.writeFileSync(
      record,
      JSON.stringify({ version: VERSION, identity: scratchIdentity(other) }),
    );
    await take(s);
    expect(fs.existsSync(path.join(other, ".git"))).toBe(true);
    expect(fs.existsSync(record)).toBe(true);
  });

  it("finishes a removal by hand that was cut off", async () => {
    const s = await ready();
    const cwd = path.join(
      s.repo.root,
      "orca..plan-snapshot-0badc0de-0000-4000-8000-000000000000",
    );
    await take(s);
    fs.mkdirSync(`${cwd}.removing`);
    fs.writeFileSync(path.join(`${cwd}.removing`, "left.txt"), "");
    fs.writeFileSync(
      path.join(s.repo.storage, "snapshots", `${path.basename(cwd)}.json`),
      JSON.stringify({
        version: VERSION,
        identity: scratchIdentity(`${cwd}.removing`),
      }),
    );
    await take(s);
    expect(s.snapshots()).toEqual([]);
    expect(s.records()).toEqual([]);
  });

  it("stays on record while git registers it, and prunes no other registration", async () => {
    const s = await ready();
    // Another worktree whose directory is away: prunable, and not a snapshot.
    const away = path.join(s.repo.root, "elsewhere");
    git(s.bare.main, "worktree", "add", "--detach", away);
    fs.rmSync(away, { recursive: true });
    shim(
      "git",
      'case " $* " in *" worktree remove "*) exit 1;; esac\nexec git "$@"',
    );
    await take(s);
    vi.unstubAllEnvs();
    expect(s.snapshots()).toEqual([]);
    expect(await s.registered()).toContain("plan-snapshot");
    expect(await s.registered()).toContain("elsewhere");
    expect(s.records()).toHaveLength(1);
    await take(s);
    expect(await s.registered()).not.toContain("snapshot");
    expect(await s.registered()).toContain("elsewhere");
    expect(s.records()).toEqual([]);
  });

  it("is held while a process of it could not be ended, and swept once its session is dead", async () => {
    const s = await ready();
    await expect(
      take(s, () => {
        throw new ManualRecovery("child process group 7 still exists");
      }),
    ).rejects.toThrow("child process group 7 still exists");
    const [kept] = s.snapshots() as [string];
    await take(s);
    expect(s.snapshots()).toEqual([kept]);
    const lock = path.join(s.repo.storage, "snapshots", `${kept}.owner`);
    const file = path.join(lock, "owner.json");
    const owner = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...owner, boot: "another" }));
    const old = new Date(Date.now() - STALE_MS - 5000);
    fs.utimesSync(file, old, old);
    await take(s);
    expect(s.snapshots()).toEqual([]);
    expect(s.records()).toEqual([]);
  });

  it("sweeps no snapshot that is not on record", async () => {
    const s = await ready();
    const name = "orca..plan-snapshot-0badc0de-0000-4000-8000-000000000000";
    const cwd = path.join(s.repo.root, name);
    git(s.bare.main, "worktree", "add", "--detach", cwd);
    await take(s);
    expect(s.snapshots()).toEqual([name]);
  });

  it("says what failed, not that its removal failed too", async () => {
    const s = await ready();
    cleanups.unshift(() => fs.chmodSync(s.repo.root, 0o755));
    await expect(
      take(s, () => {
        fs.chmodSync(s.repo.root, 0o555);
        throw new Error("failed");
      }),
    ).rejects.toThrow(/^failed$/);
    fs.chmodSync(s.repo.root, 0o755);
    expect(s.snapshots()).toHaveLength(1);
    await take(s);
    expect(s.snapshots()).toEqual([]);
  });
});

describe("an objective's agents outside a workflow", () => {
  /** A stage runner that really spawns, on an adapter that answers at once. */
  function spawning(logRoot: string, value: unknown) {
    const spawned: string[] = [];
    const web: unknown[] = [];
    const agent: StageRunner = async (request) => {
      const handle = spawnScripted(
        {
          cwd: request.options.cwd ?? "/",
          logRoot,
          recording: "main-1",
        },
        { name: request.stage, description: "", systemPrompt: "" },
        {
          ...request.options,
          prompt: request.prompt,
          outputSchema: request.schema,
        },
        { value },
      );
      web.push(request.options.web);
      spawned.push(handle.id);
      const result = await handle.wait();
      if (result.status !== "completed") throw new Error(result.errorMessage);
      return result.value as never;
    };
    return { agent, spawned, web };
  }

  it("journals each spawn to the objective as a reference to its session", async () => {
    const s = await setup(async () => answer as never);
    const logRoot = path.join(s.repo.commonDir, "orca", "logs");
    const research = spawning(logRoot, answer);
    await researchObjective(
      { ...s.run, agent: research.agent },
      s.objective.key,
    );
    const audit = spawning(logRoot, findings);
    await investigateObjective(
      { ...s.run, agent: audit.agent },
      s.objective.key,
      { kind: "audit", question: "Is the plan sound?" },
    );
    expect(
      journalEvents(s.repo, s.objective.key)
        .filter((e) => e.type === "agent")
        .map((e) => e.data),
    ).toEqual([
      { sessionId: research.spawned[0], name: "research", stage: "research" },
      {
        sessionId: audit.spawned[0],
        name: "plan-review",
        stage: "plan-review",
      },
    ]);
    expect(objectiveSessions(s.repo, s.objective.key)).toEqual([
      research.spawned[0],
      audit.spawned[0],
    ]);
    // Research may look beyond the repository; an audit judges what is here.
    expect(research.web).toEqual([true]);
    expect(audit.web).toEqual([undefined]);
    // The recordings are in the log root and nowhere under the objective,
    // and say whose child they are and what they worked for.
    expect(
      fs.existsSync(path.join(objectiveDir(s.repo, s.objective.key), "agents")),
    ).toBe(false);
    expect(
      recordedAgents(logRoot, objectiveSessions(s.repo, s.objective.key)),
    ).toMatchObject([
      {
        id: audit.spawned[0],
        status: "completed",
        parent: "main-1",
        objective: s.objective.key,
      },
      {
        id: research.spawned[0],
        status: "completed",
        parent: "main-1",
        objective: s.objective.key,
        workflow: { runId: s.objective.key, phase: "research" },
      },
    ]);
  });

  it("names the caller's attempt and phase, and leaves the reference to its workflow's journal", async () => {
    const s = await setup(async () => answer as never);
    const logRoot = path.join(s.repo.commonDir, "orca", "logs");
    const research = spawning(logRoot, answer);
    await researchObjective(
      {
        ...s.run,
        agent: research.agent,
        attempt: { id: "attempt-1", phase: "P1" },
      },
      s.objective.key,
    );
    expect(research.spawned).toHaveLength(1);
    // The recording names what the caller works for; the loop's suite runs
    // one inside a real workflow, whose journal then refers to it.
    expect(recordedAgents(logRoot, research.spawned)).toMatchObject([
      { objective: s.objective.key, attempt: "attempt-1", phase: "P1" },
    ]);
    expect(
      journalEvents(s.repo, s.objective.key).filter((e) => e.type === "agent"),
    ).toEqual([]);
  });
});

describe("withCheckout", () => {
  it("reads in a snapshot whenever the worktree is not surely the commit", async () => {
    const s = await setup(async () => answer as never);
    const { key, worktree, branch } = s.objective;
    const tip = commitFile(worktree, "later.txt", "later\n");
    let runs = 0;
    const where = (
      commit = tip,
      body: () => void = () => {},
      moved?: (cwd: string) => string | undefined,
    ) =>
      withCheckout(
        s.run,
        key,
        commit,
        "plan",
        async ({ cwd }) => {
          runs++;
          body();
          return path.basename(cwd);
        },
        moved,
      );
    const own = path.basename(worktree);
    const snapshot = expect.stringMatching(/^orca\.\.plan-snapshot-/);
    expect(await where()).toBe(own);
    // Another commit than the one it has checked out.
    expect(await where(s.objective.base.commit)).toEqual(snapshot);
    // A file that is not committed, tracked or not.
    fs.writeFileSync(path.join(worktree, "new.txt"), "");
    expect(await where()).toEqual(snapshot);
    fs.rmSync(path.join(worktree, "new.txt"));
    fs.writeFileSync(path.join(worktree, "later.txt"), "edited\n");
    expect(await where()).toEqual(snapshot);
    git(worktree, "checkout", "-q", "--", "later.txt");
    // An edit, and a file that is gone, which the index hides from a status.
    git(worktree, "update-index", "--assume-unchanged", "later.txt");
    fs.writeFileSync(path.join(worktree, "later.txt"), "hidden\n");
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect(await where()).toEqual(snapshot);
    git(worktree, "update-index", "--no-assume-unchanged", "later.txt");
    git(worktree, "checkout", "-q", "--", "later.txt");
    git(worktree, "update-index", "--skip-worktree", "later.txt");
    fs.rmSync(path.join(worktree, "later.txt"));
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect(await where()).toEqual(snapshot);
    git(worktree, "update-index", "--no-skip-worktree", "later.txt");
    git(worktree, "checkout", "-q", "--", "later.txt");
    expect(await where()).toBe(own);
    // Another branch, or none, at the very commit.
    git(worktree, "checkout", "-q", "-b", "other");
    expect(await where()).toEqual(snapshot);
    git(worktree, "checkout", "-q", "--detach", branch);
    expect(await where()).toEqual(snapshot);
    git(worktree, "checkout", "-q", branch);
    git(worktree, "branch", "-q", "-D", "other");
    // A build, which writes there.
    const build = acquireOwnership(executorLock(s.repo, key));
    expect(await where()).toEqual(snapshot);
    build.release();
    expect(await where()).toBe(own);

    // One that starts while it is read: the pass is made again.
    runs = 0;
    const started: ReturnType<typeof acquireOwnership>[] = [];
    const starts = () => {
      if (!started.length)
        started.push(acquireOwnership(executorLock(s.repo, key)));
    };
    expect(await where(tip, starts)).toEqual(snapshot);
    expect(runs).toBe(2);
    started.pop()?.release();
    // Unless its caller has a use for what was read meanwhile.
    runs = 0;
    expect(await where(tip, starts, (cwd) => `moved in ${cwd}`)).toBe(
      `moved in ${own}`,
    );
    expect(runs).toBe(1);
    started.pop()?.release();

    // Removed by hand.
    fs.rmSync(worktree, { recursive: true });
    expect(await where()).toEqual(snapshot);
    expect(s.snapshots()).toEqual([]);
  });
});

describe("a worktree that is looked at", () => {
  const ready = async () => {
    const s = await setup(async () => findings as never);
    const { key, worktree } = s.objective;
    const tip = commitFile(worktree, "later.txt", "later\n");
    const mark = path.join(s.repo.root, "looked");
    let runs = 0;
    const read = (during: () => void = () => {}, signal?: AbortSignal) =>
      withCheckout({ ...s.run, signal }, key, tip, "plan", async ({ cwd }) => {
        runs++;
        during();
        return path.basename(cwd);
      });
    return { ...s, key, worktree, tip, mark, read, runs: () => runs };
  };
  const snapshot = expect.stringMatching(/^orca\.\.plan-snapshot-/);

  it("is not taken for the commit before the one it is clean at", async () => {
    const s = await ready();
    // What was read is an edit, committed while the worktree is looked at
    // again: clean, at a commit the pass is not about.
    expect(
      await s.read(() => {
        fs.writeFileSync(path.join(s.worktree, "later.txt"), "edited\n");
        atStatus(
          s.mark,
          `git -C '${s.worktree}' -c user.name=t -c user.email=t@example.com commit -qam edit`,
        );
      }),
    ).toEqual(snapshot);
    expect(s.runs()).toBe(2);
    expect(git(s.worktree, "status", "--porcelain")).toBe("");
  });

  it("is not taken for the commit a status was clean at, once the branch moved on", async () => {
    const s = await ready();
    // The commit lands within the status, which says nothing of it.
    expect(
      await s.read(() => {
        fs.writeFileSync(path.join(s.worktree, "later.txt"), "edited\n");
        atStatus(
          s.mark,
          `git -C '${s.worktree}' -c user.name=t -c user.email=t@example.com commit -qam edit; exit 0`,
        );
      }),
    ).toEqual(snapshot);
    expect(s.runs()).toBe(2);
  });

  it("begins no second pass once it is stopped while its answer is judged", async () => {
    const s = await ready();
    const stop = new AbortController();
    const reading = withCheckout(
      { ...s.run, signal: stop.signal },
      s.key,
      s.tip,
      "plan",
      async () => fs.writeFileSync(path.join(s.worktree, "new.txt"), ""),
      () => {
        stop.abort(new Error("stopped"));
        return undefined;
      },
    );
    await expect(reading).rejects.toThrow("stopped");
    expect(fs.existsSync(path.join(s.repo.storage, "snapshots"))).toBe(false);
  });

  it("is not taken for free of a build that began during the look", async () => {
    const s = await ready();
    const go = path.join(s.repo.root, "go");
    atStatus(s.mark, `while [ ! -e '${go}' ]; do sleep 0.05; done`);
    const reading = s.read();
    await appears(s.mark);
    const build = acquireOwnership(executorLock(s.repo, s.key));
    fs.writeFileSync(go, "");
    expect(await reading).toEqual(snapshot);
    build.release();
    expect(s.runs()).toBe(1);
  });

  it("hears a stop during its first look, and begins nothing", async () => {
    const s = await ready();
    const stop = new AbortController();
    atStatus(s.mark, "exec sleep 600");
    const reading = s.read(undefined, stop.signal);
    reading.catch(() => {});
    await appears(s.mark);
    stop.abort(new Error("stopped"));
    await expect(reading).rejects.toThrow();
    expect(s.runs()).toBe(0);
    expect(fs.existsSync(path.join(s.repo.storage, "snapshots"))).toBe(false);
    expect(s.run.scopes.size).toBe(0);
  });

  it("hears a stop during its last look, and keeps no answer", async () => {
    const s = await ready();
    const stop = new AbortController();
    const agent: StageRunner = async () => {
      atStatus(s.mark, "exec sleep 600");
      return findings as never;
    };
    const audit = investigateObjective(
      { ...s.run, agent, signal: stop.signal },
      s.key,
      { kind: "audit", question: "R1?" },
    );
    audit.catch(() => {});
    await appears(s.mark);
    stop.abort(new Error("stopped"));
    await expect(audit).rejects.toThrow();
    expect(loadInvestigations(s.repo, s.key)).toEqual([]);
    expect(fs.existsSync(path.join(s.repo.storage, "snapshots"))).toBe(false);
    expect(s.run.scopes.size).toBe(0);
  });
});

describe("investigateObjective", () => {
  it("investigates at the objective branch's tip and saves the findings", async () => {
    const agent = vi.fn<StageRunner>(async () => findings as never);
    const s = await setup(agent as StageRunner);
    const tip = commitFile(s.objective.worktree, "later.txt", "later\n");
    const record = await investigateObjective(s.run, s.objective.key, {
      kind: "research",
      question: "Where are retries handled?",
    });
    expect(record).toMatchObject({
      number: 1,
      kind: "research",
      question: "Where are retries handled?",
      commit: tip,
      status: "completed",
      findings,
    });
    const request = agent.mock.calls[0][0];
    expect(request.stage).toBe("research");
    expect(request.options.tools).toEqual([
      "read",
      "grep",
      "find",
      "ls",
      "bash",
    ]);
    // It has the web: never in the worktree, which has the secrets.
    const cwd = request.options.cwd as string;
    expect(path.basename(cwd)).toMatch(/^orca\.\.research-snapshot-/);
    expect(JSON.parse(request.prompt)).toMatchObject({
      question: "Where are retries handled?",
      context: { objective: { key: s.objective.key }, plan: null },
    });
    expect(s.snapshots()).toEqual([]);
    expect(fs.existsSync(cwd)).toBe(false);
    const audit = await investigateObjective(s.run, s.objective.key, {
      kind: "audit",
      question: "Does the plan cover R1?",
    });
    expect(agent.mock.calls[1][0].stage).toBe("plan-review");
    // An audit has the shell too, and no web.
    expect(agent.mock.calls[1][0].options.tools).toEqual(request.options.tools);
    expect(agent.mock.calls[1][0].options.web).toBeUndefined();
    expect(audit.number).toBe(2);
    expect(
      loadInvestigations(s.repo, s.objective.key).map((i) => i.number),
    ).toEqual([1, 2]);
  });
  it("audits in the objective's own worktree, which it leaves as it is", async () => {
    const agent = vi.fn<StageRunner>(async () => findings as never);
    const s = await setup(agent as StageRunner);
    const { key, worktree } = s.objective;
    const tip = commitFile(worktree, "later.txt", "later\n");
    // What works there is nothing of the audit's to end, as it would be in a
    // snapshot.
    const child = spawn("sh", ["-c", "exec sleep 600"], {
      cwd: worktree,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    cleanups.unshift(() => child.kill("SIGKILL"));
    const audit = () =>
      investigateObjective(s.run, key, { kind: "audit", question: "R1?" });
    expect(await audit()).toMatchObject({ commit: tip, status: "completed" });
    const [[request]] = agent.mock.calls;
    expect(request.options).toMatchObject({
      cwd: worktree,
      tools: ["read", "grep", "find", "ls", "bash"],
    });
    // Its setup never said how it ended, which the agent is told.
    expect(JSON.parse(request.prompt).provisioning).toMatch(
      /^Provisioning: has not ended/,
    );
    expect(fs.existsSync(path.join(s.repo.storage, "snapshots"))).toBe(false);
    expect(s.run.scopes.size).toBe(0);
    expect(child.exitCode ?? child.signalCode).toBeNull();
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect(await s.registered()).toContain(path.basename(worktree));
    journal(s.repo, key, "provisioned", { warning: null });
    await audit();
    expect(agent.mock.calls[1][0].options.cwd).toBe(worktree);
    expect(JSON.parse(agent.mock.calls[1][0].prompt)).not.toHaveProperty(
      "provisioning",
    );
  });
  it("audits over in a snapshot when the worktree changed under its agent", async () => {
    const s = await setup(async () => findings as never);
    const { key, worktree } = s.objective;
    const note = path.join(worktree, "note.txt");
    const answers = [{ ...findings, explanation: "Beside a file" }, findings];
    const agent = vi.fn<StageRunner>(async () => {
      if (!fs.existsSync(note)) fs.writeFileSync(note, "mine\n");
      return answers.shift() as never;
    });
    const record = await investigateObjective(
      { ...s.run, agent: agent as StageRunner },
      key,
      {
        kind: "audit",
        question: "R1?",
      },
    );
    // One record, of what was read where nothing changes.
    expect(record).toMatchObject({ number: 1, status: "completed", findings });
    expect(
      agent.mock.calls.map(([{ options }]) =>
        path.basename(options.cwd as string),
      ),
    ).toEqual([
      path.basename(worktree),
      expect.stringMatching(/^orca\.\.plan-review-snapshot-/),
    ]);
    expect(s.snapshots()).toEqual([]);
    expect(fs.readFileSync(note, "utf8")).toBe("mine\n");
  });
  it("saves a failure, and refuses an empty question or an archived objective", async () => {
    const s = await setup(async () => ({ wrong: true }) as never);
    const failed = await investigateObjective(s.run, s.objective.key, {
      kind: "research",
      question: "Why?",
    });
    expect(failed.status).toBe("failed");
    await expect(
      investigateObjective(s.run, s.objective.key, {
        kind: "research",
        question: "  ",
      }),
    ).rejects.toThrow("question is required");
    archiveObjective(s.repo, s.objective.key, {
      outcome: "set-aside",
      at: "now",
    });
    await expect(
      investigateObjective(s.run, s.objective.key, {
        kind: "research",
        question: "Why?",
      }),
    ).rejects.toThrow("archived");
    // An answer that fails validation came back: its snapshot is gone.
    expect(s.snapshots()).toEqual([]);
  });
});
