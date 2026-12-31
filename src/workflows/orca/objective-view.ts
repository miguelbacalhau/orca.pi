import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../../core/execution/api.ts";
import { probeOwnership } from "../../core/execution/api.ts";
import { plainText } from "../../core/layout/api.ts";
import { currentRoom } from "../../core/modal/api.ts";
import type { OpenQuestion } from "../../core/rpc/api.ts";
import { defineStore } from "../../core/state/api.ts";
import type { RecordingSummary } from "../../core/subagents/api.ts";
import { recordingsSignature } from "../../core/subagents/api.ts";
import { logRoot } from "../../session/agents/api.ts";
import {
  commandLine,
  droppedBy,
  executorLabel,
  few,
  phaseCounts,
  phaseMark,
  renderDigest,
} from "./documents.ts";
import { conversationStamp, lastWords } from "./last-words.ts";
import { buildOf, latestAttempt, latestFinal } from "./loop.ts";
import {
  type Ended,
  type Executor,
  type InstalledPlan,
  inForce,
  intermittentAt,
  notRunAt,
  type Objective,
  type ObjectiveState,
  type Phase,
  spikeMark,
} from "./objective.ts";
import {
  askedOf,
  besideOf,
  type ObjectiveSession,
  objectiveHost,
  type Reply,
} from "./objective-host.ts";
import { otherOwner, runningBuild, sessionLock } from "./objective-owner.ts";
import { waitingPlan } from "./objective-planning.ts";
import type { ChatQuestion } from "./objective-questions.ts";
import {
  behindBase,
  behindLines,
  readAtTip,
  STATE_ORDER,
} from "./objective-session.ts";
import {
  executorLock,
  heldSpikes,
  journalEvents,
  loadObjective,
  loadPlan,
  loadRecords,
  loadSpikes,
  type ObjectiveRecords,
  objectiveDir,
  objectiveKeys,
  planningLock,
  type Runs,
  researchLock,
  runsOf,
  slugOf,
  unreadableObjective,
} from "./objective-store.ts";
import {
  decidedCount,
  decidedForYou,
  deliveryLines,
  deliverySays,
  listedLines,
} from "./outcome.ts";
import { loadedObjective } from "./selection.ts";
import {
  attemptJournals,
  attemptSessions,
  discussionSessions,
  objectiveSessions,
} from "./sessions.ts";
import type { Aside } from "./set-aside.ts";
import {
  type Build,
  buildLabel,
  outageLabel,
  type PhaseActivity,
  phaseActivity,
  type Standing,
  type StandingFacts,
  standingOf,
} from "./status.ts";
import {
  digest,
  events,
  lockHeld,
  lockHolder,
  type Repository,
} from "./store.ts";

/**
 * An objective as the `o` view and `/obj status` show it while it lives:
 * each phase's row with what its executor is doing now, the executor itself
 * and the sessions of the agents it runs, and every session the objective
 * ran, for its spend. Sessions are ids, as the journals refer to them; their
 * recordings are under the log root. Read from disk only, so another
 * session's executor reads the same as this one's.
 */

/**
 * A phase's row mark: `✓ done <sha>`, `◌ pending`, `✕ blocked on D7`, and
 * for an active phase what it is doing and who runs it, `● implement ·
 * code-review round 2 · loop`. An active phase whose executor is not running reads
 * `● interrupted`, with the round it reached.
 */
export function phaseRowMark(
  phase: Phase,
  activity: PhaseActivity = {},
  running = true,
): string {
  if (phase.state !== "active") return phaseMark(phase);
  const doing = running ? (activity.stage ?? "starting") : "interrupted";
  const round = activity.round
    ? `code-review round ${activity.round}`
    : undefined;
  const parts = [
    doing === "code-review" && round ? round : doing,
    doing === "code-review" ? undefined : round,
    phase.executor ? executorLabel(phase.executor) : undefined,
  ].filter((part): part is string => part !== undefined);
  return `● ${parts.join(" · ")}`;
}

/** One phase as the `o` view lists it. */
export interface PhaseRow {
  id: string;
  title: string;
  state: Phase["state"];
  /** It was done, and a decision dropped it: a record that counts nowhere. */
  dropped?: true;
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
  /** A live process holds its lock: it runs now. */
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
  /** How many commits its base has that it lacks, as the ref is here. */
  behind?: number;
  /** The other objectives whose phases plan files of its own to come. */
  overlaps: Overlap[];
  /** How the last build ended, unless one runs. */
  ended?: Ended;
  /** The user's approval in advance that stands: up to which phase, and their words. */
  ahead?: ObjectiveRecords["ahead"];
  /** What was decided for the user that still stands: how many, and a line each. */
  decided?: { count: string; lines: string[] };
  /** `verified` (with what a restored one was), or `not verified: 2 defects`. */
  deliverable: string;
  /** What is open of one that is not verified, a line each. */
  unverified: string[];
  planned: boolean;
  phases: PhaseRow[];
  open: { id: string; question: string }[];
  /** Each spike's mark, oldest first: `S1 yes`, `S2 running`. */
  spikes: string[];
  executor?: ExecutorView;
  /** What its session does. */
  standing: Standing;
  /** Its standing's detail whole: all of the question, or why the session ended. */
  says?: string;
  /** The build or the planning pass its standing tells of, and since when that runs. */
  work?: { build?: Build; since?: string };
  /** What else runs beside its conversation, a line each: `spike S2: <question>`. */
  beside: string[];
  /** The last reply in its session's saved conversation: the end of a long one. */
  lastReply?: { at: string; text: string };
  /** This Pi was started in its worktree. */
  loaded: boolean;
  /** This Pi hosts a session of it that runs. */
  hosted: boolean;
  /** The sessions of the agents that ran outside a loop: research, planning, spikes. */
  discussed: string[];
  /**
   * Since when a Pi has it: an agent that started before, and whose recording
   * has no end, died with the Pi that ran it.
   */
  ownedSince?: string;
  /** Every session the objective ran, by id and each once, for its spend. */
  sessions: string[];
}

/** Another objective in progress that plans some of the same files. */
export interface Overlap {
  key: string;
  slug: string;
  title: string;
  files: string[];
}

/** What was read of the objectives, by what it is and whose. */
const kept = new Map<string, { stamp: string; value: unknown }>();
/** What `read` gave for `what`, read again only once `stamp` is another. */
function keep<T>(what: string, stamp: string, read: () => T): T {
  const known = kept.get(what);
  if (known?.stamp === stamp) return known.value as T;
  const value = read();
  kept.set(what, { stamp, value });
  return value;
}

/** The files the phases of `plan` still to be done were planned to change. */
const plannedFiles = (plan: InstalledPlan | undefined): string[] => [
  ...new Set(
    (plan?.phases ?? [])
      .filter((phase) => phase.state !== "done")
      .flatMap((phase) => phase.files.map((f) => path.posix.normalize(f))),
  ),
];

/**
 * The objectives in progress whose phases still to be done plan files that
 * those of `key` plan too. Advice: `files` is what the planner expected, and
 * an ad-hoc phase names none.
 */
export function overlapsOf(
  repo: Repository,
  key: string,
  plan: InstalledPlan | undefined,
): Overlap[] {
  const mine = plannedFiles(plan);
  if (!mine.length) return [];
  return objectiveKeys(repo).flatMap((other) => {
    if (other === key) return [];
    try {
      const { archive, slug, title } = loadObjective(repo, other);
      if (archive) return [];
      const theirs = plannedFiles(loadPlan(repo, other));
      // One of the two may name the directory the other's file is in.
      const files = mine.flatMap((a) =>
        theirs.flatMap((b) =>
          a === b || a.startsWith(`${b}/`)
            ? [a]
            : b.startsWith(`${a}/`)
              ? [b]
              : [],
        ),
      );
      return files.length
        ? [{ key: other, slug, title, files: [...new Set(files)].sort() }]
        : [];
    } catch {
      // One that does not read is said to be so in the list.
      return [];
    }
  });
}
/** The overlaps in a line each, bounded: `<title> (<slug>): a.ts, b.ts and 2 more`. */
export function overlapLines(overlaps: readonly Overlap[]): string[] {
  const shown = overlaps.slice(0, 3).map(({ title, slug, files }) => {
    const name = plainText(title);
    return `${name.length > 60 ? `${name.slice(0, 59)}…` : name} (${slug}): ${few(files, 4)}`;
  });
  const more = overlaps.length - shown.length;
  return more
    ? [...shown, `${more} more objective${more === 1 ? "" : "s"}`]
    : shown;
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
  const running = runningBuild(repo, key) !== undefined;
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

/** Who has the objective and since when, by which its agents' recordings are judged. */
export type ObjectiveOwnership = Pick<ObjectiveView, "executor" | "ownedSince">;

/** That of objective `key` now. */
export function objectiveOwnership(
  repo: Repository,
  key: string,
): ObjectiveOwnership {
  const executor = currentExecutor(repo, key, loadPlan(repo, key));
  const owned = probeOwnership(sessionLock(repo, key));
  return {
    ...(executor ? { executor } : {}),
    ...(owned.beating && owned.owner ? { ownedSince: owned.owner.at } : {}),
  };
}

/**
 * Whether a recording without its `session.end` is of an agent that runs. It
 * reads `running` forever when the Pi that ran the agent died, so it runs only
 * while the Pi that has the objective now had it when the agent started, and
 * one of the executor's only while that runs.
 */
export function recordingRuns(
  agent: Pick<RecordingSummary, "id" | "startedAt">,
  { executor, ownedSince }: ObjectiveOwnership,
): boolean {
  const owned = ownedSince !== undefined && agent.startedAt >= ownedSince;
  return owned && (!executor?.agents.includes(agent.id) || executor.running);
}

/** What the session of objective `key` does, seen from this Pi, which may host it. */
export const objectiveStanding = (
  repo: Repository,
  key: string,
  session = objectiveHost().get(repo, key),
): Standing => standingOf(standingFacts(repo, key, session));

/** What is known of objective `key` for its standing, and all of what it waits for the user with. */
function standingFacts(
  repo: Repository,
  key: string,
  session: ObjectiveSession | undefined,
): StandingFacts & { need?: Need } {
  if (session && !("reason" in session.state)) {
    const [need] = asked(session);
    return { ...sessionFacts(session), question: need?.says, need };
  }
  const here = loadedObjective(repo) === key;
  const owner = otherOwner(repo, key);
  const running =
    (here || owner !== undefined) && runningBuild(repo, key) !== undefined;
  const known = here || owner !== undefined;
  // What is said to run, not what may be taken: see `lockHeld`.
  const planning = known && lockHeld(planningLock(repo, key));
  const build = running ? buildOf(repo, key) : undefined;
  // Why its session ended comes before what that asked.
  const failed = session && !session.stopped && owner === undefined;
  // A plan cannot be answered while a build runs, and is asked about after it.
  const asks = running || planning || failed ? undefined : planAsks(repo, key);
  const need = asks && needOf(asks);
  return {
    session,
    question: need?.says,
    need,
    build,
    planning,
    ...(known ? lockFacts(repo, key) : {}),
    // It has no lock: only the session that runs it says so.
    investigating: here && owner === undefined && investigatingHere(key),
    here: here && owner === undefined,
    owner,
  };
}

/**
 * The spikes of objective `key` that run: a live process holds the lock, and
 * the record says that it runs, so one whose end is being settled is none. The
 * records are read only while a lock is held.
 */
function runningSpikes(repo: Repository, key: string): string[] {
  const held = heldSpikes(repo, key);
  if (held.length === 0) return [];
  try {
    const running = loadSpikes(repo, key).flatMap(({ id, state }) =>
      state === "running" ? [id] : [],
    );
    const turns = turnsBegun(repo, key);
    // A turn takes the lock and then says that it begins. Whoever took it
    // after that settles what a session left of the turn (`sweepSpikes`),
    // with the record still saying that it runs.
    return held.flatMap(({ id, since }) =>
      running.includes(id) && since <= (turns.get(id) ?? "") ? [id] : [],
    );
  } catch {
    // Its records do not read: the list says so.
    return [];
  }
}

/** When the last turn of each spike of objective `key` began, by its journal. */
const turnsBegun = (repo: Repository, key: string): Map<string, string> => {
  const at = objectiveDir(repo, key);
  return keep(
    `turns ${at}`,
    String(written(path.join(at, "journal.jsonl"))),
    () => {
      const begun = new Map<string, string>();
      for (const { type, at, data } of journalEvents(repo, key))
        if (type === "spike-started" || type === "spike-continued")
          begun.set((data as { id: string }).id, at);
      return begun;
    },
  );
};

/** What the locks of objective `key` say runs beside its build and its planning. */
const lockFacts = (
  repo: Repository,
  key: string,
): Pick<StandingFacts, "researching" | "spikes"> => ({
  researching: lockHeld(researchLock(repo, key)),
  spikes: runningSpikes(repo, key),
});

/** Whether this very session investigates for objective `key`, as its wiring says. */
let investigatingHere: (key: string) => boolean = () => false;
/**
 * Has the surfaces ask `read` whether the session of this load investigates
 * for an objective: an investigation holds no lock, so nothing else knows.
 */
export function tellInvestigating(read: (key: string) => boolean): void {
  investigatingHere = read;
}

/** What the plan of an objective whose session is not hosted here waits with. */
function planAsks(repo: Repository, key: string): ChatQuestion | undefined {
  try {
    return waitingPlan(repo, key)?.asks;
  } catch {
    // Its records do not read: the list says so.
    return undefined;
  }
}

/** The session of objective `key` that this Pi hosts, if it runs. */
export const hostedSession = (
  repo: Repository,
  key: string,
): ObjectiveSession | undefined => {
  const session = objectiveHost().get(repo, key);
  return session?.over === false ? session : undefined;
};

/** What a question of a session asks, in a line. */
export const questionTitle = ({
  question,
  record,
}: Pick<OpenQuestion, "question" | "record">): string => {
  const title = typeof record.title === "string" ? record.title : "";
  return plainText(question?.title || title || "A question");
};

/** The most of a question, or of why a session ended, that is shown. */
const WHOLE = 2000;
const whole = (text: string): string => {
  const said = plainText(text).trim();
  return said.length > WHOLE ? `${said.slice(0, WHOLE)}…` : said;
};
/** All a question of a session asks; the document it is about is in the chat. */
const questionText = (asks: OpenQuestion): string => {
  const { question, record } = asks;
  const message = question ? question.message : record.message;
  return whole(
    typeof message === "string" && !question?.document
      ? `${questionTitle(asks)}\n\n${message}`
      : questionTitle(asks),
  );
};

/** One thing of a session that needs the user. */
export interface Need {
  /** No other has it, over every launch. */
  id: string;
  /** In a line. */
  says: string;
  /** All of it, cleaned and bounded, where that is more. */
  text?: string;
}

/** A question in an objective's chat, as what needs the user. */
const needOf = ({ id, title }: ChatQuestion): Need => ({ id, says: title });

/**
 * What `session` asked and waits for the user's answer to, whatever runs
 * meanwhile: its dialogs, oldest first, and then its chat's question. Whatever
 * else comes to wait for one is added here, and every surface says it.
 */
const asked = (session: ObjectiveSession): Need[] =>
  session.up
    ? [
        ...session.questions.map((question) => ({
          id: question.request,
          says: questionTitle(question),
          text: questionText(question),
        })),
        ...askedOf(session).map(needOf),
      ]
    : [];

/**
 * The last reply of `session` as its standing counts it: not while the user is
 * in its room, nor while its worktree is being set up, something runs beside
 * its conversation, or a message of the hub's is about to begin another turn.
 */
const replyOf = (session: ObjectiveSession): Reply | undefined =>
  session.reply &&
  session.state.name === "ready" &&
  besideOf(session).length === 0 &&
  session.queued.length === 0 &&
  currentRoom()?.id !== objectiveDir(session.repo, session.key)
    ? session.reply
    : undefined;

/** What a session this Pi hosts does, but for what it asked. */
const sessionFacts = (session: ObjectiveSession): StandingFacts => ({
  session,
  reply: replyOf(session),
  build: buildOf(session.repo, session.key),
  planning: lockHeld(planningLock(session.repo, session.key)),
  ...lockFacts(session.repo, session.key),
  investigating: besideOf(session).some(({ kind }) => kind === "investigation"),
});

/**
 * What ending the session of objective `key` stops, in a few words each, by
 * what it is: the next build or turn is another one.
 */
export function endsWith(
  repo: Repository,
  key: string,
  session: Pick<ObjectiveSession, "work" | "beside" | "settingUp">,
): Map<unknown, string> {
  const ends = new Map<unknown, string>();
  // No part of `beside`: the session says it as its own state, and its end
  // cuts the setup script off where it is, which may be journaled as one that ran.
  if (session.settingUp) ends.set("provisioning", "the setup of its worktree");
  const build = runningBuild(repo, key);
  if (build !== undefined) {
    const shown = buildOf(repo, key);
    ends.set(build, `its build${shown ? ` (${buildLabel(shown)})` : ""}`);
  }
  for (const { id, what, starts } of besideOf(session))
    if (!starts || build === undefined) ends.set(id, what);
  for (const work of session.work) ends.set(work, work.what);
  return ends;
}

/**
 * The last reply of `session` while it is all the session has to show, read
 * or not: nothing of the objective runs, and its session waits for the user.
 */
export function standingReply(session: ObjectiveSession): Reply | undefined {
  const reply = replyOf(session);
  return reply &&
    standingOf({ ...sessionFacts(session), reply: { ...reply, read: false } })
      .rank === 0
    ? reply
    : undefined;
}

/**
 * What needs the user in `session` now: what it asked, and a reply they have
 * not read. Only for such a reply is anything looked up: one that was read
 * needs nobody, whatever runs.
 */
export const needsOf = (session: ObjectiveSession): Need[] =>
  needsWith(
    session,
    session.reply?.read === false ? standingReply(session) : undefined,
  );

/**
 * The same for `reply`, what `standingReply` said of `session`: for whoever
 * goes by that reply beside the needs, so that both are of one look.
 */
export function needsWith(
  session: ObjectiveSession,
  reply: Reply | undefined,
): Need[] {
  return [
    ...asked(session),
    ...(reply?.read === false ? [{ id: reply.id, says: reply.says }] : []),
  ];
}

/**
 * The objective's view, from its records and the journals its executors write.
 * `moved`: git is asked again only once a ref its answers rest on moved.
 * `logs`: the log root, where its conversation is.
 */
export async function objectiveView(
  exec: Exec,
  repo: Repository,
  key: string,
  {
    moved = false,
    logs = logRoot(),
  }: { moved?: boolean; logs?: string | undefined } = {},
): Promise<ObjectiveView> {
  const read = keep(
    `records ${objectiveDir(repo, key)}`,
    recordsStamp(repo, key),
    () => loadRecords(repo, key),
  );
  const git = answering(exec, repo, read.objective, moved);
  const { records, state } = await readAtTip(git, repo, read);
  const behind = await behindBase(git, repo, records.objective, state);
  const reply = lastWords(key, logs).lastAnswer;
  return {
    ...buildView(repo, key, records, state, behind),
    ...(reply ? { lastReply: { ...reply, text: plainText(reply.text) } } : {}),
  };
}

/** What git answered about each objective, by its records directory. */
const answers = new Map<
  string,
  { stamp: string; given: Map<string, ReturnType<Exec["exec"]>> }
>();
/**
 * `exec` for what is only read about `objective`: with `moved`, the answers
 * given before stand while its refs do. What a recording or the records say
 * changes no answer.
 */
function answering(
  exec: Exec,
  repo: Repository,
  objective: Objective,
  moved: boolean,
): Exec {
  const at = objectiveDir(repo, objective.key);
  const stamp = JSON.stringify(refsOf(repo, objective));
  let known = moved ? answers.get(at) : undefined;
  if (known?.stamp !== stamp) {
    known = { stamp, given: new Map() };
    answers.set(at, known);
  }
  const { given } = known;
  return {
    exec(command, args, options) {
      const asked = JSON.stringify([command, args, options?.cwd]);
      const known = given.get(asked);
      if (known) return known;
      const answer = exec.exec(command, args, options);
      given.set(asked, answer);
      // One that did not come is no answer.
      answer.catch(() => given.delete(asked));
      return answer;
    },
  };
}

/**
 * What the refs are at that say whether `objective` landed, was verified at
 * its tip, and is behind its base. Git moves a ref in a file of its own, or
 * packs it with the others.
 */
function refsOf(
  repo: Repository,
  { branch, base: { ref } }: Pick<Objective, "branch" | "base">,
): unknown[] {
  return [
    written(path.join(repo.commonDir, "packed-refs")),
    ...[
      // The trunk, which a branch lands in.
      "HEAD",
      `refs/heads/${branch}`,
      // Wherever git looks for a base.
      ref,
      `refs/${ref}`,
      `refs/heads/${ref}`,
      `refs/tags/${ref}`,
      `refs/remotes/${ref}`,
      `refs/remotes/${ref}/HEAD`,
    ].map((name) => looseRef(repo, name)),
  ];
}
/** What the file of the ref `name` says, and that of the ref it stands for, as `HEAD` does. */
function looseRef(repo: Repository, name: string, links = 5): unknown {
  try {
    const said = fs
      .readFileSync(path.join(repo.commonDir, name), "utf8")
      .trim();
    const target = /^ref: (.+)$/.exec(said)?.[1];
    return target === undefined || links === 0
      ? said
      : [target, looseRef(repo, target, links - 1)];
  } catch {
    return null;
  }
}

function buildView(
  repo: Repository,
  key: string,
  records: ObjectiveRecords,
  state: ObjectiveState,
  behind?: number,
): ObjectiveView {
  const { objective, plan, decisions, lastBuild } = records;
  const decided = decidedForYou(decisions, lastBuild.earlier);
  const count = decidedCount(decided);
  const at = objectiveDir(repo, key);
  const executor = currentExecutor(repo, key, plan);
  const session = objectiveHost().get(repo, key);
  const facts = standingFacts(repo, key, session);
  const standing = standingOf(facts);
  const says = facts.need?.text ?? standing.detail;
  const owned = probeOwnership(sessionLock(repo, key));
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
      ...(phase.dropped ? { dropped: true as const } : {}),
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
    ...(behind ? { behind } : {}),
    overlaps: objective.archive
      ? []
      : keep(`overlaps ${at}`, plansStamp(repo), () =>
          // Not `records`: a phase may have finished while git was asked.
          overlapsOf(repo, key, loadPlan(repo, key)),
        ),
    ...(lastBuild.ended ? { ended: lastBuild.ended } : {}),
    ...(records.ahead ? { ahead: records.ahead } : {}),
    ...(count === undefined
      ? {}
      : {
          decided: {
            count,
            lines: listedLines(decided),
          },
        }),
    // A verified one never without the checks that did not run for it, nor
    // without those that passed only when run again.
    deliverable: [
      deliverySays(records, executor?.running),
      ...(executor?.running
        ? []
        : [
            notRunAt(records.verification) ?? [],
            intermittentAt(records.verification) ?? [],
          ].flat()),
    ].join(" · "),
    unverified: deliveryLines(records, executor?.running),
    planned: plan !== undefined,
    phases,
    open: decisions
      .filter((d) => d.state === "open")
      .map((d) => ({ id: d.id, question: d.question })),
    spikes: records.spikes.map(spikeMark),
    ...(executor ? { executor } : {}),
    standing,
    ...(says === undefined ? {} : { says: whole(says) }),
    ...workOf(repo, key, facts),
    beside: besideLines(repo, records, session, facts, standing),
    loaded: loadedObjective(repo) === key,
    hosted: hostedSession(repo, key) !== undefined,
    discussed: discussionSessions(repo, key),
    ...(owned.beating && owned.owner ? { ownedSince: owned.owner.at } : {}),
    // Only an attempt that is open names another agent.
    sessions: keep(
      `sessions ${at}`,
      JSON.stringify([
        recordsStamp(repo, key),
        openAttempts(repo, key, plan).map(journalsStamp),
      ]),
      () => objectiveSessions(repo, key),
    ),
  };
}

/** The build or the planning pass in `facts`, since when its lock is held. */
function workOf(
  repo: Repository,
  key: string,
  { build, planning }: StandingFacts,
): Pick<ObjectiveView, "work"> {
  if (!build && !planning) return {};
  const lock = build ? executorLock(repo, key) : planningLock(repo, key);
  const { owner } = probeOwnership(lock);
  return {
    work: {
      ...(build ? { build } : {}),
      ...(owner ? { since: owner.at } : {}),
    },
  };
}

/**
 * What runs beside the conversation of an objective but its build and its
 * planning: its spikes, whichever Pi runs them, and what a session this Pi
 * hosts says of itself.
 */
function besideLines(
  repo: Repository,
  { objective: { key }, spikes }: ObjectiveRecords,
  session: ObjectiveSession | undefined,
  { build, planning }: StandingFacts,
  standing: Standing,
): string[] {
  const turns = runningSpikes(repo, key);
  const running = spikes.filter(({ id }) => turns.includes(id));
  const told = [
    ...running.map(({ id }) => `spike ${id}`),
    ...(planning ? ["the planning"] : []),
  ];
  return [
    ...running.map(({ id, question }) =>
      whole(`spike ${id}: ${question}`).replace(/\s+/g, " "),
    ),
    ...(session && !session.over ? besideOf(session) : [])
      .filter(({ what, starts }) => !told.includes(what) && !(starts && build))
      // What the standing names already is said once.
      .filter(({ kind }) => kind === undefined || kind !== standing.runs)
      .map(({ what }) => plainText(what)),
  ];
}

/**
 * `/obj status`: the objective's digest, with each phase's live mark and a
 * line for the executor: whether it runs, and is `stopping`, as only the session
 * that runs it knows.
 */
export async function liveDigest(
  exec: Exec,
  repo: Repository,
  key: string,
  stopping = false,
  /** For a model, as `renderDigest` has it. */
  forModel = false,
): Promise<string> {
  const { records, state } = await readAtTip(
    exec,
    repo,
    loadRecords(repo, key),
  );
  const shown = buildView(
    repo,
    key,
    records,
    state,
    await behindBase(exec, repo, records.objective, state),
  );
  const marks = new Map(shown.phases.map((row) => [row.id, row.mark]));
  const executor = shown.executor;
  const { waitsFor, outage, decides } = buildOf(repo, key) ?? {};
  const words = executor
    ? [
        executor.label,
        executor.running ? "running" : "interrupted",
        ...(waitsFor === undefined
          ? []
          : [`waits for the checks of ${waitsFor}`]),
        ...(outage ? [outageLabel(outage)] : []),
        ...(decides ? ["decides how to go on"] : []),
        ...(stopping ? ["stopping"] : []),
      ]
    : [];
  const digest = renderDigest(records, state, marks, forModel);
  // Said once: where the digest has it beside the acceptance, the
  // deliverable's line, which the view shows alone, goes without.
  const again = intermittentAt(records.verification);
  const deliverable =
    again && digest.includes(again)
      ? shown.deliverable.replace(` · ${again}`, "")
      : shown.deliverable;
  return [
    digest,
    `Deliverable: ${deliverable}`,
    ...shown.unverified.map((line) => `  ${line}`),
    ...(executor ? [`Executor: ${words.join(" · ")}`] : []),
    ...behindLines(records.objective, shown.behind),
    ...overlapLines(shown.overlaps).map(
      (line) => `Plans the same files as ${line}`,
    ),
  ].join("\n");
}

/** One objective as the `o` view and the picker list it. */
export interface ObjectiveRow {
  key: string;
  title: string;
  /** Its state from the records. */
  state: ObjectiveState;
  /** `2/5` phases done; none without a plan. */
  progress?: string;
  /** What its session does. */
  standing: Standing;
  /** The objective of the conversation the user is in. */
  current: boolean;
  /** This Pi was started in its worktree. */
  loaded: boolean;
  /** This Pi hosts a session of it that runs. */
  hosted: boolean;
}

export interface ObjectiveListing {
  /** Who needs the user first, then what runs, then the rest by state. */
  objectives: ObjectiveRow[];
  archived: number;
  /** How many have records that do not read. */
  unreadable: number;
}

/**
 * What was read of an objective, good while none of its records moved: what
 * they and git say. What its locks add to its state is no part of it
 * (`stateWith`), so a lock that comes or goes asks git nothing and is kept
 * under no stamp.
 */
interface Read {
  stamp: string;
  row?: {
    said: Pick<ObjectiveRow, "key" | "title" | "progress">;
    stateWith: (runs: Runs) => ObjectiveState;
  };
  archived?: boolean;
}
const read = new Map<string, Read>();

const RECORDS = [
  "objective.json",
  "decisions.json",
  "plan.json",
  "report.json",
  // Every write is journaled, those of the other files too.
  "journal.jsonl",
];
/** When the records of `key` last moved, and its branch, which may be due for acceptance then. */
const recordsStamp = (repo: Repository, key: string): string =>
  [
    ...RECORDS.map((name) => path.join(objectiveDir(repo, key), name)),
    path.join(repo.commonDir, "refs/heads/feature", slugOf(key)),
  ]
    .map(written)
    .join();
/** When a plan, or what it is a plan for, last moved in any objective. */
const plansStamp = (repo: Repository): string =>
  objectiveKeys(repo)
    .flatMap((key) => [
      key,
      ...["objective.json", "plan.json"].map((name) =>
        written(path.join(objectiveDir(repo, key), name)),
      ),
    ])
    .join();

/**
 * Every objective of the repository, whoever runs it. `moved`: reads again
 * only the objectives whose records or branch moved since; whether a branch
 * landed is then as it was.
 */
export async function objectiveListing(
  exec: Exec,
  repo: Repository,
  { moved = false }: { moved?: boolean } = {},
): Promise<ObjectiveListing> {
  const loaded = loadedObjective(repo);
  const { visiting } = objectiveHost();
  const listing: ObjectiveListing = {
    objectives: [],
    archived: 0,
    unreadable: 0,
  };
  for (const key of objectiveKeys(repo).reverse()) {
    const at = objectiveDir(repo, key);
    const stamp = recordsStamp(repo, key);
    let known = moved ? read.get(at) : undefined;
    if (known?.stamp !== stamp) {
      known = { stamp, ...(await readRow(exec, repo, key)) };
      read.set(at, known);
    }
    if (known.row)
      listing.objectives.push({
        ...known.row.said,
        // The locks are looked at now, once, and are no part of what is kept.
        state: known.row.stateWith(runsOf(repo, key)),
        standing: objectiveStanding(repo, key),
        current: visiting === undefined ? key === loaded : at === visiting,
        loaded: key === loaded,
        hosted: hostedSession(repo, key) !== undefined,
      });
    else if (known.archived) listing.archived++;
    else listing.unreadable++;
  }
  const order = ({ standing, state }: ObjectiveRow) =>
    standing.rank * STATE_ORDER.length + STATE_ORDER.indexOf(state);
  listing.objectives.sort((a, b) => order(a) - order(b));
  return listing;
}

async function readRow(
  exec: Exec,
  repo: Repository,
  key: string,
): Promise<Pick<Read, "row" | "archived">> {
  try {
    if (loadObjective(repo, key).archive) return { archived: true };
    const { records, stateWith } = await readAtTip(
      exec,
      repo,
      loadRecords(repo, key),
    );
    const counts = records.plan && phaseCounts(records.plan.phases);
    return {
      row: {
        said: {
          key,
          title: records.objective.title,
          ...(counts ? { progress: `${counts.done}/${counts.total}` } : {}),
        },
        stateWith,
      },
    };
  } catch {
    return { archived: unreadableObjective(repo, key)?.archived === true };
  }
}

/** What a surface that follows the objectives shows now. */
export interface Shown {
  /** The one it shows in detail, whose agents' recordings count too. */
  detail?: string;
}
/** Who follows, by what they show, with what each does at every look. */
const followers = new Map<() => Shown, (() => void) | undefined>();
/** What the surfaces read, hashed; the session's tick publishes it. */
const signal = defineStore<string>("");

/**
 * Calls `listener` whenever something changed that an objective surface
 * reads, for as long as it is open; returns how to stop that. Nothing is
 * looked at while nobody follows. `looked` is called after every look, changed
 * or not, about once a second: a clock on screen goes on by it.
 */
export function followObjectives(
  listener: () => void,
  shown: () => Shown,
  looked?: () => void,
): () => void {
  // What changed since somebody last looked counts as a change.
  if (followers.size === 0) signal.set("");
  followers.set(shown, looked);
  const stop = signal.subscribe(listener);
  return () => {
    followers.delete(shown);
    stop();
  };
}

/** When `file` was last written and how long it is, or null without one. */
function written(file: string): string | null {
  try {
    const { mtimeMs, size } = fs.statSync(file);
    return `${mtimeMs}:${size}`;
  } catch {
    return null;
  }
}

/**
 * A digest of what the objective surfaces read: of every objective when its
 * records or its branch moved, who holds its locks, those of its research and its spikes
 * included, and where its build is, of the sessions
 * this Pi hosts what they do, and of those in `details` the refs git is asked
 * about, the conversation (which file it is, by a stat of the log root, and how
 * that file stands), the journals
 * of the active phases, which hold the references to their agents' sessions,
 * and each referenced recording under the log root `logs` that has not ended.
 * Stats only, and a plan or a journal only for what is built or in detail.
 */
export function objectiveSignature(
  repo: Repository,
  details: readonly string[] = [],
  logs: string | undefined = logRoot(),
): string {
  const parts: unknown[] = objectiveHost()
    .all()
    .map((session) => [
      session.key,
      session.generation,
      session.state,
      session.over,
      session.command ?? session.busy,
      asked(session)[0],
      replyOf(session),
      besideOf(session),
    ]);
  for (const key of objectiveKeys(repo)) {
    parts.push(key, recordsStamp(repo, key));
    for (const lock of [
      sessionLock(repo, key),
      executorLock(repo, key),
      planningLock(repo, key),
    ]) {
      const { verdict, beating, owner } = probeOwnership(lock);
      parts.push(verdict, beating, owner?.token);
    }
    // As the surfaces read them: what does not read as a lock is nobody's.
    parts.push(
      buildOf(repo, key),
      lockHolder(researchLock(repo, key))?.token,
      heldSpikes(repo, key),
    );
  }
  // What the session of this load says of the objective loaded in it.
  const loaded = loadedObjective(repo);
  parts.push(loaded !== undefined && investigatingHere(loaded));
  for (const key of details) parts.push(detailSignature(repo, key, logs));
  return digest(parts);
}

/**
 * The attempts an agent may still be spawned in: the newest of each active
 * phase, and of the final acceptance.
 */
function openAttempts(
  repo: Repository,
  key: string,
  plan: InstalledPlan | undefined,
): string[] {
  return [
    ...(plan?.phases ?? [])
      .filter((phase) => phase.state === "active")
      .map((phase) => latestAttempt(repo, key, phase.id)),
    latestFinal(repo, key),
  ].filter((attempt) => attempt !== undefined);
}
/** Which workflow journals the attempt at `dir` has; a new reference is a line in one. */
const journalsStamp = (dir: string): unknown[] => [
  dir,
  attemptJournals(dir).map((file) => [path.basename(file), written(file)]),
];

function detailSignature(
  repo: Repository,
  key: string,
  logs: string | undefined,
): unknown[] {
  let plan: InstalledPlan | undefined;
  let refs: unknown[] = [];
  try {
    refs = refsOf(repo, loadObjective(repo, key));
    plan = loadPlan(repo, key);
  } catch {
    // Watched by the records it is to have.
  }
  // The discussion's agents are referenced by the objective's journal,
  // watched with the records.
  const sessions = new Set(discussionSessions(repo, key));
  const parts: unknown[] = [refs, conversationStamp(key, logs)];
  for (const dir of openAttempts(repo, key, plan)) {
    parts.push(journalsStamp(dir), written(path.join(dir, "events.jsonl")));
    for (const session of attemptSessions(dir)) sessions.add(session);
  }
  // The size and mtime of each referenced recording that has not ended:
  // nothing else moves when a running agent writes.
  parts.push(
    logs ?? null,
    logs === undefined ? [] : recordingsSignature(logs, sessions),
  );
  return parts;
}

/** Tells who follows the objectives when something changed. */
export function refreshObjectives(
  repo: Repository,
  logs: string | undefined = logRoot(),
): void {
  if (followers.size === 0) return;
  const details = [...followers.keys()].flatMap(
    (shown) => shown().detail ?? [],
  );
  signal.set(objectiveSignature(repo, details, logs));
  for (const looked of [...followers.values()]) looked?.();
}

/** Forgets what was read: a new session starts from scratch. */
export function resetObjectives(): void {
  signal.set("");
  read.clear();
  kept.clear();
  answers.clear();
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
    ...(phase.dropped
      ? [
          `This phase was ${droppedBy(phase)}. Its work is no part of the delivery`,
        ]
      : []),
    ...(stage ? [`Agent step · ${stage.key}`] : []),
    ...inForce(records.decisions)
      .filter(
        (d) =>
          phase.decisions.includes(d.id) ||
          d.id === phase.blockedOn ||
          d.id === phase.dropped ||
          d.source.startsWith(`${id} `),
      )
      .map((d) => `${d.id} · ${d.question} ${whole(d.decision ?? "Open")}`),
    ...phase.acceptance.map((c) => `${c.id} · ${commandLine(c)}`),
    ...(review?.checks ?? [])
      .filter((c) => !c.ok)
      .map((c) => `✕ ${c.id}\n${c.detail.slice(-4000)}`),
    ...(row?.unresolved ?? []).map(
      (f) => `${f.id} · ${f.location} · ${f.rationale}`,
    ),
    ...(row?.outputs ?? []).map((o) => `${o.check} · ${o.directory}`),
  ];
  // A phase that was set aside has its work on a ref, and none in the worktree.
  const commit =
    phase.commit ??
    (phase.state === "blocked"
      ? (
          history.findLast((e) => e.type === "set-aside")?.data as
            | Aside
            | undefined
        )?.commit
      : undefined);
  if (commit || phase.state === "active") {
    const diff = await exec.exec(
      "git",
      commit
        ? [
            "show",
            "--format=short",
            "--no-ext-diff",
            "--no-color",
            commit,
            "--",
          ]
        : ["diff", "--no-ext-diff", "--no-color", "HEAD", "--"],
      { cwd: records.objective.worktree },
    );
    if (diff.code !== 0)
      lines.push(
        commit && diff.stderr.includes("bad object")
          ? `Commit ${commit.slice(0, 7)} is not in this repository any more: the branch was rebased since`
          : diff.stderr,
      );
    else if (diff.stdout)
      lines.push(
        diff.stdout.length > 32000
          ? `${diff.stdout.slice(0, 32000)}\n…`
          : diff.stdout,
      );
  }
  return lines;
}
