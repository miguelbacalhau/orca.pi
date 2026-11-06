import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../../core/execution/api.ts";
import { probeOwnership } from "../../core/execution/api.ts";
import { defineStore, readonly } from "../../core/state/api.ts";
import { executorLabel, phaseMark, renderDigest } from "./documents.ts";
import { latestAttempt, loopDir } from "./loop.ts";
import type {
  Executor,
  InstalledPlan,
  ObjectiveState,
  Phase,
} from "./objective.ts";
import { loadRunManifest, objectiveRunIds as runIds } from "./objective-run.ts";
import { deriveState, listedObjectives } from "./objective-session.ts";
import {
  executorLock,
  journalEvents,
  loadPlan,
  loadRecords,
  type ObjectiveRecords,
  objectiveDir,
  objectiveKeys,
  objectivesRoot,
} from "./objective-store.ts";
import { statusText } from "./status.ts";
import {
  digest,
  events,
  type Manifest,
  type Repository,
  type RunView,
  view,
} from "./store.ts";

/**
 * An objective as the `o` view and `/orca status` show it while it lives:
 * each phase's row with what its executor is doing now, the executor itself
 * and whose agents it runs, the objective's runs, and the directories its
 * spend is read from. Read from disk only, so another session's executor
 * reads the same as this one's.
 */

/** What an active phase is doing now, read off its stage events. */
export interface PhaseActivity {
  /** The stage it is in: `plan`, `implement`, `review`, `repair`, … */
  stage?: string;
  /** The review round it reached, counted from 1. */
  round?: number;
}

/**
 * `phase`'s activity in a stage journal: its stage events are keyed
 * `<phase>/…`, or `<phase>-conflict-<n>/…` for a run's conflict repair;
 * a review's key ends `review/round-<n>`, counted from 0.
 */
export function phaseActivity(
  history: readonly { type: string; data: unknown }[],
  phase: string,
): PhaseActivity {
  let stage: string | undefined;
  let round = 0;
  for (const entry of history) {
    if (entry.type !== "stage") continue;
    const { key, stage: named } = entry.data as { key: string; stage: string };
    if (key.split("/")[0]?.split("-conflict-")[0] !== phase) continue;
    stage = named;
    const review = /\/review\/round-([0-9]+)$/.exec(key);
    if (review) round = Math.max(round, Number(review[1]) + 1);
  }
  return {
    ...(stage === undefined ? {} : { stage }),
    ...(round ? { round } : {}),
  };
}

/** A run item's stage as a phase row says it. */
const RUN_STAGES: Record<string, string> = {
  pending: "queued",
  succeeded: "delivered",
};

/**
 * A phase's row mark: `✓ done <sha>`, `◌ pending`, `✕ blocked on D7`, and
 * for an active phase what it is doing and who runs it, `● implement ·
 * review r2 · run R1`. An active phase whose executor is not running reads
 * `● interrupted`, with the round it reached.
 */
export function phaseRowMark(
  phase: Phase,
  activity: PhaseActivity = {},
  running = true,
): string {
  if (phase.state !== "active") return phaseMark(phase);
  const doing = running ? (activity.stage ?? "starting") : "interrupted";
  const round = activity.round ? `review r${activity.round}` : undefined;
  const parts = [
    doing === "review" && round ? round : doing,
    doing === "review" ? undefined : round,
    phase.executor ? executorLabel(phase.executor) : undefined,
  ].filter((part): part is string => part !== undefined);
  return `● ${parts.join(" · ")}`;
}

/** One phase as the `o` view lists it. */
export interface PhaseRow {
  id: string;
  title: string;
  state: Phase["state"];
  dependencies: string[];
  mark: string;
  /**
   * Where Enter switches to: an active run phase's own worktree, while it
   * exists; the objective worktree for every other phase.
   */
  worktree: string;
}

/** The executor an objective has now: running, or interrupted with phases active. */
export interface ExecutorView {
  kind: Executor["kind"];
  /** `loop` or `run R<n>`. */
  label: string;
  /** Its lock is held and beating: a session is running it now. */
  running: boolean;
  /** The directory of the agents it runs (or ran, when interrupted). */
  agents?: string;
}

/** One of the objective's runs and where it stands. */
export interface ObjectiveRun {
  /** `R<n>`. */
  run: string;
  id: string;
  /** `drained`, or the run's status text while it has not drained. */
  status: string;
}

export interface ObjectiveView {
  key: string;
  slug: string;
  title: string;
  state: ObjectiveState;
  branch: string;
  base: string;
  worktree: string;
  /** `verified`, or `unverified — P3 (<sha>) <why>`. */
  deliverable: string;
  planned: boolean;
  phases: PhaseRow[];
  open: { id: string; question: string }[];
  runs: ObjectiveRun[];
  executor?: ExecutorView;
  /** Every directory of agents the objective ran, for its spend. */
  spend: string[];
}

/** The directories under `root` that hold an `agents/` directory, one level down. */
function agentDirs(root: string): string[] {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name, "agents"))
      .filter((dir) => fs.existsSync(dir));
  } catch {
    return [];
  }
}
/**
 * Every directory an objective's agents write sidecars to: research,
 * investigations and planning; each loop attempt and final acceptance;
 * each of its runs.
 */
export function spendDirs(repo: Repository, key: string): string[] {
  const loop = loopDir(repo, key);
  const phases = (() => {
    try {
      return fs.readdirSync(loop).filter((name) => name !== "final");
    } catch {
      return [];
    }
  })();
  return [
    path.join(objectiveDir(repo, key), "agents"),
    ...phases.flatMap((phase) => agentDirs(path.join(loop, phase))),
    ...agentDirs(path.join(loop, "final")),
    ...runIds(repo, key).map((id) =>
      path.join(repo.storage, "runs", id, "agents"),
    ),
  ].filter((dir) => fs.existsSync(dir));
}

/** The newest final-acceptance directory of the loop, if any. */
function latestFinal(repo: Repository, key: string): string | undefined {
  const root = path.join(loopDir(repo, key), "final");
  try {
    return fs
      .readdirSync(root)
      .map((name) => path.join(root, name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  } catch {
    return undefined;
  }
}

/**
 * The objective's executor: the one an active phase names, else, while
 * the executor lock is held (a loop's final acceptance, a run's drain),
 * the last one the journal says started.
 */
function currentExecutor(
  repo: Repository,
  key: string,
  plan: InstalledPlan | undefined,
): ExecutorView | undefined {
  const probe = probeOwnership(executorLock(repo, key));
  const running = probe.verdict === "held" && probe.beating;
  const active = plan?.phases.find(
    (p) => p.state === "active" && p.executor !== undefined,
  );
  let executor: Executor | undefined = active?.executor;
  if (executor === undefined && probe.verdict !== "free")
    executor = (
      journalEvents(repo, key).findLast((e) => e.type === "executor-started")
        ?.data as { executor?: Executor } | undefined
    )?.executor;
  if (executor === undefined) return undefined;
  let agents: string | undefined;
  if (executor.kind === "run")
    agents = path.join(repo.storage, "runs", executor.run, "agents");
  else {
    const attempt =
      active === undefined
        ? latestFinal(repo, key)
        : latestAttempt(repo, key, active.id);
    if (attempt !== undefined) agents = path.join(attempt, "agents");
  }
  return {
    kind: executor.kind,
    label: executorLabel(executor),
    running,
    ...(agents === undefined ? {} : { agents }),
  };
}

/** The run's status, `drained` once its drain finished. */
function runStatusText(manifest: Manifest, state: RunView): string {
  return events(manifest.directory).some((e) => e.type === "objective-drained")
    ? "drained"
    : statusText(state);
}

/** The objective's view, from its records and the journals its executors write. */
export async function objectiveView(
  exec: Exec,
  repo: Repository,
  key: string,
): Promise<ObjectiveView> {
  const records = loadRecords(repo, key);
  return buildView(repo, key, records, await deriveState(exec, repo, records));
}

function buildView(
  repo: Repository,
  key: string,
  records: ObjectiveRecords,
  state: ObjectiveState,
): ObjectiveView {
  const { objective, plan, report, decisions } = records;
  const executor = currentExecutor(repo, key, plan);
  const runs: ObjectiveRun[] = [];
  const views = new Map<string, RunView>();
  for (const id of runIds(repo, key)) {
    try {
      const manifest = loadRunManifest(repo, key, id);
      const state = view(manifest);
      views.set(id, state);
      runs.push({
        run: manifest.objective?.run ?? id,
        id,
        status: runStatusText(manifest, state),
      });
    } catch {
      // A run whose records do not read is left out of the list.
    }
  }
  const phases = (plan?.phases ?? []).map((phase): PhaseRow => {
    let activity: PhaseActivity = {};
    let worktree = objective.worktree;
    if (phase.state === "active" && phase.executor?.kind === "run") {
      const state = views.get(phase.executor.run);
      const item = state?.items.find((entry) => entry.id === phase.id);
      if (state && item) {
        activity = {
          ...phaseActivity(state.recent, phase.id),
          stage: RUN_STAGES[item.stage] ?? item.stage,
        };
        if (item.worktree !== "" && fs.existsSync(item.worktree))
          worktree = item.worktree;
      }
    } else if (phase.state === "active") {
      const attempt = latestAttempt(repo, key, phase.id);
      if (attempt) {
        try {
          activity = phaseActivity(events(attempt), phase.id);
        } catch {
          // An unreadable attempt journal shows the phase without its stage.
        }
      }
    }
    return {
      id: phase.id,
      title: phase.title,
      state: phase.state,
      dependencies: phase.dependencies,
      mark: phaseRowMark(phase, activity, executor?.running ?? false),
      worktree,
    };
  });
  const deliverable = report.deliverable;
  return {
    key,
    slug: objective.slug,
    title: objective.title,
    state,
    branch: objective.branch,
    base: `${objective.base.ref} (${objective.base.commit.slice(0, 7)})`,
    worktree: objective.worktree,
    deliverable:
      deliverable.state === "verified"
        ? "verified"
        : `unverified — ${deliverable.phase}${deliverable.commit ? ` (${deliverable.commit.slice(0, 12)})` : ""} ${deliverable.why}`,
    planned: plan !== undefined,
    phases,
    open: decisions
      .filter((d) => d.state === "open")
      .map((d) => ({ id: d.id, question: d.question })),
    runs,
    ...(executor ? { executor } : {}),
    spend: spendDirs(repo, key),
  };
}

/** What this session knows of an executor it runs, beyond the disk. */
export interface LiveExecutor {
  stopping?: boolean;
  waiting?: boolean;
}

/**
 * `/orca status`: the objective's digest, with each phase's live mark and a
 * line for the executor (whether it runs, and what this session knows of it).
 */
export async function liveDigest(
  exec: Exec,
  repo: Repository,
  key: string,
  live: LiveExecutor = {},
): Promise<string> {
  const records = loadRecords(repo, key);
  const state = await deriveState(exec, repo, records);
  const shown = buildView(repo, key, records, state);
  const marks = new Map(shown.phases.map((row) => [row.id, row.mark]));
  const executor = shown.executor;
  const words = executor
    ? [
        executor.label,
        executor.running ? "running" : "interrupted",
        ...(live.waiting ? ["needs input"] : []),
        ...(live.stopping ? ["stopping"] : []),
      ]
    : [];
  return [
    renderDigest(records, state, marks),
    ...(executor ? [`Executor: ${words.join(" · ")}`] : []),
    ...(shown.runs.length
      ? [`Runs: ${shown.runs.map((r) => `${r.run} ${r.status}`).join(" · ")}`]
      : []),
  ].join("\n");
}

/** The `o` view's list of objectives: grouped by derived state, archived ones counted. */
export interface ObjectiveListing {
  groups: {
    state: ObjectiveState;
    objectives: {
      key: string;
      title: string;
      branch: string;
      /** `2/5 phases done`, or `no plan`. */
      progress: string;
      loaded: boolean;
    }[];
  }[];
  archived: number;
}

export async function objectiveListing(
  exec: Exec,
  repo: Repository,
  loaded?: string,
): Promise<ObjectiveListing> {
  const groups: ObjectiveListing["groups"] = [];
  for (const { objective, state, records } of await listedObjectives(
    exec,
    repo,
  )) {
    let group = groups.at(-1);
    if (group?.state !== state) {
      group = { state, objectives: [] };
      groups.push(group);
    }
    const phases = records.plan?.phases ?? [];
    group.objectives.push({
      key: objective.key,
      title: objective.title,
      branch: objective.branch,
      progress: records.plan
        ? `${phases.filter((p) => p.state === "done").length}/${phases.length} phases done`
        : "no plan",
      loaded: objective.key === loaded,
    });
  }
  let archived = 0;
  for (const key of objectiveKeys(repo)) {
    try {
      if (loadRecords(repo, key).objective.archive) archived++;
    } catch {
      // Unreadable records are neither listed nor counted.
    }
  }
  return { groups, archived };
}

/** What every objective surface shows, hashed; the session's tick publishes it. */
const signal = defineStore<string>("");
export const objectiveSignal = readonly(signal);

/** The modification time of `file`, or null without one. */
function mtime(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * A digest of what the objective surfaces read: the loaded objective's
 * records, its executor lock, and the journals and agents of its active
 * phases; without one, every objective's records. Cheap: stats only, and
 * the records of the loaded objective.
 */
export function objectiveSignature(repo: Repository, loaded?: string): string {
  const files = [
    "objective.json",
    "decisions.json",
    "plan.json",
    "report.json",
  ];
  const keys = loaded ? [loaded] : objectiveKeys(repo);
  const parts: unknown[] = [loaded ?? null, mtime(objectivesRoot(repo))];
  for (const key of keys) {
    const dir = objectiveDir(repo, key);
    parts.push(key, ...files.map((name) => mtime(path.join(dir, name))));
    const lock = probeOwnership(executorLock(repo, key));
    parts.push(lock.verdict, lock.beating);
  }
  if (loaded) {
    parts.push(mtime(path.join(objectiveDir(repo, loaded), "journal.jsonl")));
    let plan: InstalledPlan | undefined;
    try {
      plan = loadPlan(repo, loaded);
    } catch {
      plan = undefined;
    }
    const watched = new Set<string>();
    for (const phase of plan?.phases ?? []) {
      if (phase.state !== "active") continue;
      if (phase.executor?.kind === "run")
        watched.add(path.join(repo.storage, "runs", phase.executor.run));
      else {
        const attempt = latestAttempt(repo, loaded, phase.id);
        if (attempt) watched.add(attempt);
      }
    }
    const final = latestFinal(repo, loaded);
    if (final) watched.add(final);
    for (const dir of watched)
      parts.push(
        dir,
        mtime(path.join(dir, "events.jsonl")),
        mtime(path.join(dir, "agents")),
      );
  }
  return digest(parts);
}

/** Publishes the objective surfaces' signature when it changed. */
export function refreshObjectives(repo: Repository, loaded?: string): void {
  const next = objectiveSignature(repo, loaded);
  if (next !== signal.get()) signal.set(next);
}

/** Forgets the signature: a new session publishes from scratch. */
export function resetObjectives(): void {
  signal.set("");
}
