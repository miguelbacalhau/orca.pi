import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../../core/execution/api.ts";
import { holderOf, probeOwnership } from "../../core/execution/api.ts";
import { defineStore, readonly } from "../../core/state/api.ts";
import { recordingsSignature } from "../../core/subagents/api.ts";
import { logRoot } from "../../session/agents/api.ts";
import {
  commandLine,
  executorLabel,
  phaseMark,
  renderDigest,
} from "./documents.ts";
import { latestAttempt, loopDir } from "./loop.ts";
import {
  type Executor,
  type InstalledPlan,
  type ObjectiveState,
  type Phase,
  spikeMark,
  verdict,
} from "./objective.ts";
import {
  deriveState,
  listedObjectives,
  objectiveTip,
} from "./objective-session.ts";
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
import {
  attemptJournals,
  attemptSessions,
  discussionSessions,
  objectiveSessions,
} from "./sessions.ts";
import { digest, events, type Repository } from "./store.ts";

/**
 * An objective as the `o` view and `/obj status` show it while it lives:
 * each phase's row with what its executor is doing now, the executor itself
 * and the sessions of the agents it runs, and every session the objective
 * ran, for its spend. Sessions are ids, as the journals refer to them; their
 * recordings are under the log root. Read from disk only, so another
 * session's executor reads the same as this one's.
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

/**
 * A phase's row mark: `✓ done <sha>`, `◌ pending`, `✕ blocked on D7`, and
 * for an active phase what it is doing and who runs it, `● implement ·
 * review r2 · loop`. An active phase whose executor is not running reads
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
  /** Current executor. */
  label: string;
  /** Its lock is held and beating: a session is running it now. */
  running: boolean;
  /** The sessions of the agents it runs (or ran, when interrupted), by id. */
  agents: string[];
}

export interface ObjectiveView {
  key: string;
  slug: string;
  title: string;
  state: ObjectiveState;
  branch: string;
  base: string;
  worktree: string;
  /** `verified` (with what a restored one was), or `unverified — P3 (<sha>) <why>`. */
  deliverable: string;
  planned: boolean;
  phases: PhaseRow[];
  open: { id: string; question: string }[];
  /** Each spike's mark, oldest first: `S1 yes`, `S2 running`. */
  spikes: string[];
  executor?: ExecutorView;
  /** Every session the objective ran, by id and each once, for its spend. */
  sessions: string[];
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
  const running =
    probe.beating &&
    holderOf(executorLock(repo, key))?.recoversIn === undefined;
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
  const attempt =
    active === undefined
      ? latestFinal(repo, key)
      : latestAttempt(repo, key, active.id);
  return {
    kind: executor.kind,
    label: executorLabel(executor),
    running,
    agents: attempt === undefined ? [] : attemptSessions(attempt),
  };
}

/** The objective's view, from its records and the journals its executors write. */
export async function objectiveView(
  exec: Exec,
  repo: Repository,
  key: string,
): Promise<ObjectiveView> {
  const records = loadRecords(repo, key);
  return buildView(
    repo,
    key,
    records,
    await deriveState(exec, repo, records),
    await objectiveTip(exec, repo, records),
  );
}

function buildView(
  repo: Repository,
  key: string,
  records: ObjectiveRecords,
  state: ObjectiveState,
  tip?: string,
): ObjectiveView {
  const { objective, plan, report, decisions } = records;
  const executor = currentExecutor(repo, key, plan);
  const phases = (plan?.phases ?? []).map((phase): PhaseRow => {
    let activity: PhaseActivity = {};
    const worktree = objective.worktree;
    if (phase.state === "active") {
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
  return {
    key,
    slug: objective.slug,
    title: objective.title,
    state,
    branch: objective.branch,
    base: `${objective.base.ref} (${objective.base.commit.slice(0, 7)})`,
    worktree: objective.worktree,
    deliverable: verdict(report, records.verification, tip, executor?.running),
    planned: plan !== undefined,
    phases,
    open: decisions
      .filter((d) => d.state === "open")
      .map((d) => ({ id: d.id, question: d.question })),
    spikes: records.spikes.map(spikeMark),
    ...(executor ? { executor } : {}),
    sessions: objectiveSessions(repo, key),
  };
}

/** What this session knows of an executor it runs, beyond the disk. */
export interface LiveExecutor {
  stopping?: boolean;
  waiting?: boolean;
}

/**
 * `/obj status`: the objective's digest, with each phase's live mark and a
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
  const shown = buildView(
    repo,
    key,
    records,
    state,
    await objectiveTip(exec, repo, records),
  );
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
    `Deliverable: ${shown.deliverable}`,
    ...(executor ? [`Executor: ${words.join(" · ")}`] : []),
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
 * records, its executor lock, the journals of its active phases, which
 * hold the references to their agents' sessions, and each referenced
 * recording under the log root `logs` that has not ended; without a loaded
 * objective, every objective's records. Cheap: stats only, the records of
 * the loaded objective, and a journal only when it moved.
 */
export function objectiveSignature(
  repo: Repository,
  loaded?: string,
  logs: string | undefined = logRoot(),
): string {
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
      const attempt = latestAttempt(repo, loaded, phase.id);
      if (attempt) watched.add(attempt);
    }
    const final = latestFinal(repo, loaded);
    if (final) watched.add(final);
    // The discussion's agents are referenced by the objective's journal,
    // watched above.
    const sessions = new Set(discussionSessions(repo, loaded));
    for (const dir of watched) {
      const journals = attemptJournals(dir);
      parts.push(
        dir,
        mtime(path.join(dir, "events.jsonl")),
        // A new reference is a line appended to a workflow journal.
        journals.map((file) => [path.basename(file), mtime(file)]),
      );
      for (const session of attemptSessions(dir)) sessions.add(session);
    }
    // The size and mtime of each referenced recording that has not ended:
    // nothing else moves when a running agent writes.
    parts.push(
      logs ?? null,
      logs === undefined ? [] : recordingsSignature(logs, sessions),
    );
  }
  return digest(parts);
}

/** Publishes the objective surfaces' signature when it changed. */
export function refreshObjectives(
  repo: Repository,
  loaded?: string,
  logs: string | undefined = logRoot(),
): void {
  const next = objectiveSignature(repo, loaded, logs);
  if (next !== signal.get()) signal.set(next);
}

/** Forgets the signature: a new session publishes from scratch. */
export function resetObjectives(): void {
  signal.set("");
}

/** Read large evidence only when the user opens a phase. */
export async function phaseDetails(
  exec: Exec,
  repo: Repository,
  key: string,
  id: string,
): Promise<string[]> {
  const records = loadRecords(repo, key);
  const phase = records.plan?.phases.find((p) => p.id === id);
  if (!phase) throw new Error(`Unknown phase ${id}`);
  const attempt = latestAttempt(repo, key, id);
  const history = attempt ? events(attempt) : [];
  const review = history.findLast((e) => e.type === "review")?.data as
    | { checks: { id: string; ok: boolean; detail: string }[] }
    | undefined;
  const stage = history.findLast((e) => e.type === "stage")?.data as
    | { key: string }
    | undefined;
  const row = records.report.phases.find((p) => p.id === id);
  const lines = [
    phase.goal,
    ...(stage ? [`Agent step · ${stage.key}`] : []),
    ...records.decisions
      .filter(
        (d) =>
          phase.decisions.includes(d.id) ||
          d.id === phase.blockedOn ||
          d.source.startsWith(`${id} `),
      )
      .map((d) => `${d.id} · ${d.question} ${d.decision ?? "Open"}`),
    ...phase.acceptance.map((c) => `${c.id} · ${commandLine(c)}`),
    ...(review?.checks ?? [])
      .filter((c) => !c.ok)
      .map((c) => `✕ ${c.id}\n${c.detail.slice(-4000)}`),
    ...(row?.unresolved ?? []).map(
      (f) => `${f.id} · ${f.location} · ${f.rationale}`,
    ),
    ...(row?.outputs ?? []).map((o) => `${o.check} · ${o.directory}`),
  ];
  if (phase.commit || phase.state === "active" || phase.state === "blocked") {
    const diff = await exec.exec(
      "git",
      phase.commit
        ? [
            "show",
            "--format=short",
            "--no-ext-diff",
            "--no-color",
            phase.commit,
            "--",
          ]
        : ["diff", "--no-ext-diff", "--no-color", "HEAD", "--"],
      { cwd: records.objective.worktree },
    );
    if (diff.code !== 0) lines.push(diff.stderr);
    else if (diff.stdout)
      lines.push(
        diff.stdout.length > 32000
          ? `${diff.stdout.slice(0, 32000)}\n…`
          : diff.stdout,
      );
  }
  return lines;
}
