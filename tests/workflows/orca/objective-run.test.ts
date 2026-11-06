import * as fs from "node:fs";
import * as path from "node:path";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import { checksFile } from "../../../src/workflows/orca/checks.ts";
import type { Finding } from "../../../src/workflows/orca/contracts.ts";
import { OrcaController } from "../../../src/workflows/orca/controller.ts";
import { LoopExecutor } from "../../../src/workflows/orca/loop.ts";
import type { Phase } from "../../../src/workflows/orca/objective.ts";
import {
  type ActiveObjectiveRun,
  interruptedRun,
  parseRun,
  RunExecutor,
  runManifest,
  runScope,
} from "../../../src/workflows/orca/objective-run.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  executorLock,
  installPlan,
  journalEvents,
  loadDecisions,
  loadPlan,
  loadRecords,
  loadReport,
  saveDecision,
  saveProposal,
  updateObjective,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import { objectiveView } from "../../../src/workflows/orca/objective-view.ts";
import {
  runSnapshot,
  snapshotSpec,
} from "../../../src/workflows/orca/run-snapshot.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import {
  digest,
  events,
  type Manifest,
} from "../../../src/workflows/orca/store.ts";
import { exec, git } from "../../core/worktree/fixture.ts";
import { contextOf, fixture, options } from "./fixture.ts";
import {
  decision,
  draft,
  installed,
  objective,
  phase,
} from "./objective-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const escalated = (
  id = "F1",
): Finding & { fixLocation: "spec-interfaces" } => ({
  id,
  severity: "high",
  location: "b.txt:1",
  rationale: "The interface is wrong",
  disposition: "open",
  evidence: "b.txt disagrees with the plan's interface",
  fixLocation: "spec-interfaces",
});

interface Script {
  /** The review's findings for `item`'s `round`-th review (from 0). */
  review?: (item: string, round: number) => Finding[];
  /** A phase's planner blockers. */
  blockers?: (item: string) => string[];
  /** Requirement ids the verifier says are unmet. */
  unmet?: string[];
  /** Runs first; a defined result answers the request. */
  hook?: (
    request: AgentRequest,
    context: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
}
function scripted(script: Script = {}) {
  const reviews = new Map<string, number>();
  const mock = vi.fn<StageRunner>(
    async <T extends TSchema>(request: AgentRequest<T>) => {
      const context = contextOf(request);
      const override = await script.hook?.(request, context);
      if (override !== undefined) return override as Static<T>;
      if (String(context.instruction ?? "").startsWith("Startup probe"))
        return { ok: true } as Static<T>;
      const item = context.item as
        | { id: string; title: string; files: string[] }
        | undefined;
      const cwd = request.options.cwd as string;
      switch (request.stage) {
        case "plan":
          return {
            steps: ["Write the file"],
            interfaces: [],
            checks: ["test -f"],
            blockers: script.blockers?.(item?.id ?? "") ?? [],
          } as Static<T>;
        case "reconcile":
          return { clean: true, issues: [] } as Static<T>;
        case "implement":
        case "repair": {
          for (const file of item?.files ?? [])
            fs.writeFileSync(path.join(cwd, file), `${item?.id}\n`);
          return {
            message: `feat: ${item?.title}`,
            summary: "Wrote it",
            blockers: [],
            ...(request.stage === "repair" ? { declines: [] } : {}),
          } as Static<T>;
        }
        case "review": {
          const id = item?.id ?? "";
          const round = reviews.get(id) ?? 0;
          reviews.set(id, round + 1);
          return {
            findings: script.review?.(id, round) ?? [],
          } as Static<T>;
        }
        case "verify":
          return {
            coverage: ["R1", "R2"].map((id) => ({
              briefId: id,
              met: !script.unmet?.includes(id),
              evidence: id,
            })),
            blockers: [],
          } as Static<T>;
        default:
          throw new Error(`Unexpected stage ${request.stage}`);
      }
    },
  );
  const calls = (stage: string, id?: string) =>
    mock.mock.calls
      .map(([request]) => request)
      .filter(
        (request) =>
          request.stage === stage &&
          !String(contextOf(request).instruction ?? "").startsWith(
            "Startup probe",
          ) &&
          (id === undefined || contextOf(request).item?.id === id),
      );
  return { agent: mock as unknown as StageRunner, calls };
}

const CHECKS = {
  provenance: { derivedAt: "2026-11-06T12:00:00.000Z", sources: {} },
  checks: [
    { id: "lint", run: "test -d .", timeout: 60, gate: "phase" },
    { id: "e2e", run: "true", timeout: 60, gate: "final" },
  ],
};

async function setup(
  agent: StageRunner,
  setupOptions: { phases?: Phase[]; checks?: boolean } = {},
) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const created = await createObjectiveWorktree(exec, f.repo, {
    idea: "Two files",
    base: "main",
    cwd: f.bare.main,
  });
  const key = created.key;
  updateObjective(f.repo, key, {
    outcome: "Deliver two independent files",
    requirements: [
      { id: "R1", text: "Deliver a.txt" },
      { id: "R2", text: "Deliver b.txt" },
    ],
    constraints: [{ id: "C1", text: "Write nothing outside a.txt and b.txt" }],
  });
  saveDecision(f.repo, key, {
    question: "Which line ending?",
    state: "decided",
    source: "discussion",
    options: ["LF", "CRLF"],
    decision: "LF",
  });
  const proposal = saveProposal(
    f.repo,
    key,
    draft(setupOptions.phases ?? [phase(1), phase(2)]),
  );
  installPlan(f.repo, key, proposal.number);
  if (setupOptions.checks !== false) {
    fs.mkdirSync(path.dirname(checksFile(f.repo.root)), { recursive: true });
    fs.writeFileSync(checksFile(f.repo.root), JSON.stringify(CHECKS));
  }
  const approve = vi.fn(async () => true);
  const executor = () => {
    const controller = new OrcaController(f.pi, {
      agent,
      preflight: async () => {},
    });
    return new RunExecutor(f.pi, {
      controller,
      preflight: async () => {},
      approve,
    });
  };
  const runs = executor();
  const worktree = created.worktree;
  const tip = () => git(worktree, "rev-parse", "HEAD");
  const state = (id: string) =>
    loadPlan(f.repo, key)?.phases.find((p) => p.id === id);
  const branches = () =>
    git(f.bare.commonDir, "branch", "--list", "feature/two-files-*")
      .split("\n")
      .map((line) => line.replace(/^[*+ ]+/, "").trim())
      .filter(Boolean);
  const leftovers = () =>
    fs
      .readdirSync(f.repo.root)
      .filter((name) => name.startsWith("orca-two-files-"));
  const notices = () =>
    f.pi.appendEntry.mock.calls.map(([, data]) =>
      String((data as { text?: string }).text ?? JSON.stringify(data)),
    );
  return {
    ...f,
    key,
    worktree,
    runs,
    executor,
    approve,
    tip,
    state,
    branches,
    leftovers,
    notices,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;
async function run(s: Setup, phases: string[] = [], runs = s.runs) {
  const active = await runs.start(s.ctx, s.repo, s.key, { phases });
  if (!active) throw new Error("declined");
  return { active, outcome: await active.done };
}
const manifestOf = (s: Setup, n = 1): Manifest =>
  JSON.parse(
    fs.readFileSync(
      path.join(s.repo.storage, "runs", `${s.key}-R${n}`, "manifest.json"),
      "utf8",
    ),
  );

describe("run scope", () => {
  const records = (phases: Phase[]) => ({
    objective: objective(),
    decisions: [decision()],
    plan: installed(phases),
  });
  it("parses phase ids", () => {
    expect(parseRun([])).toEqual([]);
    expect(parseRun(["P1", "P3"])).toEqual(["P1", "P3"]);
    expect(() => parseRun(["3"])).toThrow("not a phase id");
    expect(() => parseRun(["P1", "P1"])).toThrow("named twice");
  });
  it("takes every pending phase that can run, in plan order, without names", () => {
    expect(
      runScope(
        records([
          phase(1, { state: "done", commit: "c".repeat(40) }),
          phase(2, { dependencies: ["P1"] }),
          phase(3, { dependencies: ["P2"] }),
        ]),
      ),
    ).toEqual({ phases: ["P2", "P3"] });
    // A pending phase waiting on a blocked one is left out.
    expect(
      runScope(
        records([
          phase(1, { state: "blocked", blockedOn: "D1" }),
          phase(2, { dependencies: ["P1"] }),
          phase(3),
        ]),
      ),
    ).toEqual({ phases: ["P3"] });
  });
  it("takes named phases whose dependencies are done or named, and refuses the rest", () => {
    const plan = records([
      phase(1),
      phase(2, { dependencies: ["P1"] }),
      phase(3, { state: "done", commit: "c".repeat(40) }),
    ]);
    expect(runScope(plan, ["P2", "P1"])).toEqual({ phases: ["P1", "P2"] });
    expect(runScope(plan, ["P2"])).toEqual({
      refusal: "P2 depends on P1, which is neither done nor included",
    });
    expect(runScope(plan, ["P3"])).toEqual({ refusal: "P3 is already done" });
    expect(runScope(plan, ["P9"])).toEqual({
      refusal: "No phase P9 in the plan",
    });
  });
  it("refuses an active phase, an open decision, no plan and nothing to run", () => {
    expect(
      runScope(
        records([phase(1, { state: "active", executor: { kind: "loop" } })]),
      ),
    ).toMatchObject({ refusal: expect.stringMatching(/under the loop/) });
    expect(
      runScope({
        ...records([phase(1)]),
        decisions: [decision({ state: "open", decision: undefined })],
      }),
    ).toMatchObject({ refusal: expect.stringMatching(/D1 is open/) });
    expect(runScope({ ...records([phase(1)]), plan: undefined })).toMatchObject(
      { refusal: expect.stringMatching(/No plan is installed/) },
    );
    expect(
      runScope(records([phase(1, { state: "done", commit: "c".repeat(40) })])),
    ).toEqual({ refusal: "Every phase is done; nothing to run" });
    expect(
      runScope(
        records([
          phase(1, { state: "blocked", blockedOn: "D1" }),
          phase(2, { dependencies: ["P1"] }),
        ]),
      ),
    ).toEqual({
      refusal: "No pending phase can run: P2 waits on P1, blocked on D1",
    });
  });
  it("names the run an active phase belongs to", () => {
    expect(interruptedRun(installed([phase(1)]))).toBeUndefined();
    expect(
      interruptedRun(
        installed([
          phase(1, { state: "active", executor: { kind: "run", run: "x-R1" } }),
        ]),
      ),
    ).toBe("x-R1");
  });
});

describe("the frozen snapshot", () => {
  it("freezes the objective, cited decisions, the plan's shared entries, the chosen phases and the checks with their digest", async () => {
    const { agent } = scripted();
    const s = await setup(agent, {
      phases: [phase(1), phase(2), phase(3, { dependencies: ["P1"] })],
    });
    const records = loadRecords(s.repo, s.key);
    const checks = CHECKS as Parameters<typeof runManifest>[3];
    const manifest = runManifest(
      s.repo,
      records,
      ["P1", "P3"],
      checks,
      options(),
      s.tip(),
      1,
    );
    expect(manifest.objective).toMatchObject({
      key: s.key,
      run: "R1",
      branch: "feature/two-files",
    });
    expect(manifest.targetRef).toBe("refs/heads/feature/two-files-R1");
    const snapshot = runSnapshot(manifest);
    expect(snapshot?.phases.map((p) => p.id)).toEqual(["P1", "P3"]);
    // Only P3 cites D1.
    expect(snapshot?.decisions.map((d) => d.id)).toEqual(["D1"]);
    expect(snapshot?.checksDigest).toBe(digest(checks));
    expect(snapshot?.completes).toBe(false);
    expect(snapshot?.plan.finalAcceptance).toEqual(
      records.plan?.finalAcceptance,
    );
    const spec = snapshotSpec(snapshot as NonNullable<typeof snapshot>);
    expect(spec.items.map((i) => [i.id, i.dependencies])).toEqual([
      ["P1", []],
      ["P3", ["P1"]],
    ]);
    // Editing the frozen checks breaks the snapshot's identity.
    const tampered = structuredClone(manifest);
    const frozen = tampered.objective as { snapshot: unknown };
    (frozen.snapshot as { checks: { checks: unknown[] } }).checks.checks.pop();
    expect(() => runSnapshot(tampered)).toThrow("digest");
  });
});

describe("RunExecutor", () => {
  it("builds every pending phase, fast-forwards the objective branch, runs final acceptance and cleans up", async () => {
    const { agent, calls } = scripted({
      hook: (request) => {
        // A mid-run edit of checks.json never reaches the running run.
        if (request.stage === "implement")
          fs.writeFileSync(
            checksFile(path.dirname(request.options.cwd as string)),
            JSON.stringify({ ...CHECKS, checks: [CHECKS.checks[0]] }),
          );
        return undefined;
      },
    });
    const s = await setup(agent);
    const base = s.tip();
    const { active, outcome } = await run(s);
    expect(active).toMatchObject({ run: "R1", phases: ["P1", "P2"] });
    expect(s.approve).toHaveBeenCalledTimes(1);
    expect(s.approve.mock.calls[0]).toEqual([
      s.ctx,
      "Run P1, P2 of Two files?",
      expect.stringContaining("2 at a time, merged into feature/two-files-R1"),
    ]);
    expect(outcome.level).toBe("success");
    expect(outcome.drained).toMatchObject({
      from: base,
      done: ["P1", "P2"],
      blocked: [],
      pending: [],
      accepted: true,
    });
    // No spec stage: the planning gate did it.
    expect(calls("spec")).toHaveLength(0);
    expect(contextOf(calls("plan", "P1")[0]).spec.items).toHaveLength(2);
    // The objective worktree holds both phases' merge commits.
    expect(s.tip()).toBe(outcome.drained?.to);
    for (const id of ["P1", "P2"]) {
      const done = s.state(id);
      expect(done).toMatchObject({
        state: "done",
        executor: { kind: "run", run: `${s.key}-R1` },
      });
      expect(
        (
          await exec.exec(
            "git",
            ["merge-base", "--is-ancestor", done?.commit ?? "", s.tip()],
            { cwd: s.worktree },
          )
        ).code,
      ).toBe(0);
    }
    expect(fs.readFileSync(path.join(s.worktree, "a.txt"), "utf8")).toBe(
      "P1\n",
    );
    expect(git(s.worktree, "status", "--porcelain")).toBe("");
    // The frozen checks gated the run: lint and e2e both, as they read at launch.
    const manifest = manifestOf(s);
    expect(manifest.options.finalChecks.map((c) => c.id)).toEqual(["e2e"]);
    // Worktrees, item branches and the integration branch are gone.
    expect(s.leftovers()).toEqual([]);
    expect(s.branches()).toEqual([]);
    const journal = journalEvents(s.repo, s.key);
    expect(journal.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        "executor-started",
        "fast-forwarded",
        "final-acceptance",
        "executor-stopped",
      ]),
    );
    expect(journal.find((e) => e.type === "final-acceptance")?.data).toEqual({
      commit: s.tip(),
      passed: true,
    });
    const report = loadReport(s.repo, s.key);
    expect(report.deliverable).toEqual({ state: "verified" });
    expect(report.phases.map((p) => [p.id, p.executor, p.rounds])).toEqual([
      ["P1", { kind: "run", run: `${s.key}-R1` }, 1],
      ["P2", { kind: "run", run: `${s.key}-R1` }, 1],
    ]);
    expect(
      events(manifest.directory).some((e) => e.type === "objective-drained"),
    ).toBe(true);
    // The o view lists the drained run, every phase done in the objective
    // worktree, and no executor.
    const shown = await objectiveView(exec, s.repo, s.key);
    expect(shown.runs).toEqual([
      { run: "R1", id: `${s.key}-R1`, status: "drained" },
    ]);
    expect(shown.executor).toBeUndefined();
    expect(shown.phases.map((p) => [p.id, p.mark, p.worktree])).toEqual([
      ["P1", `✓ done ${s.state("P1")?.commit?.slice(0, 7)}`, s.worktree],
      ["P2", `✓ done ${s.state("P2")?.commit?.slice(0, 7)}`, s.worktree],
    ]);
    // Each phase done, then the fast-forward, then the run's summary.
    const tip = s.tip();
    expect(s.notices().slice(-4)).toEqual([
      `P1 done · ${s.state("P1")?.commit?.slice(0, 12)} · Create a`,
      `P2 done · ${s.state("P2")?.commit?.slice(0, 12)} · Create b`,
      `feature/two-files fast-forwarded · ${base.slice(0, 12)}..${tip.slice(0, 12)} · run R1`,
      expect.stringMatching(/^Run R1 ended[\s\S]*P1 done · P2 done/),
    ]);
    // The lock is free again: the loop may start.
    const lock = acquireOwnership(executorLock(s.repo, s.key));
    lock.release();
  });

  it("plans a wave once its dependencies are in the integration branch, and reconciles only waves of two or more", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent, {
      phases: [phase(1), phase(2, { dependencies: ["P1"] }), phase(3)],
    });
    const { outcome } = await run(s);
    expect(outcome.drained?.done).toEqual(["P1", "P2", "P3"]);
    // P1 and P3 share a wave and are reconciled; P2 plans alone.
    const reconciled = calls("reconcile");
    expect(reconciled).toHaveLength(1);
    expect(
      contextOf(reconciled[0]).plans.map((p: { id: string }) => p.id),
    ).toEqual(["P1", "P3"]);
    const p1 = s.state("P1")?.commit ?? "";
    const p2Tip = contextOf(calls("plan", "P2")[0]).tip;
    expect(
      (
        await exec.exec("git", ["merge-base", "--is-ancestor", p1, p2Tip], {
          cwd: s.worktree,
        })
      ).code,
    ).toBe(0);
    // P2's item depends on P1 within the run.
    expect(contextOf(calls("plan", "P2")[0]).item.dependencies).toEqual(["P1"]);
  });

  it("builds only the named phases, against the done ones", async () => {
    const { agent, calls } = scripted();
    const s = await setup(agent, {
      phases: [phase(1), phase(2, { dependencies: ["P1"] }), phase(3)],
    });
    await run(s, ["P1"]);
    expect(s.state("P1")?.state).toBe("done");
    expect(s.state("P3")?.state).toBe("pending");
    // Not every phase is done: final acceptance waits.
    expect(calls("verify")).toHaveLength(0);
    // The next run takes P2 alone, its dependency already done.
    const { active, outcome } = await run(s, ["P2"]);
    expect(active.run).toBe("R2");
    expect(contextOf(calls("plan", "P2")[0]).item.dependencies).toEqual([]);
    expect(outcome.drained?.done).toEqual(["P2"]);
    expect(s.branches()).toEqual([]);
  });

  it("lands what was delivered and blocks an unresolvable phase on a new open decision; its dependents go back to pending", async () => {
    const { agent } = scripted({
      review: (item) => (item === "P2" ? [escalated()] : []),
    });
    const s = await setup(agent, {
      phases: [phase(1), phase(2), phase(3, { dependencies: ["P2"] })],
    });
    const base = s.tip();
    const { outcome } = await run(s);
    expect(outcome.level).toBe("warning");
    expect(outcome.drained).toMatchObject({
      done: ["P1"],
      blocked: [{ id: "P2", decision: "D2" }],
      pending: ["P3"],
    });
    expect(s.tip()).not.toBe(base);
    expect(s.state("P1")?.state).toBe("done");
    expect(s.state("P2")).toMatchObject({ state: "blocked", blockedOn: "D2" });
    expect(s.state("P3")?.state).toBe("pending");
    expect(s.notices()).toContainEqual(
      expect.stringMatching(
        /^P2 blocked on D2 · Create b\nP2 is blocked: Contract amendment/,
      ),
    );
    const d2 = loadDecisions(s.repo, s.key).find((d) => d.id === "D2");
    expect(d2).toMatchObject({
      state: "open",
      source: `P2 run R1 (blocker)`,
      question: expect.stringContaining("P2 is blocked: Contract amendment"),
    });
    // No final acceptance over a partial objective; the deliverable stands.
    expect(
      journalEvents(s.repo, s.key).some((e) => e.type === "final-acceptance"),
    ).toBe(false);
    expect(loadReport(s.repo, s.key).deliverable).toEqual({
      state: "verified",
    });
    expect(
      loadReport(s.repo, s.key).phases.find((p) => p.id === "P2"),
    ).toMatchObject({ decisions: ["D2"] });
    expect(s.leftovers()).toEqual([]);
    expect(s.branches()).toEqual([]);
  });

  it("blocks a phase whose planner still reports blockers after the replan, once independent work is done", async () => {
    const { agent, calls } = scripted({
      blockers: (item) => (item === "P2" ? ["Which format?"] : []),
    });
    const s = await setup(agent, {
      phases: [phase(1), phase(2, { dependencies: ["P1"] })],
    });
    const { outcome } = await run(s);
    expect(calls("plan", "P2")).toHaveLength(2);
    expect(outcome.drained).toMatchObject({
      done: ["P1"],
      blocked: [{ id: "P2", decision: "D2" }],
    });
    expect(
      loadDecisions(s.repo, s.key).find((d) => d.id === "D2")?.question,
    ).toContain("Which format?");
    expect(calls("implement", "P2")).toHaveLength(0);
  });

  it("stops now at the next checkpoint, then drains what was delivered", async () => {
    let active: ActiveObjectiveRun | undefined;
    let stopped = false;
    const { agent } = scripted({
      hook: (request, context) => {
        const item = context.item as { id: string } | undefined;
        if (request.stage === "review" && item?.id === "P2" && !stopped) {
          stopped = true;
          active?.stop("now");
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent, {
      phases: [phase(1), phase(2, { dependencies: ["P1"] })],
    });
    active = await s.runs.start(s.ctx, s.repo, s.key);
    const outcome = await active?.done;
    expect(active?.stopping()).toBe("now");
    expect(outcome?.drained).toMatchObject({ done: ["P1"], pending: ["P2"] });
    expect(s.state("P1")?.state).toBe("done");
    expect(s.state("P2")?.state).toBe("pending");
    expect(git(s.worktree, "log", "--format=%s", "-1")).toMatch(/Merge|P1|a/);
    expect(fs.existsSync(path.join(s.worktree, "a.txt"))).toBe(true);
    expect(fs.existsSync(path.join(s.worktree, "b.txt"))).toBe(false);
    expect(s.leftovers()).toEqual([]);
    expect(s.branches()).toEqual([]);
  });

  it("stops after the phases in flight: nothing new starts, then it drains", async () => {
    let active: ActiveObjectiveRun | undefined;
    const { agent, calls } = scripted({
      hook: (request, context) => {
        const item = context.item as { id: string } | undefined;
        if (request.stage === "implement" && item?.id === "P1")
          active?.stop("after");
        return undefined;
      },
    });
    const s = await setup(agent, {
      phases: [phase(1), phase(2, { dependencies: ["P1"] })],
    });
    active = await s.runs.start(s.ctx, s.repo, s.key);
    const outcome = await active?.done;
    expect(outcome?.drained).toMatchObject({ done: ["P1"], pending: ["P2"] });
    expect(calls("plan", "P2")).toHaveLength(0);
    expect(s.state("P2")?.state).toBe("pending");
    expect(s.leftovers()).toEqual([]);
  });

  it("makes the deliverable unverified when final acceptance fails, and still lands it", async () => {
    const { agent } = scripted({ unmet: ["R2"] });
    const s = await setup(agent);
    const base = s.tip();
    const { outcome } = await run(s);
    expect(outcome.drained).toMatchObject({
      done: ["P1", "P2"],
      accepted: false,
    });
    expect(s.tip()).not.toBe(base);
    expect(s.state("P2")?.state).toBe("done");
    expect(loadReport(s.repo, s.key).deliverable).toMatchObject({
      state: "unverified",
      phase: "P2",
      commit: s.tip(),
      why: expect.stringContaining("R2 unmet"),
    });
    expect(
      journalEvents(s.repo, s.key).find((e) => e.type === "final-acceptance")
        ?.data,
    ).toEqual({ commit: s.tip(), passed: false });
    expect(s.leftovers()).toEqual([]);
    expect(s.branches()).toEqual([]);
  });

  it("resumes a run the session stopped with, and drains it to the fast-forward", async () => {
    let first: RunExecutor | undefined;
    let shut = false;
    const { agent, calls } = scripted({
      hook: (request, context) => {
        const item = context.item as { id: string } | undefined;
        if (request.stage === "implement" && item?.id === "P2" && !shut) {
          shut = true;
          void first?.stopAll();
          throw new Error("killed");
        }
        return undefined;
      },
    });
    const s = await setup(agent, {
      phases: [phase(1), phase(2, { dependencies: ["P1"] })],
    });
    first = s.runs;
    const base = s.tip();
    const { outcome } = await run(s);
    expect(outcome.drained).toBeUndefined();
    expect(outcome.reason).toMatch(/stay active and \/orca run resumes R1/);
    // Nothing landed; both phases stay with the run.
    expect(s.tip()).toBe(base);
    expect(interruptedRun(loadPlan(s.repo, s.key))).toBe(`${s.key}-R1`);
    expect(s.state("P1")?.state).toBe("active");
    // The o view shows the interrupted run: its phases, its agents, and the
    // phase worktree Enter switches to.
    const interrupted = await objectiveView(exec, s.repo, s.key);
    expect(interrupted.executor).toEqual({
      kind: "run",
      label: "run R1",
      running: false,
      agents: path.join(s.repo.storage, "runs", `${s.key}-R1`, "agents"),
    });
    expect(interrupted.state).toBe("active");
    const p2 = interrupted.phases.find((p) => p.id === "P2");
    expect(p2?.mark).toMatch(/^● interrupted( · review r\d)? · run R1$/);
    expect(p2?.worktree).toBe(path.join(s.repo.root, "orca-two-files-P2"));
    expect(interrupted.runs).toEqual([
      {
        run: "R1",
        id: `${s.key}-R1`,
        status: expect.not.stringMatching(/drained/),
      },
    ]);
    // Named phases wait for the interrupted run.
    await expect(
      s.executor().start(s.ctx, s.repo, s.key, { phases: ["P2"] }),
    ).rejects.toThrow("resumes it first");
    // A new session's executor resumes the same run.
    const resumed = await run(s, [], s.executor());
    expect(resumed.active).toMatchObject({ resumed: true, run: "R1" });
    expect(resumed.outcome.drained?.done).toEqual(["P1", "P2"]);
    expect(calls("implement", "P1")).toHaveLength(1);
    expect(s.state("P2")?.state).toBe("done");
    expect(s.leftovers()).toEqual([]);
    expect(s.branches()).toEqual([]);
  });

  it("finishes an interrupted drain on the next start", async () => {
    let worktree: string | undefined;
    const { agent, calls } = scripted({
      hook: (request) => {
        // Someone edits the idle objective worktree while the run verifies.
        if (request.stage === "verify" && worktree)
          fs.writeFileSync(path.join(worktree, "scratch.txt"), "x\n");
        return undefined;
      },
    });
    const s = await setup(agent);
    worktree = s.worktree;
    const base = s.tip();
    const { outcome } = await run(s);
    expect(outcome.level).toBe("error");
    expect(outcome.reason).toMatch(/could not drain[\s\S]*uncommitted/);
    expect(s.tip()).toBe(base);
    expect(s.state("P1")?.state).toBe("active");
    worktree = undefined;
    fs.rmSync(path.join(s.worktree, "scratch.txt"));
    const resumed = await run(s, [], s.executor());
    expect(resumed.active.resumed).toBe(true);
    expect(resumed.outcome.drained).toMatchObject({
      done: ["P1", "P2"],
      accepted: true,
    });
    // The drain did not build again.
    expect(calls("implement")).toHaveLength(2);
    expect(calls("verify")).toHaveLength(1);
    expect(s.leftovers()).toEqual([]);
    expect(s.branches()).toEqual([]);
  });

  it("refuses without checks, with a dirty objective worktree, beside another executor, or when declined", async () => {
    const { agent } = scripted();
    const s = await setup(agent, { checks: false });
    await expect(s.runs.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "No .orca/checks.json",
    );
    fs.mkdirSync(path.dirname(checksFile(s.repo.root)), { recursive: true });
    fs.writeFileSync(checksFile(s.repo.root), JSON.stringify(CHECKS));
    fs.writeFileSync(path.join(s.worktree, "scratch.txt"), "x\n");
    await expect(s.runs.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "uncommitted changes",
    );
    fs.rmSync(path.join(s.worktree, "scratch.txt"));
    const lock = acquireOwnership(executorLock(s.repo, s.key));
    try {
      await expect(s.runs.start(s.ctx, s.repo, s.key)).rejects.toThrow(
        "Another executor is running Two files; one executor at a time",
      );
    } finally {
      lock.release();
    }
    s.approve.mockResolvedValueOnce(false);
    expect(await s.runs.start(s.ctx, s.repo, s.key)).toBeUndefined();
    expect(s.state("P1")?.state).toBe("pending");
    updatePhase(s.repo, s.key, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    await expect(s.runs.start(s.ctx, s.repo, s.key)).rejects.toThrow(
      "under the loop",
    );
    expect(s.branches()).toEqual([]);
  });

  it("excludes the loop while it runs: the two share the executor lock", async () => {
    let loopError: unknown;
    let loops: LoopExecutor | undefined;
    let s: Setup | undefined;
    const { agent } = scripted({
      hook: async (request) => {
        if (request.stage === "implement" && s && loops && !loopError)
          loopError = await loops.start(s.ctx, s.repo, s.key).then(
            () => "started",
            (error: unknown) => error,
          );
        return undefined;
      },
    });
    s = await setup(agent);
    loops = new LoopExecutor(s.pi, { agent, preflight: async () => {} });
    await run(s);
    expect(String(loopError)).toMatch(/one executor at a time/);
    expect(loops.active.size).toBe(0);
  });
});
