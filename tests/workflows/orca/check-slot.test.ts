import { type ChildProcess, spawn } from "node:child_process";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { afterEach, describe, expect, vi } from "vitest";
import {
  ExecutionScope,
  GATE_GRACE_MS,
  ManualRecovery,
} from "../../../src/core/execution/api.ts";
import { setSetting, storedSettings } from "../../../src/core/menu/api.ts";
import {
  checksAwaited,
  DOCTOR,
  endTurn,
  takeCheckSlot,
} from "../../../src/workflows/orca/check-slot.ts";
import { checksFile } from "../../../src/workflows/orca/checks.ts";
import {
  checksAtOnce,
  checksAtOnceKey,
  configDefinition,
  configDirectory,
} from "../../../src/workflows/orca/config.ts";
import {
  buildOf,
  LoopExecutor,
  latestAttempt,
} from "../../../src/workflows/orca/loop.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  installPlan,
  loadPlan,
  saveProposal,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  liveDigest,
  objectiveSignature,
} from "../../../src/workflows/orca/objective-view.ts";
import { Runtime } from "../../../src/workflows/orca/runtime.ts";
import {
  buildLabel,
  standingOf,
  standingText,
} from "../../../src/workflows/orca/status.ts";
import {
  events,
  type Manifest,
  type Repository,
  repositoryAt,
} from "../../../src/workflows/orca/store.ts";
import { exec } from "../../core/worktree/fixture.ts";
import { it } from "../../shard.ts";
import {
  fixture,
  type StageScript,
  type StageScriptRequest,
  scriptRunner,
} from "./fixture.ts";
import { draft, phase } from "./objective-fixture.ts";

const A = "20261106-120000-a";
const B = "20261106-120000-b";
const C = "20261106-120000-c";

const cleanups: Array<() => void> = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function records(): Repository {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-slot-")),
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return repositoryAt(path.join(root, ".bare"));
}
/** Sets how many run at once, as `/orca config` does. */
function atOnce(repo: Repository, n: string): void {
  const ctx = {
    cwd: repo.root,
    modelRegistry: { getAvailable: () => [] },
  } as unknown as ExtensionContext;
  setSetting(repo.root, configDefinition(ctx, repo), checksAtOnceKey, n);
}
/** Another process at `repo`: on bun, since Node 26 runs no TypeScript that needs a transform. */
function child(repo: Repository, ...args: string[]): ChildProcess {
  const script = fileURLToPath(new URL("check-slot-child.ts", import.meta.url));
  const started = spawn("bun", [script, repo.commonDir, ...args], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(started);
  return started;
}
const exit = (process: ChildProcess) =>
  new Promise((resolve) => process.on("exit", resolve));
/** Another process that has the slot as `who`. */
async function holder(repo: Repository, who: string): Promise<ChildProcess> {
  const held = child(repo, "hold", who);
  await holds(held);
  return held;
}
const holds = (held: ChildProcess) =>
  new Promise((resolve, reject) => {
    held.stdout?.once("data", resolve);
    held.once("exit", () => reject(new Error("The holder ended")));
  });
/** Makes every held place look as if it last beat a minute ago. */
function silence(repo: Repository): void {
  const queue = path.join(repo.storage, "checks");
  const old = new Date(Date.now() - 60_000);
  for (const name of fs.readdirSync(queue))
    fs.utimesSync(path.join(queue, name, "owner.json"), old, old);
}
/** Asks for the slot as `who`; `got` once it has it. */
function ask(repo: Repository, who: string) {
  const controller = new AbortController();
  const asked = {
    got: false,
    stop: () => controller.abort(),
    turn: takeCheckSlot(repo, who, controller.signal).then((release) => {
      asked.got = true;
      return release;
    }),
  };
  asked.turn.catch(() => {});
  return asked;
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the slot", () => {
  it("is had by one at a time, in the order they came, and says whose it is", async () => {
    const repo = records();
    const [a, b, c] = [ask(repo, A), ask(repo, B), ask(repo, C)];
    const end = await a.turn;
    expect([A, B, C].map((who) => checksAwaited(repo, who))).toEqual([
      undefined,
      A,
      A,
    ]);
    // Whoever gives up is out of the queue at once.
    b.stop();
    await expect(b.turn).rejects.toThrow(/abort/i);
    expect(checksAwaited(repo, B)).toBeUndefined();
    const late = ask(repo, DOCTOR);
    end();
    const next = await c.turn;
    expect(late.got).toBe(false);
    expect(checksAwaited(repo, DOCTOR)).toBe(C);
    next();
    (await late.turn)();
    expect(fs.readdirSync(path.join(repo.storage, "checks"))).toEqual([]);
  });

  it("is had by as many as the configuration says, read while they wait", async () => {
    const repo = records();
    expect(checksAtOnce(repo)).toBe(1);
    atOnce(repo, "2");
    expect(checksAtOnce(repo)).toBe(2);
    const [a, b, c] = [ask(repo, A), ask(repo, B), ask(repo, C)];
    const ends = await Promise.all([a.turn, b.turn]);
    await pause(300);
    expect(c.got).toBe(false);
    expect(checksAwaited(repo, C)).toBe(`${A} and ${B}`);
    atOnce(repo, "3");
    ends.push(await c.turn);
    // Fewer from now on: who runs goes on running, and is not shown to wait.
    atOnce(repo, "1");
    expect(checksAwaited(repo, C)).toBeUndefined();
    for (const end of ends) end();
  });

  it("is never had by two processes together", async () => {
    const repo = records();
    const log = path.join(repo.root, "log");
    const both = [A, B].map((who) => exit(child(repo, "turns", who, log)));
    expect(await Promise.all(both)).toEqual([0, 0]);
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(12);
    for (let i = 0; i < lines.length; i += 2) {
      expect(lines[i]).toMatch(/^begin /);
      expect(lines[i + 1]).toBe(lines[i]?.replace("begin", "end"));
    }
  });

  it("comes free when its holder died, once what it ran must be gone too", async () => {
    const repo = records();
    const held = await holder(repo, A);
    const b = ask(repo, B);
    held.kill("SIGKILL");
    await exit(held);
    await pause(300);
    expect(b.got).toBe(false);
    // As if it had been suspended: its last beat says nothing of when it died.
    silence(repo);
    await pause(600);
    expect(b.got).toBe(false);
    expect(checksAwaited(repo, B)).toBe(`${A} (pid ${held.pid} is gone)`);
    const now = performance.now.bind(performance);
    const later = vi
      .spyOn(performance, "now")
      .mockImplementation(() => now() + GATE_GRACE_MS + 1000);
    cleanups.push(() => later.mockRestore());
    (await b.turn)();
    expect(fs.readdirSync(path.join(repo.storage, "checks"))).toEqual([]);
  });

  it("is not swept away when its dead holder came after the look", async () => {
    const repo = records();
    const held = await holder(repo, A);
    held.kill("SIGKILL");
    await exit(held);
    silence(repo);
    // The first look at the queue finds it empty, the next ones its place.
    const queue = path.join(repo.storage, "checks");
    const list = fs.readdirSync;
    let looks = 0;
    const spy = vi
      .spyOn(nodeFs, "readdirSync")
      .mockImplementation(((...args: Parameters<typeof list>) =>
        args[0] === queue && looks++ === 0
          ? []
          : list(...args)) as typeof list);
    syncBuiltinESMExports();
    cleanups.push(() => {
      spy.mockRestore();
      syncBuiltinESMExports();
    });
    const b = ask(repo, B);
    await pause(300);
    expect(looks).toBeGreaterThan(1);
    expect(b.got).toBe(false);
    expect(checksAwaited(repo, B)).toBe(`${A} (pid ${held.pid} is gone)`);
    b.stop();
  });

  it("passes over one that died in the queue at once", async () => {
    const repo = records();
    const end = await ask(repo, A).turn;
    const waiting = child(repo, "hold", B);
    await vi.waitFor(() => expect(checksAwaited(repo, B)).toBe(A), 5000);
    const c = ask(repo, C);
    waiting.kill("SIGKILL");
    await exit(waiting);
    silence(repo);
    end();
    const at = Date.now();
    (await c.turn)();
    expect(Date.now() - at).toBeLessThan(2000);
  });

  it("counts whoever runs behind the one that asks, when the number went down", async () => {
    const repo = records();
    const end = await ask(repo, A).turn;
    const behind = child(repo, "hold", B);
    await vi.waitFor(() => expect(checksAwaited(repo, B)).toBe(A), 5000);
    behind.kill("SIGSTOP");
    const c = ask(repo, C);
    atOnce(repo, "2");
    await pause(300);
    end();
    const endC = await c.turn;
    atOnce(repo, "1");
    let got = false;
    const turn = holds(behind).then(() => {
      got = true;
    });
    behind.kill("SIGCONT");
    await pause(700);
    expect(got).toBe(false);
    expect(checksAwaited(repo, B)).toBe(C);
    endC();
    await turn;
  });

  it("is kept while what ran in it cannot be ended, and comes free once it is gone", async () => {
    const repo = records();
    const release = await ask(repo, A).turn;
    const scope = new ExecutionScope();
    let gone = false;
    const drain = vi.fn(async () => {
      if (!gone) throw new ManualRecovery("child process group 7 still exists");
    });
    scope.registerChild({ kill: () => {}, drain });
    await expect(endTurn(scope, release)).rejects.toThrow("still exists");
    const [a, b] = [ask(repo, A), ask(repo, B)];
    await pause(600);
    expect(drain.mock.calls.length).toBeGreaterThan(1);
    expect([a.got, b.got]).toEqual([false, false]);
    expect(checksAwaited(repo, B)).toBe(A);
    expect(checksAwaited(repo, A)).toBe(
      "an earlier run of its own that has not ended",
    );
    gone = true;
    (await a.turn)();
    (await b.turn)();
    // A group that is gone is not asked for again: its pid may be another's.
    const calls = drain.mock.calls.length;
    await scope.drain();
    expect(drain).toHaveBeenCalledTimes(calls);
  });

  it("stays with a holder that lives and does not answer, whom a higher number gets past", async () => {
    const repo = records();
    const held = await holder(repo, A);
    held.kill("SIGSTOP");
    silence(repo);
    const b = ask(repo, B);
    await pause(300);
    expect(b.got).toBe(false);
    expect(checksAwaited(repo, B)).toBe(
      `${A} (pid ${held.pid} does not answer)`,
    );
    atOnce(repo, "2");
    (await b.turn)();
  });
});

it("loses no setting that another process writes at the same time", async () => {
  const repo = records();
  const both = ["a", "b"].map((who) =>
    exit(child(repo, "config", who, "orca")),
  );
  expect(await Promise.all(both)).toEqual([0, 0]);
  const directory = configDirectory(repo);
  const stored = storedSettings(repo.root, { file: "orca", directory });
  expect(Object.keys(stored)).toHaveLength(40);
  expect(fs.readdirSync(directory)).toEqual(["orca.json"]);
});

/** Builds `<name>.txt` for each objective, and calls `at` for every stage. */
const builder =
  (at: (request: StageScriptRequest) => unknown = () => {}): StageScript =>
  async <T extends TSchema>(request: StageScriptRequest<T>) => {
    await at(request);
    const change = {
      ...{ message: "feat: a", summary: "Wrote it", status: "done" },
      ...{ declines: [], questions: [], readings: [] },
    };
    if (request.stage === "implement")
      fs.writeFileSync(path.join(String(request.options.cwd), "a.txt"), "a\n");
    const answers: Record<string, unknown> = {
      implement: change,
      repair: change,
      "code-review": { findings: [] },
      verify: {
        coverage: [{ briefId: "R1", met: true, evidence: "a.txt" }],
        differences: [],
        conflicts: [],
        blockers: [],
      },
    };
    return answers[request.stage] as never;
  };
/** A repository whose phase check is `run`, and an objective of it per title. */
async function building(run: string, timeout: number, ...titles: string[]) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const { repo } = f;
  fs.mkdirSync(path.dirname(checksFile(repo.root)), { recursive: true });
  fs.writeFileSync(
    checksFile(repo.root),
    JSON.stringify({
      provenance: { derivedAt: "2026-11-06T12:00:00.000Z", sources: {} },
      checks: [{ id: "suite", run, timeout, gate: "phase" }],
    }),
  );
  const keys: string[] = [];
  for (const idea of titles) {
    const { key } = await createObjectiveWorktree(exec, repo, {
      ...{ idea, base: "main", cwd: f.bare.main },
    });
    updateObjective(repo, key, {
      outcome: "a.txt exists",
      requirements: [{ id: "R1", text: "Deliver a.txt" }],
      constraints: [{ id: "C1", text: "Nothing else" }],
    });
    const plan = {
      ...draft([phase(1)]),
      ...{ direction: [], finalAcceptance: [] },
    };
    const ls = { id: "final", command: "ls", args: ["a.txt"], timeout: 5000 };
    installPlan(
      repo,
      key,
      saveProposal(repo, key, { ...plan, finalAcceptance: [ls] }).number,
    );
    keys.push(key);
  }
  const executor = (agent: StageScript) =>
    new LoopExecutor(f.pi, {
      agent: scriptRunner(agent),
      preflight: async () => {},
    });
  const journal = (key: string) =>
    events(latestAttempt(repo, key, "P1") as string);
  return { ...f, keys, executor, journal };
}

// Each case builds with real git; the 5s default is too tight under load.
describe("builds", { timeout: 30_000 }, () => {
  /** Runs its loops at once over a suite that fails when two of it overlap. */
  async function together(limit: string) {
    const f = await building(
      'root=$(dirname "$(git rev-parse --git-common-dir)"); mkdir "$root/busy" || exit 1; sleep 0.6; rmdir "$root/busy"',
      ...([10, "First thing", "Second thing"] as const),
    );
    atOnce(f.repo, limit);
    let ready = 0;
    let repairs = 0;
    // Both have built before either is checked.
    const agent = builder(async ({ stage }) => {
      if (stage === "implement") {
        ready++;
        await vi.waitFor(() => expect(ready).toBe(2), { timeout: 20_000 });
      }
      if (stage === "repair") {
        repairs++;
        throw new Error("Nothing is broken");
      }
    });
    const outcomes = await Promise.all(
      f.keys.map(async (key) => {
        const loop = await f.executor(agent).start(f.ctx, f.repo, key);
        return (await loop.done).reason;
      }),
    );
    return { outcomes, repairs };
  }

  it("both finish without a failed check, though their suites cannot run together", async () => {
    const { outcomes, repairs } = await together("1");
    expect(repairs).toBe(0);
    expect(outcomes).toEqual([
      "Every phase is done and final acceptance passed",
      "Every phase is done and final acceptance passed",
    ]);
  });

  it("are sent to repair what is not broken when both may check at once", async () => {
    const { outcomes, repairs } = await together("2");
    expect(repairs).toBeGreaterThan(0);
    expect(outcomes.join()).toContain("Nothing is broken");
  });

  it("wait for the slot at no cost, say so, and stop at once", async () => {
    const f = await building("sleep 0.1", 1, "First thing", "Second thing");
    const [key, other] = f.keys as [string, string];
    const statuses: string[] = [];
    f.ctx.ui.setStatus = (_key, text) => {
      if (text) statuses.push(text);
    };
    const end = await takeCheckSlot(
      f.repo,
      other,
      new AbortController().signal,
    );
    const before = objectiveSignature(f.repo);
    const start = () => f.executor(builder()).start(f.ctx, f.repo, key);
    const waits = () =>
      vi.waitFor(
        () => expect(buildOf(f.repo, key)?.waitsFor).toBe("Second thing"),
        { timeout: 10_000 },
      );
    // Stopped in the queue more often than an attempt may fail, and never resumed.
    for (let i = 0; i < 3; i++) {
      const loop = await start();
      await waits();
      const at = Date.now();
      loop.stop("now");
      expect((await loop.done).reason).toContain("Stopped");
      expect(Date.now() - at).toBeLessThan(2000);
      expect(checksAwaited(f.repo, key)).toBeUndefined();
    }
    const loop = await start();
    await waits();
    const build = buildOf(f.repo, key);
    expect(build && buildLabel(build)).toBe(
      "P1/1, waits for the checks of Second thing",
    );
    const standing = standingOf({ build });
    expect(standing.rank).toBe(1);
    expect(standingText(standing)).toBe(
      "building P1/1, waits for the checks of Second thing",
    );
    expect(await liveDigest(exec, f.repo, key)).toContain(
      "Executor: loop · running · waits for the checks of Second thing",
    );
    expect(objectiveSignature(f.repo)).not.toBe(before);
    // Longer than the check may take.
    await pause(1200);
    expect(statuses.at(-1)).toContain(
      "orca P1/1, waits for the checks of Second thing",
    );
    end();
    expect((await loop.done).reason).toContain("final acceptance passed");
    expect(loadPlan(f.repo, key)?.phases[0]?.state).toBe("done");
    const types = f.journal(key).map((entry) => entry.type);
    expect(types).not.toContain("step-retry");
    expect(types.filter((type) => type === "checks-wait")).toHaveLength(4);
    expect(types.filter((type) => type === "checks-turn")).toHaveLength(1);
  });

  it.each(["file", "configuration"])(
    "commit in their turn when a pre-commit hook may run the suite: a %s",
    async (kind) => {
      const f = await building("true", 5, "First thing", "Second thing");
      const [key, other] = f.keys as [string, string];
      const hook = path.join(f.bare.commonDir, "hooks", "pre-commit");
      if (kind === "file") {
        fs.mkdirSync(path.dirname(hook), { recursive: true });
        fs.writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      } else
        for (const [name, value] of [
          ["event", "pre-commit"],
          ["command", "true"],
        ] as const)
          await exec.exec("git", ["config", `hook.Suite.${name}`, value], {
            cwd: f.bare.main,
          });
      let end = () => {};
      const agent = builder(async ({ stage }) => {
        if (stage === "code-review")
          end = await takeCheckSlot(
            f.repo,
            other,
            new AbortController().signal,
          );
      });
      const loop = await f.executor(agent).start(f.ctx, f.repo, key);
      await vi.waitFor(
        () => expect(buildOf(f.repo, key)?.waitsFor).toBe("Second thing"),
        { timeout: 10_000 },
      );
      // It is the commit that waits, not the final acceptance after it.
      expect(f.journal(key).map(({ type }) => type)).not.toContain("committed");
      end();
      expect((await loop.done).reason).toContain("final acceptance passed");
    },
  );

  it("leave no scratch worktree of a baseline comparison stopped in the queue", async () => {
    const f = await building("false", 5, "First thing", "Second thing");
    const [key, other] = f.keys as [string, string];
    const end = await ask(f.repo, other).turn;
    const directory = path.join(f.repo.storage, "attempt");
    fs.mkdirSync(directory);
    const stop = new AbortController();
    const wf = {
      scope: new ExecutionScope(stop.signal),
      signal: stop.signal,
      exec,
      host: { ctx: f.ctx },
    } as unknown as ConstructorParameters<typeof Runtime>[0];
    const manifest = {
      ...{ id: "attempt", directory, repository: f.repo.commonDir },
      options: { models: {} },
    } as unknown as Manifest;
    const suite = { id: "suite", command: "false", args: [], timeout: 5000 };
    const failed = { id: "suite", ok: false, code: 1, killed: false };
    const compared = new Runtime(
      wf,
      manifest,
      scriptRunner(builder()),
      key,
    ).matchesBase(
      ...([f.repo, key, "main", suite] as const),
      { ...failed, detail: "", output: "" },
      "P1",
    );
    compared.catch(() => {});
    const scratch = async () =>
      (
        await exec.exec("git", ["worktree", "list"], { cwd: f.bare.main })
      ).stdout.includes("baseline-snapshot");
    await vi.waitFor(
      () => expect(checksAwaited(f.repo, key)).toBe("Second thing"),
      { timeout: 10_000 },
    );
    expect(await scratch()).toBe(true);
    stop.abort();
    await expect(compared).rejects.toThrow(/abort/i);
    expect(await scratch()).toBe(false);
    expect(fs.readdirSync(f.repo.root).join()).not.toContain("snapshot");
    end();
  });
});
