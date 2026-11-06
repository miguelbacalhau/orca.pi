import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  acquireOwnership,
  type Exec,
  type Ownership,
  OwnershipUnavailable,
} from "../../core/execution/api.ts";
import { confirm, pick } from "../../core/modal/api.ts";
import { errorMessage, type NoticeLevel } from "../../core/notice/api.ts";
import {
  provisionWarning,
  provisionWorktree,
} from "../../core/provision/api.ts";
import { integrationGit } from "../../core/worktree/api.ts";
import { type ChecksFile, readChecks } from "./checks.ts";
import { type RunOptions, stages, VERSION, validate } from "./contracts.ts";
import {
  type ActiveRun,
  type OrcaController,
  reportSchema,
} from "./controller.ts";
import { loopOptions, phaseReport } from "./loop.ts";
import { objectiveLines, orcaNotice } from "./notice.ts";
import {
  degrade,
  type Executor,
  type InstalledPlan,
  type Phase,
  recordPhase,
} from "./objective.ts";
import { objectiveBrief } from "./objective-spec.ts";
import {
  executorLock,
  journal,
  journalEvents,
  loadDecisions,
  loadRecords,
  loadReport,
  type ObjectiveRecords,
  saveDecision,
  saveReport,
  updatePhase,
} from "./objective-store.ts";
import { freezeSnapshot } from "./run-snapshot.ts";
import { validateModels } from "./runtime.ts";
import {
  briefDigest,
  event,
  events,
  launchDigestOf,
  lockPresent,
  type Manifest,
  manifestSchema,
  materialize,
  type Repository,
  readJson,
  runDir,
  terminalEvent,
} from "./store.ts";

/**
 * The run executor for objectives: the run controller over an objective's
 * pending phases, in parallel by dependency, each in its own worktree
 * `orca-<slug>-P<n>` on `feature/<slug>-P<n>`, published into the run's
 * integration branch `feature/<slug>-R<n>`. When the run drains,
 * `feature/<slug>` is fast-forwarded to the integration branch from inside
 * the objective worktree, the phases take their outcome (done, blocked on
 * an open decision, or pending again), and the run's worktrees and
 * branches are removed. The run holds the objective's executor lock
 * throughout, the one the loop takes, so the two exclude each other.
 */

/** How many phases a run builds at once: the run flow's launch default; `/orca config` has no row for it. */
export const RUN_CONCURRENCY = 2;

/** `/orca run [P<n>…]`'s words: phase ids, each once. */
export function parseRun(words: readonly string[]): string[] {
  const ids: string[] = [];
  for (const word of words) {
    if (!/^P[1-9][0-9]{0,8}$/.test(word))
      throw new Error(`${word} is not a phase id, such as P3`);
    if (ids.includes(word)) throw new Error(`${word} is named twice`);
    ids.push(word);
  }
  return ids;
}

/** The run whose phases are still active: interrupted, or running elsewhere. */
export function interruptedRun(
  plan: InstalledPlan | undefined,
): string | undefined {
  for (const phase of plan?.phases ?? [])
    if (phase.state === "active" && phase.executor?.kind === "run")
      return phase.executor.run;
  return undefined;
}

/**
 * The phases a new run builds, in plan order, or why it cannot start: an
 * archived objective, no plan, a phase the loop holds, an open decision no
 * blocked phase waits on, a named phase that is not pending or whose
 * dependency is neither done nor named, or nothing that can run. Without
 * names: every pending phase whose dependencies are done or run with it.
 */
export function runScope(
  records: Pick<ObjectiveRecords, "objective" | "decisions" | "plan">,
  named: readonly string[] = [],
): { phases: string[] } | { refusal: string } {
  const refuse = (refusal: string) => ({ refusal });
  const { objective, decisions, plan } = records;
  if (objective.archive)
    return refuse(`Objective ${objective.title} is archived`);
  if (!plan)
    return refuse(
      "No plan is installed: plan the objective first with /orca plan",
    );
  const active = plan.phases.filter((p) => p.state === "active");
  if (active.length)
    return refuse(
      `${active.map((p) => p.id).join(", ")} ${active.length === 1 ? "is" : "are"} active under ${active[0].executor?.kind === "loop" ? "the loop: resume it with /orca loop" : "another run"}; one executor at a time`,
    );
  const held = new Set(
    plan.phases.flatMap((p) =>
      p.state === "blocked" && p.blockedOn ? [p.blockedOn] : [],
    ),
  );
  const open = decisions.filter((d) => d.state === "open" && !held.has(d.id));
  if (open.length)
    return refuse(
      `${open.length === 1 ? "Decision" : "Decisions"} ${open.map((d) => d.id).join(", ")} ${open.length === 1 ? "is" : "are"} open: decide or defer ${open.length === 1 ? "it" : "them"} before building`,
    );
  const byId = new Map(plan.phases.map((p) => [p.id, p]));
  const done = (id: string) => byId.get(id)?.state === "done";
  if (named.length) {
    for (const id of named) {
      const phase = byId.get(id);
      if (!phase) return refuse(`No phase ${id} in the plan`);
      if (phase.state === "done") return refuse(`${id} is already done`);
      if (phase.state === "blocked")
        return refuse(`${id} is blocked on ${phase.blockedOn}`);
      const missing = phase.dependencies.find(
        (d) => !done(d) && !named.includes(d),
      );
      if (missing)
        return refuse(
          `${id} depends on ${missing}, which is neither done nor included`,
        );
    }
    return {
      phases: plan.phases.filter((p) => named.includes(p.id)).map((p) => p.id),
    };
  }
  const chosen = new Set<string>();
  // File order is a valid sequence: a dependency comes first.
  for (const phase of plan.phases)
    if (
      phase.state === "pending" &&
      phase.dependencies.every((d) => done(d) || chosen.has(d))
    )
      chosen.add(phase.id);
  if (chosen.size) return { phases: [...chosen] };
  const pending = plan.phases.find((p) => p.state === "pending");
  if (pending) {
    const wait = pending.dependencies
      .map((d) => byId.get(d))
      .find((p) => p?.state !== "done");
    return refuse(
      wait
        ? `No pending phase can run: ${pending.id} waits on ${wait.id}${wait.state === "blocked" ? `, blocked on ${wait.blockedOn}` : ""}`
        : "No pending phase can run",
    );
  }
  return refuse(
    plan.phases.some((p) => p.state === "blocked")
      ? "No phase can run: every one left is blocked"
      : "Every phase is done; nothing to run",
  );
}

/** The next run number of objective `key`: past every run directory it has. */
export function nextRunNumber(repo: Repository, key: string): number {
  const runs = path.join(repo.storage, "runs");
  const prefix = `${key}-R`;
  const numbers = fs.existsSync(runs)
    ? fs
        .readdirSync(runs)
        .filter((name) => name.startsWith(prefix))
        .map((name) => Number(name.slice(prefix.length)))
        .filter((n) => Number.isInteger(n) && n > 0)
    : [];
  return Math.max(0, ...numbers) + 1;
}

/** The ids of objective `key`'s runs, `<key>-R<n>`, oldest first. */
export function objectiveRunIds(repo: Repository, key: string): string[] {
  const runs = path.join(repo.storage, "runs");
  const prefix = `${key}-R`;
  return (fs.existsSync(runs) ? fs.readdirSync(runs) : [])
    .filter((name) => /^[1-9][0-9]*$/.test(name.slice(prefix.length)))
    .filter((name) => name.startsWith(prefix))
    .sort(
      (a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)),
    );
}

/** The checks a run gates on, or why there are none to gate on. */
function runChecks(root: string): ChecksFile {
  const read = readChecks(root);
  if (read.state === "absent")
    throw new Error(
      "No .orca/checks.json: the run has no checks to gate phases on. Run /orca doctor to derive them.",
    );
  if (read.state === "invalid")
    throw new Error(
      `.orca/checks.json is invalid (${read.reason}). Run /orca doctor.`,
    );
  if (!read.file.checks.some((c) => c.gate === "phase"))
    throw new Error(
      ".orca/checks.json has no phase check to gate phases on. Run /orca doctor.",
    );
  return read.file;
}

/** The options a run freezes: the loop's, with the run's concurrency and publication retries. */
export function runOptions(
  ctx: ExtensionContext,
  repo: Repository,
  records: Pick<ObjectiveRecords, "objective">,
  checks: ChecksFile,
): RunOptions {
  const { objective } = records;
  return {
    ...loopOptions(ctx, repo, objective.slug, objective.branch, checks.checks),
    concurrency: RUN_CONCURRENCY,
    publicationAttempts: 2,
    environmentPolicy:
      "Each phase worktree as provisioned; checks keep it clean",
  };
}

/**
 * The manifest of run `R<n>` over `phases`: the objective as the run's
 * brief, its options, and the frozen snapshot of its inputs; its
 * deliverable is the integration branch `feature/<slug>-R<n>`, cut from
 * `baseCommit`, the objective branch's tip.
 */
export function runManifest(
  repo: Repository,
  records: ObjectiveRecords,
  phases: readonly string[],
  checks: ChecksFile,
  options: RunOptions,
  baseCommit: string,
  n: number,
  now = new Date(),
): Manifest {
  const { objective, decisions } = records;
  const plan = records.plan as InstalledPlan;
  const brief = objectiveBrief(objective);
  const id = `${objective.key}-R${n}`;
  const partial = {
    version: VERSION,
    promptVersion: VERSION,
    id,
    repository: repo.commonDir,
    root: repo.root,
    directory: runDir(repo, id),
    createdAt: now.toISOString(),
    brief,
    briefDigest: briefDigest(brief),
    options,
    baseCommit,
    targetRef: `refs/heads/${objective.branch}-R${n}`,
    objective: {
      key: objective.key,
      run: `R${n}`,
      branch: objective.branch,
      worktree: objective.worktree,
      snapshot: freezeSnapshot(objective, decisions, plan, phases, checks),
    },
  } satisfies Omit<Manifest, "launchDigest">;
  return validate(
    manifestSchema,
    { ...partial, launchDigest: launchDigestOf(partial) },
    "run manifest",
  );
}

/** Run `id`'s manifest, which must belong to objective `key`. */
export function loadRunManifest(
  repo: Repository,
  key: string,
  id: string,
): Manifest {
  const manifest = readJson(
    path.join(runDir(repo, id), "manifest.json"),
    manifestSchema,
  );
  if (manifest.id !== id || manifest.objective?.key !== key)
    throw new Error(`Run ${id} is not a run of this objective`);
  return manifest;
}

/** The latest run of objective `key`, or undefined before its first. */
export function latestRun(repo: Repository, key: string): Manifest | undefined {
  const n = nextRunNumber(repo, key) - 1;
  return n > 0 ? loadRunManifest(repo, key, `${key}-R${n}`) : undefined;
}

async function dirty(exec: Exec, cwd: string): Promise<boolean> {
  const result = await exec.exec(
    "git",
    ["status", "--porcelain", "--untracked-files=all"],
    { cwd },
  );
  if (result.code !== 0)
    throw new Error(`Cannot read the objective worktree's status at ${cwd}`);
  return result.stdout.trim() !== "";
}

/** Refuses an objective worktree a run cannot start from: missing, off its branch, or dirty. */
async function idleWorktree(
  exec: Exec,
  records: Pick<ObjectiveRecords, "objective">,
): Promise<void> {
  const { objective } = records;
  const cwd = objective.worktree;
  if (!fs.existsSync(cwd))
    throw new Error(
      `The objective worktree ${cwd} is missing; /orca open re-adds it`,
    );
  const branch = await exec.exec("git", ["symbolic-ref", "-q", "HEAD"], {
    cwd,
  });
  if (
    branch.code !== 0 ||
    branch.stdout.trim() !== `refs/heads/${objective.branch}`
  )
    throw new Error(
      `The objective worktree ${cwd} is not on ${objective.branch}`,
    );
  if (await dirty(exec, cwd))
    throw new Error(
      `The objective worktree has uncommitted changes; commit or discard them before a run starts: it fast-forwards ${objective.branch}`,
    );
}

/** Refuses what an earlier run left behind where this one would work. */
async function noLeftovers(
  exec: Exec,
  repo: Repository,
  records: Pick<ObjectiveRecords, "objective">,
  phases: readonly string[],
  n: number,
): Promise<void> {
  const { objective } = records;
  const git = integrationGit(exec, repo.commonDir);
  const exists = (ref: string) =>
    git.resolve(ref).then(
      () => true,
      () => false,
    );
  for (const id of phases) {
    const cwd = path.join(repo.root, `orca-${objective.slug}-${id}`);
    if (fs.existsSync(cwd))
      throw new Error(
        `Leftover worktree ${cwd} from an earlier run; remove it before ${id} runs again`,
      );
    if (await exists(`refs/heads/${objective.branch}-${id}`))
      throw new Error(
        `Leftover branch ${objective.branch}-${id} from an earlier run; delete it before ${id} runs again`,
      );
  }
  if (await exists(`refs/heads/${objective.branch}-R${n}`))
    throw new Error(
      `Branch ${objective.branch}-R${n} already exists; delete it before the run starts`,
    );
}

/** The approval's text: the phases, the concurrency, the branches and the models. */
export function approvalText(
  records: Pick<ObjectiveRecords, "objective" | "plan">,
  phases: readonly string[],
  options: RunOptions,
  n: number,
): { title: string; message: string } {
  const { objective } = records;
  const titles = new Map(
    (records.plan?.phases ?? []).map((p) => [p.id, p.title]),
  );
  return {
    title: `Run ${phases.join(", ")} of ${objective.title}?`,
    message: [
      ...phases.map((id) => `${id} ${titles.get(id) ?? ""}`.trim()),
      `In parallel by dependency, ${options.concurrency} at a time, merged into ${objective.branch}-R${n}; ${objective.branch} is fast-forwarded when the run drains.`,
      `Models (/orca config): ${stages
        .filter((s) => s !== "research" && s !== "spec")
        .map(
          (s) =>
            `${s} ${options.models[s].model} (${options.models[s].thinking})`,
        )
        .join(" · ")}`,
    ].join("\n"),
  };
}

export type RunStopMode = "now" | "after";
/** What a drain did: the fast-forward, each phase's outcome, final acceptance. */
export interface Drained {
  from: string;
  to: string;
  done: string[];
  blocked: Array<{ id: string; decision: string }>;
  pending: string[];
  /** Whether final acceptance ran and passed; undefined when it did not run. */
  accepted?: boolean;
  why?: string;
  warning?: string;
  cleanup: string[];
}
export interface RunOutcome {
  reason: string;
  level: NoticeLevel;
  drained?: Drained;
}
/** A run of an objective in this session. */
export interface ActiveObjectiveRun {
  key: string;
  title: string;
  /** The run's id, `<objective key>-R<n>`. */
  id: string;
  /** `R<n>`. */
  run: string;
  phases: string[];
  /** Whether this start resumed an interrupted run. */
  resumed: boolean;
  stopping(): RunStopMode | undefined;
  /** Now: stop at the next checkpoint, then drain. After: start nothing new, let what is in flight finish, then drain. */
  stop(mode: RunStopMode): void;
  done: Promise<RunOutcome>;
}
export interface RunExecutorDeps {
  controller: Pick<OrcaController, "start">;
  preflight?: (
    ctx: ExtensionContext,
    manifest: Pick<Manifest, "options">,
  ) => Promise<void>;
  /** The one Yes/No a run starts on; pick mode's confirm by default. */
  approve?: (
    ctx: ExtensionContext,
    title: string,
    message: string,
  ) => Promise<boolean>;
  /** After the run's worktrees changed: the session's layout refresh. */
  refresh?: (ctx: ExtensionContext) => Promise<unknown>;
  /** Told when a run ends, after its notice. */
  onEnd?: (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    outcome: RunOutcome,
  ) => void;
}

/** Whether run `manifest` has reached its drain: a terminal report, or a drain begun. */
function draining(manifest: Manifest): boolean {
  const history = events(manifest.directory);
  return (
    terminalEvent(history) !== undefined ||
    history.some((e) => e.type === "objective-draining")
  );
}

/**
 * Starts, stops and drains objective runs in this session. The controller
 * builds; this executor owns the objective's side: the scope, the frozen
 * snapshot, the executor lock, the phases' states, and the drain.
 */
export class RunExecutor {
  readonly active = new Map<string, ActiveObjectiveRun>();
  /** How each active run stops with the session: without its drain. */
  private readonly shutdowns = new Map<string, () => void>();
  constructor(
    readonly pi: ExtensionAPI,
    readonly deps: RunExecutorDeps,
  ) {}

  /**
   * Starts a run over `phases` (every pending phase that can run when
   * none are named) after one Yes/No, or resumes the objective's
   * interrupted run. Resolves undefined when the user says no.
   */
  async start(
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    options: { phases?: readonly string[] } = {},
  ): Promise<ActiveObjectiveRun | undefined> {
    const { pi } = this;
    if (this.active.has(key))
      throw new Error("A run is already running for this objective here");
    const named = options.phases ?? [];
    let records = loadRecords(repo, key);
    const { objective } = records;
    const interrupted = interruptedRun(records.plan);
    let manifest: Manifest | undefined;
    let fresh:
      | {
          phases: string[];
          checks: ChecksFile;
          options: RunOptions;
          n: number;
        }
      | undefined;
    if (interrupted) {
      if (named.length)
        throw new Error(
          `Run ${interrupted} was interrupted; /orca run without phases resumes it first`,
        );
      manifest = loadRunManifest(repo, key, interrupted);
    } else {
      const scope = runScope(records, named);
      if ("refusal" in scope) throw new Error(scope.refusal);
      const checks = runChecks(repo.root);
      await idleWorktree(pi, records);
      const n = nextRunNumber(repo, key);
      await noLeftovers(pi, repo, records, scope.phases, n);
      fresh = {
        phases: scope.phases,
        checks,
        options: runOptions(ctx, repo, records, checks),
        n,
      };
    }
    // Say so before asking: another session's executor holds the objective.
    if (lockPresent(executorLock(repo, key)))
      throw new Error(
        `Another executor is running ${objective.title}; one executor at a time`,
      );
    const label = manifest?.objective?.run ?? `R${fresh?.n}`;
    const question = manifest
      ? {
          title: `Resume run ${label} of ${objective.title}?`,
          message: draining(manifest)
            ? `${label} built what it could; resuming finishes its drain: ${objective.branch} is fast-forwarded and its worktrees removed.`
            : `${label} was interrupted; it resumes from its last checkpoint, then drains into ${objective.branch}.`,
        }
      : approvalText(
          records,
          fresh?.phases ?? [],
          fresh?.options as RunOptions,
          fresh?.n ?? 1,
        );
    const approved = await (this.deps.approve ?? confirmRun)(
      ctx,
      question.title,
      question.message,
    );
    if (!approved) return undefined;
    let lock: Ownership;
    try {
      lock = acquireOwnership(executorLock(repo, key));
    } catch (error) {
      if (error instanceof OwnershipUnavailable)
        throw new Error(
          `Another executor is running ${objective.title}; one executor at a time`,
        );
      throw error;
    }
    const executor = (id: string): Executor => ({ kind: "run", run: id });
    try {
      // Read again under the lock: another executor may have moved it.
      records = loadRecords(repo, key);
      if (interruptedRun(records.plan) !== interrupted)
        throw new Error("The objective's phases changed; run it again");
      if (fresh) {
        const scope = runScope(records, named);
        if ("refusal" in scope) throw new Error(scope.refusal);
        if (scope.phases.join() !== fresh.phases.join())
          throw new Error("The objective's phases changed; run it again");
        await (this.deps.preflight ?? validateModels)(ctx, {
          options: fresh.options,
        });
        await idleWorktree(pi, records);
        const base = await integrationGit(pi, repo.commonDir).resolve(
          `refs/heads/${objective.branch}`,
        );
        manifest = runManifest(
          repo,
          records,
          fresh.phases,
          fresh.checks,
          fresh.options,
          base,
          fresh.n,
        );
        materialize(repo, manifest);
        for (const id of fresh.phases)
          updatePhase(repo, key, id, {
            state: "active",
            executor: executor(manifest.id),
          });
        journal(repo, key, "executor-started", {
          executor: executor(manifest.id),
          phases: fresh.phases,
        });
      }
    } catch (error) {
      lock.release();
      throw error;
    }
    const run = manifest as Manifest;
    const phases = (loadRecords(repo, key).plan?.phases ?? [])
      .filter(
        (p) =>
          p.state === "active" &&
          p.executor?.kind === "run" &&
          p.executor.run === run.id,
      )
      .map((p) => p.id);
    let controllerRun: ActiveRun | undefined;
    if (!draining(run))
      try {
        controllerRun = this.deps.controller.start(ctx, repo, run);
      } catch (error) {
        // A run that never started gives its phases back.
        try {
          if (fresh)
            for (const id of phases)
              updatePhase(repo, key, id, { state: "pending" });
          journal(repo, key, "executor-stopped", {
            executor: executor(run.id),
            reason: `Did not start: ${errorMessage(error)}`.slice(0, 400),
          });
        } finally {
          lock.release();
        }
        throw error;
      }
    let stopping: RunStopMode | undefined;
    let shutdown = false;
    const body = async (): Promise<RunOutcome> => {
      let outcome: RunOutcome | undefined;
      try {
        let failure: string | undefined;
        if (controllerRun) {
          await controllerRun.done.catch((error: unknown) => {
            failure = errorMessage(error);
          });
          const result = await controllerRun.handle.wait();
          if (result.status === "failed") failure ??= result.error;
        }
        if (!shutdown && (draining(run) || stopping === "now")) {
          const drained = await drainRun(pi, repo, key, run, {
            reason:
              stopping === "now"
                ? "Stopped now"
                : stopping === "after"
                  ? "Stopped after the phases in flight"
                  : "Built",
            refresh: () => this.deps.refresh?.(ctx),
          });
          announceDrain(pi, repo, key, run, drained);
          outcome = summary(run, drained);
        } else
          outcome = {
            reason: shutdown
              ? `Stopped with the session; ${phases.join(", ")} stay active and /orca run resumes ${label}`
              : `${label} stopped: ${failure ?? "interrupted"}. ${phases.join(", ")} stay active; /orca run resumes it`,
            level: shutdown ? "info" : "error",
          };
      } catch (error) {
        outcome = {
          reason: `${label} could not drain: ${errorMessage(error)}. Its phases stay active; /orca run finishes the drain`,
          level: "error",
        };
      } finally {
        try {
          journal(repo, key, "executor-stopped", {
            executor: executor(run.id),
            reason: clip(outcome?.reason ?? "Stopped"),
          });
        } finally {
          lock.release();
          this.active.delete(key);
          this.shutdowns.delete(key);
        }
      }
      try {
        orcaNotice(
          pi,
          `Run ${label} ended · ${objective.title}\n${outcome.reason}`,
          outcome.level,
        );
        this.deps.onEnd?.(ctx, repo, key, outcome);
      } catch {
        /* observer only */
      }
      return outcome;
    };
    const active: ActiveObjectiveRun = {
      key,
      title: objective.title,
      id: run.id,
      run: label,
      phases,
      resumed: interrupted !== undefined,
      stopping: () => stopping,
      stop: (mode) => {
        if (!controllerRun) return;
        if (mode === "now") {
          stopping = "now";
          controllerRun.cancel();
        } else {
          stopping ??= "after";
          controllerRun.stopScheduling();
        }
      },
      done: Promise.resolve().then(body),
    };
    // Stopping with the session leaves the phases active for a resume.
    this.shutdowns.set(key, () => {
      shutdown = true;
      controllerRun?.cancel();
    });
    this.active.set(key, active);
    return active;
  }

  /** Stops every run now, without draining: the session is ending, and the next /orca run resumes them. */
  async stopAll(): Promise<void> {
    const runs = [...this.active.values()];
    for (const run of runs) this.shutdowns.get(run.key)?.();
    await Promise.all(runs.map((run) => run.done.catch(() => undefined)));
  }
}

async function confirmRun(
  ctx: ExtensionContext,
  title: string,
  message: string,
): Promise<boolean> {
  return confirm(ctx, title, message);
}

/**
 * The chat lines a drain earns before its summary: each phase it settled
 * done or blocked, and the fast-forward of the objective's branch.
 */
function announceDrain(
  pi: ExtensionAPI,
  repo: Repository,
  key: string,
  manifest: Manifest,
  drained: Drained,
): void {
  try {
    const records = loadRecords(repo, key);
    const phases = records.plan?.phases ?? [];
    for (const id of drained.done) {
      const phase = phases.find((p) => p.id === id);
      if (phase?.commit)
        orcaNotice(
          pi,
          objectiveLines.phaseDone(phase, phase.commit),
          "success",
        );
    }
    for (const { id, decision } of drained.blocked) {
      const phase = phases.find((p) => p.id === id);
      if (phase)
        orcaNotice(
          pi,
          objectiveLines.phaseBlocked(
            phase,
            decision,
            records.decisions.find((d) => d.id === decision)?.question,
          ),
          "warning",
        );
    }
    if (drained.to !== drained.from)
      orcaNotice(
        pi,
        objectiveLines.fastForwarded(
          records.objective.branch,
          drained.from,
          drained.to,
          manifest.objective?.run ?? manifest.id,
        ),
        "success",
      );
  } catch {
    /* observer only */
  }
}

/** The notice and outcome of a drained run. */
function summary(manifest: Manifest, drained: Drained): RunOutcome {
  const label = manifest.objective?.run ?? manifest.id;
  const branch = manifest.objective?.branch ?? "";
  const lines = [
    drained.to === drained.from
      ? `${branch} unchanged at ${drained.to.slice(0, 12)}`
      : `${branch} fast-forwarded to ${drained.to.slice(0, 12)}`,
    [
      ...drained.done.map((id) => `${id} done`),
      ...drained.blocked.map((b) => `${b.id} blocked on ${b.decision}`),
      ...drained.pending.map((id) => `${id} pending`),
    ].join(" · "),
    ...(drained.accepted === undefined
      ? []
      : [
          drained.accepted
            ? "Final acceptance passed"
            : `Final acceptance failed: the deliverable is unverified (${drained.why})`,
        ]),
    ...(drained.warning ? [drained.warning] : []),
    ...(drained.cleanup.length
      ? [`Cleanup left: ${drained.cleanup.join("; ")}`]
      : []),
  ].filter(Boolean);
  const clean =
    !drained.blocked.length &&
    !drained.pending.length &&
    drained.accepted !== false;
  return {
    reason: `${label} drained. ${lines.join("\n")}`,
    level: clean ? "success" : "warning",
    drained,
  };
}

/** Asks how to stop a run: after the phases in flight, or now. */
export async function askRunStopMode(
  ctx: ExtensionContext,
): Promise<RunStopMode | undefined> {
  const after = "After the phases in flight";
  const now = "Now";
  const choice = await pick(ctx, {
    title: "Stop the run?",
    choices: [
      {
        label: after,
        description:
          "starts no new phase; the ones in flight finish, then the run drains",
      },
      {
        label: now,
        description:
          "stops at the next checkpoint, then drains what was delivered",
      },
    ],
  });
  return choice === after ? "after" : choice === now ? "now" : undefined;
}

const clip = (value: string, limit = 400) =>
  value.length > limit ? `${value.slice(0, limit - 1)}…` : value;

/**
 * Drains run `manifest` into its objective, idempotently, so a drain
 * interrupted anywhere finishes on the next call: `feature/<slug>` is
 * fast-forwarded to the integration branch from inside the objective
 * worktree and provisioned again; each phase the run still holds becomes
 * done with its merge commit, blocked on a new open decision, or pending
 * again; final acceptance, when it ran, keeps or lowers the deliverable;
 * then the run's worktrees and branches are removed.
 */
export async function drainRun(
  exec: Exec,
  repo: Repository,
  key: string,
  manifest: Manifest,
  options: { reason: string; refresh?: () => Promise<unknown> | undefined },
): Promise<Drained> {
  const directory = manifest.directory;
  const meta = manifest.objective;
  if (!meta) throw new Error(`Run ${manifest.id} is not an objective's`);
  if (!events(directory).some((e) => e.type === "objective-draining"))
    event(directory, "objective-draining", { reason: options.reason });
  const records = loadRecords(repo, key);
  const { objective } = records;
  const git = integrationGit(exec, repo.commonDir);
  const cwd = objective.worktree;
  const ancestor = async (commit: string, of: string) =>
    (
      await exec.exec("git", ["merge-base", "--is-ancestor", commit, of], {
        cwd: repo.commonDir,
      })
    ).code === 0;
  const from = await git.resolve(`refs/heads/${objective.branch}`);
  const target = await git.resolve(manifest.targetRef).catch(() => undefined);
  let to = from;
  let warning: string | undefined;
  if (target !== undefined && target !== from) {
    if (!(await ancestor(from, target)))
      throw new Error(
        `${objective.branch} moved during the run; ${meta.branch}-${meta.run} no longer fast-forwards it`,
      );
    if (!fs.existsSync(cwd))
      throw new Error(
        `The objective worktree ${cwd} is missing; /orca open re-adds it`,
      );
    if (await dirty(exec, cwd))
      throw new Error(
        `The objective worktree has uncommitted changes; commit or discard them so ${objective.branch} can fast-forward`,
      );
    await git.run(["merge", "--ff-only", target], cwd);
    to = target;
    journal(repo, key, "fast-forwarded", { run: manifest.id, from, to });
    try {
      warning = provisionWarning(
        await provisionWorktree(exec, repo.root, cwd, "reused", {
          secrets: true,
        }),
      );
    } catch (error) {
      warning = `Provisioning: interrupted — ${errorMessage(error)}`;
    }
  }
  const history = events(directory);
  const delivered = new Map(
    history
      .filter((e) => e.type === "delivered")
      .map((e) => {
        const d = e.data as {
          item: string;
          receipt: { acceptedCommit: string };
        };
        return [d.item, d.receipt.acceptedCommit] as const;
      }),
  );
  const blockers = new Map(
    history
      .filter((e) => e.type === "blocker")
      .map((e) => {
        const b = e.data as { item: string; reason: string };
        return [b.item, b.reason] as const;
      }),
  );
  const executor: Executor = { kind: "run", run: manifest.id };
  const drained: Drained = {
    from,
    to,
    done: [],
    blocked: [],
    pending: [],
    ...(warning ? { warning } : {}),
    cleanup: [],
  };
  const worktreeOf = (id: string) =>
    path.join(repo.root, `orca-${objective.slug}-${id}`);
  const report = (phase: Phase) => {
    const line = phaseReport(
      phase,
      loadDecisions(repo, key),
      directory,
      executor,
      (agent) =>
        agent.cwd === worktreeOf(phase.id) ||
        agent.cwd.startsWith(`${worktreeOf(phase.id)}-conflict-`),
    );
    saveReport(repo, key, recordPhase(loadReport(repo, key), line));
  };
  for (const phase of records.plan?.phases ?? []) {
    if (
      phase.state !== "active" ||
      phase.executor?.kind !== "run" ||
      phase.executor.run !== manifest.id
    )
      continue;
    const commit = delivered.get(phase.id);
    if (commit !== undefined && (await ancestor(commit, to))) {
      report(updatePhase(repo, key, phase.id, { state: "done", commit }));
      drained.done.push(phase.id);
      continue;
    }
    const reason = blockers.get(phase.id);
    if (reason !== undefined) {
      const source = `${phase.id} run ${meta.run} (blocker)`;
      const decision =
        loadDecisions(repo, key).find(
          (d) => d.source === source && d.state === "open",
        ) ??
        saveDecision(repo, key, {
          question: clip(
            `${phase.id} is blocked: ${reason} How should it go on?`,
          ),
          state: "open",
          source,
          options: [],
        });
      report(
        updatePhase(repo, key, phase.id, {
          state: "blocked",
          blockedOn: decision.id,
        }),
      );
      drained.blocked.push({ id: phase.id, decision: decision.id });
      continue;
    }
    updatePhase(repo, key, phase.id, { state: "pending" });
    drained.pending.push(phase.id);
  }
  // Final acceptance judged the whole objective only when it ran.
  const assessed = history.some(
    (e) =>
      e.type === "stage-completed" &&
      /^verification\/assessment-\d+$/.test((e.data as { key: string }).key),
  );
  const reportFile = path.join(directory, "report.json");
  if (assessed && fs.existsSync(reportFile)) {
    const result = readJson(reportFile, reportSchema);
    const passed = result.status === "complete" && result.branchVerified;
    drained.accepted = passed;
    if (
      !journalEvents(repo, key).some(
        (e) =>
          e.type === "final-acceptance" &&
          (e.data as { commit: string }).commit === result.commit,
      )
    )
      journal(repo, key, "final-acceptance", {
        commit: result.commit,
        passed,
      });
    if (!passed) {
      const why = `final acceptance failed: ${[
        ...result.coverage
          .filter((c) => !c.met)
          .map((c) => `${c.briefId} unmet`),
        ...result.blockers,
      ]
        .join("; ")
        .slice(0, 300)}`;
      drained.why = why;
      const last = loadRecords(repo, key).plan?.phases.at(-1);
      const current = loadReport(repo, key);
      saveReport(repo, key, {
        ...current,
        deliverable: degrade(current.deliverable, {
          state: "unverified",
          phase: last?.id ?? "P1",
          commit: result.commit,
          why,
        }),
      });
    }
  }
  // Everything the run created goes: worktrees, item branches, and the
  // integration branch, now that the objective's branch holds the result.
  const retained = events(directory)
    .filter((e) => e.type === "retained-worktree")
    .map((e) => e.data as { cwd: string; branch: string | null });
  for (const cwd of new Set(retained.map((r) => r.cwd))) {
    if (path.resolve(cwd) === path.resolve(objective.worktree)) continue;
    if (!fs.existsSync(cwd)) continue;
    await git
      .removeWorktree(cwd, { force: true })
      .catch((error: unknown) =>
        drained.cleanup.push(`${cwd}: ${errorMessage(error)}`),
      );
  }
  await git.pruneWorktrees().catch(() => undefined);
  const branches = new Set([
    ...retained.flatMap((r) => (r.branch ? [r.branch] : [])),
    manifest.targetRef.replace(/^refs\/heads\//, ""),
  ]);
  for (const branch of branches) {
    if (branch === objective.branch) continue;
    const exists = await git.resolve(`refs/heads/${branch}`).then(
      () => true,
      () => false,
    );
    if (!exists) continue;
    await git
      .run(["branch", "-D", branch])
      .catch((error: unknown) =>
        drained.cleanup.push(`${branch}: ${errorMessage(error)}`),
      );
  }
  await options.refresh?.();
  if (!events(directory).some((e) => e.type === "objective-drained"))
    event(directory, "objective-drained", {
      from,
      to,
      done: drained.done,
      blocked: drained.blocked.map((b) => b.id),
      pending: drained.pending,
    });
  return drained;
}
