import * as fs from "node:fs";
import * as path from "node:path";
import {
  durableAppend,
  durableDirectory,
  probeOwnership,
  readDurableLines,
  withLock,
} from "../../core/execution/api.ts";
import { scratchName } from "../../core/worktree/api.ts";
import { type ChecksRead, projectCommands, readChecks } from "./checks.ts";
import { VERSION, validate } from "./contracts.ts";
import {
  renderDecisions,
  renderObjective,
  renderPhases,
  renderReport,
  renderSpec,
  renderSpike,
} from "./documents.ts";
import {
  type AdHocPhase,
  type Archive,
  addPhase,
  assertDecisions,
  assertInstalledPlan,
  assertObjective,
  type BaselineEntry,
  baselineEntrySchema,
  baselineSchema,
  citedDigests,
  type Decision,
  decisionsSchema,
  degrade,
  emptyReport,
  type InstalledPlan,
  type Intermittent,
  idNumber,
  installedPlanSchema,
  intentDigest,
  type JournalEvent,
  type JournalPayload,
  type JournalType,
  keptPhases,
  type NotRun,
  nextId,
  numberedLists,
  type Objective,
  type ObjectiveInvestigation,
  type ObjectiveReport,
  type ObjectiveState,
  objectiveInvestigationSchema,
  objectiveKey,
  objectiveKeySchema,
  objectiveReportSchema,
  objectiveSchema,
  objectiveState,
  type Phase,
  type PhaseChange,
  type PlanDraft,
  type PlanReview,
  type Proposal,
  planReviewSchema,
  proposalSchema,
  RESAVE,
  type Research,
  refreshFollowUps,
  researchSchema,
  restore,
  type Spike,
  saveFailure,
  spikeLine,
  spikeSchema,
  transitionPhase,
  type Verification,
  validateJournalEvent,
  verificationOf,
} from "./objective.ts";
import { type LastBuild, lastBuildOf } from "./outcome.ts";
import { sayRefusals, validatePlan } from "./plan-validation.ts";
import { refusal, refusals } from "./refusals.ts";
import {
  atomicText,
  digest,
  lockHeld,
  lockHolder,
  type Repository,
  readJson,
  writeJson,
} from "./store.ts";

/**
 * Objectives on disk, under `<root>/.orca/pi/objectives/<key>/`. Every write
 * goes through here, validates the record it writes, journals what changed,
 * and re-renders the four documents. Its writers are the session that owns
 * the objective and the executor it runs: its callers see to that
 * (`objective-owner.ts`), nothing here does.
 */

function objectivesRoot(repo: Repository): string {
  return path.join(repo.storage, "objectives");
}
export function objectiveDir(repo: Repository, key: string): string {
  validate(objectiveKeySchema, key, "objective key");
  return path.join(objectivesRoot(repo), key);
}
const file = (repo: Repository, key: string, name: string) =>
  path.join(objectiveDir(repo, key), name);
const proposalFile = (repo: Repository, key: string, n: number) =>
  file(repo, key, path.join("plan", `proposed-${n}.json`));
const reviewFile = (repo: Repository, key: string, n: number) =>
  file(repo, key, path.join("plan", `review-${n}.json`));

/** Every objective's key, oldest first (keys start with their creation time). */
/** The lock the loop holds over an objective, heartbeat included. */
export function executorLock(repo: Repository, key: string): string {
  return path.join(objectiveDir(repo, key), "executor");
}
/** The lock a planning pass holds over an objective, until its plan waits for the user. */
export function planningLock(repo: Repository, key: string): string {
  return path.join(objectiveDir(repo, key), "planning-owner");
}
/** The lock the one research pass of an objective holds, for as long as it works. */
export function researchLock(repo: Repository, key: string): string {
  return path.join(objectiveDir(repo, key), "research-owner");
}
export function objectiveKeys(repo: Repository): string[] {
  const root = objectivesRoot(repo);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() &&
        validateKey(e.name) &&
        fs.existsSync(path.join(root, e.name, "objective.json")),
    )
    .map((e) => e.name)
    .sort();
}
function validateKey(key: string): boolean {
  try {
    validate(objectiveKeySchema, key, "objective key");
    return true;
  } catch {
    return false;
  }
}

export function journal<T extends JournalType>(
  repo: Repository,
  key: string,
  type: T,
  data: JournalPayload<T>,
): void {
  withRecords(repo, key, () => {
    const directory = objectiveDir(repo, key);
    durableDirectory(directory);
    durableAppend(
      path.join(directory, "journal.jsonl"),
      validateJournalEvent(
        { version: VERSION, at: new Date().toISOString(), type, data },
        "objective event",
      ),
    );
  });
}
/** The objective's journal; a corrupt line throws, a torn tail is left out. */
export function journalEvents(repo: Repository, key: string): JournalEvent[] {
  const journalFile = file(repo, key, "journal.jsonl");
  if (!fs.existsSync(journalFile)) return [];
  return readDurableLines(journalFile).records.map((value) =>
    validateJournalEvent(value, journalFile),
  );
}

export function loadObjective(repo: Repository, key: string): Objective {
  const objective = readJson(
    file(repo, key, "objective.json"),
    objectiveSchema,
  );
  if (objective.key !== key)
    throw new Error(`Objective ${key} records key ${objective.key}`);
  assertObjective(objective);
  return objective;
}
export function loadDecisions(repo: Repository, key: string): Decision[] {
  const { decisions } = readJson(
    file(repo, key, "decisions.json"),
    decisionsSchema,
  );
  assertDecisions(decisions);
  return decisions;
}
export function loadPlan(
  repo: Repository,
  key: string,
): InstalledPlan | undefined {
  const planFile = file(repo, key, "plan.json");
  if (!fs.existsSync(planFile)) return undefined;
  const plan = readJson(planFile, installedPlanSchema);
  assertInstalledPlan(plan);
  return plan;
}
export function loadReport(repo: Repository, key: string): ObjectiveReport {
  return readJson(file(repo, key, "report.json"), objectiveReportSchema);
}
/** The checks accepted as red at the objective's base: `baseline.json`, or none. */
export function loadBaseline(repo: Repository, key: string): BaselineEntry[] {
  const baselineFile = file(repo, key, "baseline.json");
  return fs.existsSync(baselineFile)
    ? readJson(baselineFile, baselineSchema).entries
    : [];
}
/** Where the records lock of objective `key` is taken. */
function recordsLock(repo: Repository, key: string): string {
  return path.join(objectiveDir(repo, key), "records");
}
/** The records locks this process holds, by path, with how deep. */
const holding = new Map<string, number>();
/**
 * Runs `act` holding the records lock of objective `key`: the lock every
 * write of the objective's intent (`updateObjective`, `saveDecision`) and of
 * its plan takes, across processes. Whoever reads the records to decide
 * something and then acts on it (installs the plan it validated, freezes an
 * attempt's contract and activates its phase, settles a final acceptance)
 * does both inside one call, so what it decided on is what it acted on: no
 * other session's edit lands between the two.
 *
 * `act` is synchronous, so the lock is never held across an await, an agent
 * or a question to the user, and no two locks are ever waited on in a
 * cycle: the executor and planning locks are taken before it and never
 * inside it. It is reentrant: the store's own writers take it again. A
 * Every append to the objective's journal takes it too (`journal`), whoever
 * the writer is: the journal has one writer at a time. A
 * holder in another process is waited for briefly, since it holds the lock
 * for one read and write; one that never lets go is refused by name.
 */
export function withRecords<T>(
  repo: Repository,
  key: string,
  act: () => T extends Promise<unknown> ? never : T,
  /** How long a holder in another process is waited for. */
  wait?: number,
): T {
  const directory = recordsLock(repo, key);
  const depth = holding.get(directory) ?? 0;
  // No such objective: whatever `act` reads says so.
  if (depth > 0 || !fs.existsSync(objectiveDir(repo, key))) {
    holding.set(directory, depth + 1);
    try {
      return act();
    } finally {
      if (depth) holding.set(directory, depth);
      else holding.delete(directory);
    }
  }
  return withLock(
    directory,
    `Objective ${key} is being written by another session. Try again.`,
    () => {
      holding.set(directory, 1);
      try {
        return act();
      } finally {
        holding.delete(directory);
      }
    },
    wait,
  );
}
/** The digest a proposal's `basis` records: of the installed plan, or null. */
export function planDigest(plan: InstalledPlan | undefined): string | null {
  return plan ? digest(plan) : null;
}
/** The numbers of the proposals on disk, ascending. */
export function proposalNumbers(repo: Repository, key: string): number[] {
  const directory = file(repo, key, "plan");
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .flatMap((name) => {
      const match = /^proposed-([1-9][0-9]*)\.json$/.exec(name);
      return match ? [Number(match[1])] : [];
    })
    .sort((a, b) => a - b);
}
export function loadProposal(
  repo: Repository,
  key: string,
  n: number,
): Proposal {
  const proposal = readJson(proposalFile(repo, key, n), proposalSchema);
  if (proposal.number !== n)
    throw new Error(`Proposal ${n} records number ${proposal.number}`);
  return proposal;
}
export function loadReview(
  repo: Repository,
  key: string,
  n: number,
): PlanReview | undefined {
  const reviewPath = reviewFile(repo, key, n);
  return fs.existsSync(reviewPath)
    ? readJson(reviewPath, planReviewSchema)
    : undefined;
}
/**
 * The newest proposal not yet installed: newer than the installed plan's.
 * It stays pending until the user has it installed, so the objective lists as `planning`.
 */
export function pendingProposal(
  repo: Repository,
  key: string,
  plan = loadPlan(repo, key),
): number | undefined {
  const latest = proposalNumbers(repo, key).at(-1);
  return latest !== undefined && latest > (plan?.proposal ?? 0)
    ? latest
    : undefined;
}

/**
 * What a build of objective `key` that gets ready goes by: another as soon as a
 * plan or a proposal is, or a planning pass ended, whose plan the user has not
 * seen yet.
 */
export function planSeen(repo: Repository, key: string): string {
  const plan = loadPlan(repo, key);
  return digest([
    key,
    planDigest(plan),
    pendingProposal(repo, key, plan) ?? null,
    journalEvents(repo, key).filter(({ type }) => type === "planning-ended")
      .length,
  ]);
}

/**
 * What the user ordered: their words, which message of theirs that is, and
 * how far the objective's journal had come as they gave it
 * (`journalPosition`). That order of things is the journal's own: times tie,
 * and clocks move.
 */
export interface Order {
  words: string;
  message: string;
  at: number;
}
/** The same with the phase that a build by it is to stop after, if they named one. */
export type BuildOrder = Order & { until?: string };
/** An order as it holds, with every phase that no build by it goes past (`limitsOf`). */
export type StandingOrder = BuildOrder & { limits: string[] };

/**
 * How far the journal of objective `key` has come: what happens next is at this
 * place of `journalEvents`. Counted and not read: every message of the user's
 * asks it of every objective.
 */
export function journalPosition(repo: Repository, key: string): number {
  const journalFile = file(repo, key, "journal.jsonl");
  if (!fs.existsSync(journalFile)) return 0;
  return fs.readFileSync(journalFile, "utf8").split("\n").length - 1;
}

const of = <T extends JournalType>(event: JournalEvent | undefined, type: T) =>
  event?.type === type ? (event.data as JournalPayload<T>) : undefined;
/** The user's approval of a plan that `event` records, of one that waits or in advance. */
const approvalOf = (event: JournalEvent | undefined) =>
  of(event, "approved-ahead") ?? of(event, "plan-answered");
/**
 * Why an order of the user's holds no more, by the journal `history`: this is
 * the one rule of every way that installs a plan or starts a build. Since they
 * gave it, they took back what they had ordered or stopped what it was for; or
 * another message approved a plan, which is their later word, whatever came of
 * it; or this one did, and is used, since that plan was installed.
 *
 * A message orders once: what it approved counts from there, however late it
 * comes again. What it stops before that, it does not take back itself ("stop
 * that, and build this"). Where it meets another's approval, each sent before
 * the other was recorded, which of the two they said last is not known: one
 * that names a phase to stop after holds beside the other, within the limits of
 * both (`limitsOf`), and is not used up before a build has begun.
 * `installed` is the proposal the installed plan is:
 * where the journal was cut off before it said so, the approval recorded of it
 * does. For what only `builds`, the plan this very message had installed is
 * still the same order, until a build of it began.
 */
export function voidedBy(
  history: readonly JournalEvent[],
  { message, at, until }: Omit<BuildOrder, "words">,
  installed?: number,
  builds = false,
): "answered" | "taken back" | undefined {
  const first = history.findIndex(
    (event) => approvalOf(event)?.message === message,
  );
  const approved = first < 0 ? history.length : first;
  const shown = history
    .map((event) => of(event, "plan-presented"))
    .findLast((one) => one?.proposal === installed);
  /** Whether it is this message that approved the plan whose installation comes next. */
  let mine = false;
  for (let i = Math.min(at, approved); i < history.length; i++) {
    const event = history[i];
    const withdrawn = of(event, "ahead-withdrawn");
    if (withdrawn && (withdrawn.message !== message || i > approved))
      return "taken back";
    const given = approvalOf(event);
    if (
      given &&
      given.message !== message &&
      (until === undefined || (given.at ?? i) > approved)
    )
      return "answered";
    const answer = of(event, "plan-answered");
    if (answer) mine = answer.message === message;
    if (
      event?.type !== "plan-installed" &&
      (!answer || answer.question !== shown?.question)
    )
      continue;
    const begun = history.slice(i).some((e) => e.type === "executor-started");
    if (!builds || begun || (!mine && until === undefined)) return "answered";
  }
  return undefined;
}
/** The same of `order` as objective `key` stands now. */
export const orderVoided = (
  repo: Repository,
  key: string,
  order: Omit<BuildOrder, "words">,
  builds = false,
) =>
  voidedBy(
    journalEvents(repo, key),
    order,
    loadPlan(repo, key)?.proposal,
    builds,
  );
/**
 * Every phase that no build by this order goes past, by the journal `history`:
 * the one it names, all that its message named before, whatever it approved or
 * started and whatever came of that, and those of the messages it met
 * (`voidedBy`). Which one comes first is the plan's to say (`firstLimit`): it
 * may put its phases in any order, and need not be there yet. Only a later
 * message of the user's lifts them.
 */
const limitsIn = (
  history: readonly JournalEvent[],
  { message, at, until }: Omit<BuildOrder, "words">,
): string[] => {
  const named = history.flatMap((event, i) => {
    const given = approvalOf(event) ?? of(event, "build-limit");
    return given?.until && (i >= at || given.message === message)
      ? [given.until]
      : [];
  });
  return [...new Set([...named, ...(until === undefined ? [] : [until])])];
};
export const limitsOf = (
  repo: Repository,
  key: string,
  order: Omit<BuildOrder, "words">,
): string[] => limitsIn(journalEvents(repo, key), order);
/**
 * Writes down the phase after which `order` has a build stop, if it names one,
 * and returns its `limitsOf`: before anything that may fail, so that no other
 * try by the same message goes further.
 */
export const limitBuild = (
  repo: Repository,
  key: string,
  { message, at, until }: Omit<BuildOrder, "words">,
): string[] =>
  withRecords(repo, key, () => {
    if (
      until !== undefined &&
      !limitsOf(repo, key, { message, at }).includes(until)
    )
      journal(repo, key, "build-limit", { message, at, until });
    return limitsOf(repo, key, { message, at });
  });
/** Refuses an `order` of the user's of objective `key` that holds no more (`voidedBy`). */
export function assertHolds(
  repo: Repository,
  key: string,
  order: Omit<BuildOrder, "words">,
  builds = false,
): void {
  const how = orderVoided(repo, key, order, builds);
  if (how)
    throw refusal(
      how === "answered" ? refusals.wordUsed : refusals.wordTakenBack,
    );
}

/**
 * The approval in advance that stands by the journal `history`: the last one,
 * unless it is `voidedBy` what came after it. A plan that failed, went out of
 * date or was refused leaves it.
 */
export function aheadOf(
  history: readonly JournalEvent[],
  installed: number | undefined,
): StandingOrder | undefined {
  const last = history.findLastIndex(({ type }) => type === "approved-ahead");
  const given = of(history[last], "approved-ahead");
  if (!given) return undefined;
  const order = { ...given, at: given.at ?? last + 1 };
  return voidedBy(history, order, installed)
    ? undefined
    : { ...order, limits: limitsIn(history, order) };
}
export const approvedAhead = (
  repo: Repository,
  key: string,
): StandingOrder | undefined =>
  aheadOf(journalEvents(repo, key), loadPlan(repo, key)?.proposal);
/**
 * Records that the user approved the next plan of objective `key`, in place
 * of what they said of it before, and returns what stands: of the same message
 * again, what it recorded, with one more phase to stop after if it names one.
 * Only for words of theirs, which the caller has seen to (`userOrder`). Throws
 * when the order holds no more.
 */
export function approveAhead(
  repo: Repository,
  key: string,
  order: BuildOrder,
): StandingOrder {
  return withRecords(repo, key, () => {
    if (loadObjective(repo, key).archive)
      throw new Error(`Objective ${key} is archived`);
    assertHolds(repo, key, order);
    const { words, message, at, until } = order;
    const given = {
      words,
      message,
      at,
      ...(until === undefined ? {} : { until }),
    };
    const stands = approvedAhead(repo, key);
    if (
      stands?.message !== message ||
      (until !== undefined && !stands.limits.includes(until))
    )
      journal(repo, key, "approved-ahead", given);
    return (
      approvedAhead(repo, key) ?? {
        ...given,
        limits: limitsOf(repo, key, given),
      }
    );
  });
}
/**
 * Takes back what the user has ordered until now, what is still on its way
 * here included; whether an approval in advance stood. By `message`, when it
 * is a tool that does so for them.
 */
export const withdrawAhead = (
  repo: Repository,
  key: string,
  message?: string,
): boolean =>
  withRecords(repo, key, () => {
    const stood = approvedAhead(repo, key) !== undefined;
    journal(
      repo,
      key,
      "ahead-withdrawn",
      message === undefined ? {} : { message },
    );
    return stood;
  });
/**
 * The same as a part of a stop, once whatever runs was stopped in memory: a
 * write that fails keeps nothing running, and is told as `failed`.
 */
export function tookBack(
  repo: Repository,
  key: string,
  message?: string,
): { stood: boolean; failed?: string } {
  try {
    return { stood: withdrawAhead(repo, key, message) };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return {
      stood: false,
      failed: `An approval in advance may still stand: that it is taken back could not be recorded (${why}). Ask again to take it back`,
    };
  }
}

/**
 * What the user wants changed in the plan there is, by the journal `history`:
 * all since the last plan that was made. A pass that another took the place
 * of, or that came to nothing, answered none of it.
 */
export function wantedBy(history: readonly JournalEvent[]): string[] {
  const made = history.findLastIndex((e) => e.type === "proposal-reviewed");
  return history
    .slice(made + 1)
    .flatMap((event) => of(event, "proposal-feedback")?.feedback ?? []);
}

/** Everything the objective's state, digest and documents read. */
export interface ObjectiveRecords {
  objective: Objective;
  decisions: Decision[];
  plan?: InstalledPlan;
  /** The pending proposal's number, if any. */
  proposal?: number;
  report: ObjectiveReport;
  /** The checks accepted as red at the objective's base. */
  baseline: BaselineEntry[];
  /** Where the final acceptance stands, as the journal has it. */
  verification: Verification;
  /** The objective's spikes, oldest first. */
  spikes: Spike[];
  /** How the last build ended, and what was decided before it. */
  lastBuild: LastBuild;
  /** The user's approval of the next plan, while it stands. */
  ahead?: StandingOrder;
  /** What they want changed in the plan there is, and none that was made since has answered. */
  wanted?: string[];
}
export function loadRecords(repo: Repository, key: string): ObjectiveRecords {
  const plan = loadPlan(repo, key);
  const proposal = pendingProposal(repo, key, plan);
  const objective = loadObjective(repo, key);
  const decisions = loadDecisions(repo, key);
  const history = journalEvents(repo, key);
  const ahead = aheadOf(history, plan?.proposal);
  const wanted = wantedBy(history);
  return {
    objective,
    decisions,
    ...(plan ? { plan } : {}),
    ...(proposal !== undefined ? { proposal } : {}),
    report: loadReport(repo, key),
    baseline: loadBaseline(repo, key),
    verification: verificationOf(
      plan,
      history,
      intentDigest(objective, decisions, plan),
    ),
    spikes: loadSpikes(repo, key),
    lastBuild: lastBuildOf(history),
    ...(ahead ? { ahead } : {}),
    ...(wanted.length ? { wanted } : {}),
  };
}
/** What the locks of an objective say runs on it, which its state reads beside the records. */
export interface Runs {
  planning: boolean;
  researching: boolean;
}
/**
 * That of objective `key` now: two stats, and no more while neither lock is
 * there. A lock that an older build left is nobody at work.
 */
export const runsOf = (repo: Repository, key: string): Runs => ({
  planning: lockHeld(planningLock(repo, key)),
  researching: lockHeld(researchLock(repo, key)),
});
/**
 * The derived state. `merged` (branch in the trunk) is git's to say, and
 * `runs` the locks': without it nothing runs.
 */
export function stateOf(
  records: ObjectiveRecords,
  merged = false,
  runs?: Runs,
): ObjectiveState {
  return objectiveState({
    objective: records.objective,
    decisions: records.decisions,
    plan: records.plan,
    proposed: records.proposal !== undefined,
    merged,
    verify: records.verification.pending,
    ...runs,
  });
}

/**
 * The preflight: every record the objective holds, read against this
 * build's schemas, every proposal and plan review, the research and the
 * investigations included. Every writer here calls it before it changes
 * anything, and so does whatever is about to act on the objective outside
 * this file (open it, archive it, plan it, build it, research it), before
 * its first write, Git operation or agent. A record that cannot be read,
 * one of another version say, refuses the whole act rather than half of it.
 */
export function readableRecords(
  repo: Repository,
  key: string,
): ObjectiveRecords {
  const records = loadRecords(repo, key);
  for (const n of proposalNumbers(repo, key)) loadProposal(repo, key, n);
  const plans = file(repo, key, "plan");
  if (fs.existsSync(plans))
    for (const name of fs.readdirSync(plans)) {
      const match = /^review-([1-9][0-9]*)\.json$/.exec(name);
      if (match) loadReview(repo, key, Number(match[1]));
    }
  loadResearch(repo, key);
  loadInvestigations(repo, key);
  loadSpikes(repo, key);
  return records;
}

/** Re-renders `objective.md`, `spec.md`, `decisions.md`, `phases.md` and `report.md`. */
export function renderDocuments(repo: Repository, key: string): void {
  const records = loadRecords(repo, key);
  const write = (name: string, markdown: string) =>
    atomicText(file(repo, key, name), markdown);
  write("objective.md", renderObjective(records.objective));
  write("spec.md", renderSpec(records.objective));
  write("decisions.md", renderDecisions(records.decisions));
  write("phases.md", renderPhases(records.plan));
  write("report.md", renderReport(records.report, records));
}

export interface ObjectiveInit {
  slug: string;
  title: string;
  /** What the user asked for, as given: kept, never rewritten. */
  idea: string;
  base: { ref: string; commit: string };
  /** The objective worktree's absolute path. */
  worktree: string;
  now?: Date;
}
/**
 * Writes a new objective's records: `objective.json` with an empty outcome,
 * no decisions, an empty report. Refuses a key already taken.
 */
export function createObjective(
  repo: Repository,
  init: ObjectiveInit,
): Objective {
  const now = init.now ?? new Date();
  const key = objectiveKey(init.slug, now);
  const directory = objectiveDir(repo, key);
  if (fs.existsSync(directory))
    throw new Error(`Objective ${key} already exists`);
  const at = now.toISOString();
  const objective = validate(
    objectiveSchema,
    {
      version: VERSION,
      key,
      slug: init.slug,
      title: init.title,
      idea: init.idea,
      createdAt: at,
      updatedAt: at,
      base: init.base,
      branch: `feature/${init.slug}`,
      worktree: init.worktree,
      outcome: "",
      requirements: [],
      nonGoals: [],
      constraints: [],
      design: [],
      requirementSequence: 0,
      constraintSequence: 0,
      designSequence: 0,
    } satisfies Objective,
    "objective",
  );
  durableDirectory(directory);
  writeJson(file(repo, key, "decisions.json"), {
    version: VERSION,
    decisions: [],
  });
  writeJson(file(repo, key, "report.json"), emptyReport());
  writeJson(file(repo, key, "objective.json"), objective);
  journal(repo, key, "created", {
    key,
    branch: objective.branch,
    base: objective.base.commit,
  });
  renderDocuments(repo, key);
  return objective;
}

/**
 * An objective that exists and does not read, whatever the reason (another
 * version, a shape this build does not know, a corrupt file): the branch it
 * owns and whether it was archived, as far as its file still says, and the
 * refusal. Read only to refuse it by name, never to work on it. Undefined
 * for one that reads. A file that says nothing owns `feature/<slug>`, the
 * branch its key names, and counts as not archived.
 */
export function unreadableObjective(
  repo: Repository,
  key: string,
): { branch: string; archived: boolean; refusal: string } | undefined {
  try {
    loadObjective(repo, key);
    return undefined;
  } catch (error) {
    let raw: { branch?: unknown; archive?: unknown } = {};
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(file(repo, key, "objective.json"), "utf8"),
      );
      if (typeof parsed === "object" && parsed !== null) raw = parsed;
    } catch {
      // Says nothing: the key's own branch, not archived.
    }
    return {
      branch:
        typeof raw.branch === "string" ? raw.branch : `feature/${slugOf(key)}`,
      archived: raw.archive !== undefined && raw.archive !== null,
      refusal: error instanceof Error ? error.message : String(error),
    };
  }
}
/** Where a key's slug starts, past `<YYYYMMDD-HHMMSS>-`. */
const KEY_STAMP = 16;
/** The slug in an objective's key, which also names its branch and worktree. */
export const slugOf = (key: string): string => key.slice(KEY_STAMP);
/** Whether `ref` names the objective `key`: its key, or its slug. */
export function namesObjective(key: string, ref: string): boolean {
  return key === ref || slugOf(key) === ref;
}

/** What the discussion writes: everything but identity, the idea and archive. */
export type ObjectiveContent = Pick<
  Objective,
  "title" | "outcome" | "requirements" | "nonGoals" | "constraints" | "design"
>;
/**
 * Applies `change` to the objective's content. Identity (key, slug, base,
 * branch, worktree) and the archive record are not the discussion's to
 * change; `archiveObjective` writes the latter.
 */
export function updateObjective(
  repo: Repository,
  key: string,
  change: Partial<ObjectiveContent>,
): Objective {
  return withRecords(repo, key, () => {
    const prior = readableRecords(repo, key).objective;
    const content = pick(change);
    const next: Objective = {
      ...prior,
      ...content,
      updatedAt: new Date().toISOString(),
    };
    for (const { list, sequence, name } of numberedLists) {
      const held = new Set(prior[list].map((entry) => entry.id));
      for (const { id } of next[list]) {
        if (!held.has(id) && idNumber(id) <= prior[sequence])
          throw new Error(
            `${name} id ${id} was given before and removed; ids are never reused`,
          );
        next[sequence] = Math.max(next[sequence], idNumber(id));
      }
    }
    validate(objectiveSchema, next, "objective");
    assertObjective(next);
    if (content.design) assertEvidence(repo, key, content.design);
    writeJson(file(repo, key, "objective.json"), next);
    journal(repo, key, "updated", {});
    renderDocuments(repo, key);
    return next;
  });
}
function pick(change: Partial<ObjectiveContent>): Partial<ObjectiveContent> {
  const fields = [
    "title",
    "outcome",
    "requirements",
    "nonGoals",
    "constraints",
    "design",
  ] as const;
  return Object.fromEntries(
    fields.filter((f) => change[f] !== undefined).map((f) => [f, change[f]]),
  );
}
/** Records the archive (`/obj archive`), or removes it (`--undo`). */
export function archiveObjective(
  repo: Repository,
  key: string,
  archive: Archive | undefined,
): Objective {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    // A spike that started since the archive swept them would outlive it.
    const running = loadSpikes(repo, key).filter((s) => s.state === "running");
    if (archive && running.length)
      throw new Error(
        `${running.map((s) => s.id).join(", ")} still running; archive again`,
      );
    const { archive: _prior, ...prior } = loadObjective(repo, key);
    const next: Objective = {
      ...prior,
      ...(archive ? { archive } : {}),
      updatedAt: new Date().toISOString(),
    };
    validate(objectiveSchema, next, "objective");
    writeJson(file(repo, key, "objective.json"), next);
    if (archive) journal(repo, key, "archived", { outcome: archive.outcome });
    else journal(repo, key, "restored", {});
    renderDocuments(repo, key);
    return next;
  });
}

/** A decision to add (no id: the next D<n>) or to replace (its id). */
export type DecisionInput = Omit<Decision, "id"> & { id?: string };
export function saveDecision(
  repo: Repository,
  key: string,
  input: DecisionInput,
): Decision {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    const decisions = loadDecisions(repo, key);
    const id =
      input.id ??
      nextId(
        "D",
        decisions.map((d) => d.id),
      );
    // Fields left undefined (a decision reopened) are absent, not undefined.
    const decision = JSON.parse(JSON.stringify({ ...input, id })) as Decision;
    const at = decisions.findIndex((d) => d.id === id);
    if (input.id !== undefined && at < 0)
      throw new Error(`Unknown decision ${input.id}`);
    const next = [...decisions];
    if (at < 0) next.push(decision);
    else next[at] = decision;
    const record = validate(
      decisionsSchema,
      { version: VERSION, decisions: next },
      "decisions",
    );
    assertDecisions(record.decisions);
    assertEvidence(repo, key, [decision]);
    writeJson(file(repo, key, "decisions.json"), record);
    journal(repo, key, "decision", { id, state: decision.state });
    renderDocuments(repo, key);
    return decision;
  });
}

/**
 * Records `where` the `decisions` of Orca's own went: into a phase's commit, to
 * the ref its work is on while it is set aside, or nowhere, as the commit was
 * refused.
 */
export function recordWhere(
  repo: Repository,
  key: string,
  decisions: readonly string[],
  where: Pick<NonNullable<Decision["own"]>, "commit" | "ref" | "refused">,
): void {
  withRecords(repo, key, () => {
    for (const decision of loadDecisions(repo, key)) {
      if (!decision.own || !decisions.includes(decision.id)) continue;
      const { commit: _, ref: _ref, ...own } = decision.own;
      saveDecision(repo, key, { ...decision, own: { ...own, ...where } });
    }
  });
}

/**
 * Saves a validated planning pass as the next proposal, recording the plan
 * it was validated against. Validation is the caller's (`validatePlan`).
 */
export function saveProposal(
  repo: Repository,
  key: string,
  plan: PlanDraft,
): Proposal {
  readableRecords(repo, key);
  const number = (proposalNumbers(repo, key).at(-1) ?? 0) + 1;
  const proposal = validate(
    proposalSchema,
    {
      version: VERSION,
      number,
      createdAt: new Date().toISOString(),
      basis: planDigest(loadPlan(repo, key)),
      plan,
    } satisfies Proposal,
    "proposal",
  );
  writeJson(proposalFile(repo, key, number), proposal);
  journal(repo, key, "proposed", { number });
  renderDocuments(repo, key);
  return proposal;
}
export function saveReview(
  repo: Repository,
  key: string,
  n: number,
  findings: PlanReview["findings"],
): PlanReview {
  readableRecords(repo, key);
  loadProposal(repo, key, n);
  const review = validate(
    planReviewSchema,
    {
      version: VERSION,
      number: n,
      createdAt: new Date().toISOString(),
      findings,
    } satisfies PlanReview,
    "plan review",
  );
  writeJson(reviewFile(repo, key, n), review);
  journal(repo, key, "reviewed", { number: n, findings: findings.length });
  return review;
}
/** Why a proposal cannot be installed as things stand, which trying again does not change. */
export class PlanRefused extends Error {}
/**
 * Installs proposal `n`, or the very `proposal` whoever asks has read, as
 * `plan.json`. Refused (`PlanRefused`) when the installed plan has moved since
 * the proposal was validated, when a newer proposal is installed, or when the
 * proposal no longer validates against the objective and its decisions as they
 * are now. `residue` is `validatePlan`'s.
 */
export function installPlan(
  repo: Repository,
  key: string,
  n: number,
  options: {
    proposal?: Proposal;
    residue?: ReadonlySet<string>;
    /** The repository's, as whoever asks has read them. */
    checks?: ChecksRead;
    now?: Date;
  } = {},
): InstalledPlan {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    const { proposal = loadProposal(repo, key, n) } = options;
    const previous = loadPlan(repo, key);
    if (previous && previous.proposal >= n)
      throw new PlanRefused(
        `Proposal ${n} is older than installed proposal ${previous.proposal}`,
      );
    if (proposal.basis !== planDigest(previous))
      throw new PlanRefused(
        `Proposal ${n} was validated against another plan: replan from the installed one`,
      );
    const objective = loadObjective(repo, key);
    const verdict = validatePlan(proposal.plan, {
      checks: projectCommands(options.checks ?? readChecks(repo.root)),
      objective,
      decisions: loadDecisions(repo, key),
      previous,
      residue: options.residue,
    });
    if (!verdict.ok)
      throw new PlanRefused(
        `Proposal ${n} no longer keeps the rules of a plan:\n${sayRefusals(verdict.refusals)}`,
      );
    // As the rules have it now: it may end a check that is written otherwise
    // since, and runs the same.
    const { phases } = verdict.plan;
    const sequence = Math.max(
      previous?.sequence ?? 0,
      ...phases.map((p) => idNumber(p.id)),
    );
    const plan = validate(
      installedPlanSchema,
      {
        version: VERSION,
        proposal: n,
        installedAt: (options.now ?? new Date()).toISOString(),
        sequence,
        // A done phase keeps what it was built against; every other phase was
        // just planned against the design as it reads now.
        designDigests: Object.fromEntries(
          phases.map((p) => [
            p.id,
            (p.state === "done" ? previous?.designDigests[p.id] : undefined) ??
              citedDigests(p, objective.design),
          ]),
        ),
        ...verdict.plan,
      } satisfies InstalledPlan,
      "plan",
    );
    assertInstalledPlan(plan);
    writeJson(file(repo, key, "plan.json"), plan);
    journal(repo, key, "plan-installed", {
      proposal: n,
      phases: plan.phases.map((p) => p.id),
      sequence,
    });
    // What a phase left for later goes with it.
    if (keptPhases(plan).length < plan.phases.length)
      saveReport(repo, key, loadReport(repo, key));
    renderDocuments(repo, key);
    return plan;
  });
}
function installed(repo: Repository, key: string): InstalledPlan {
  const plan = loadPlan(repo, key);
  if (!plan) throw new Error(`Objective ${key} has no installed plan`);
  return plan;
}
function writePlan(repo: Repository, key: string, plan: InstalledPlan): void {
  validate(installedPlanSchema, plan, "plan");
  assertInstalledPlan(plan);
  writeJson(file(repo, key, "plan.json"), plan);
}
/** An executor's change to one phase's state (`transitionPhase`), journaled. */
export function updatePhase(
  repo: Repository,
  key: string,
  id: string,
  change: PhaseChange,
): Phase {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    const plan = installed(repo, key);
    const at = plan.phases.findIndex((p) => p.id === id);
    if (at < 0) throw new Error(`Unknown phase ${id}`);
    const before = plan.phases[at];
    if (
      change.state === "pending" &&
      change.retryDecision &&
      !loadDecisions(repo, key).some(
        (d) => d.id === change.retryDecision && d.state === "decided",
      )
    )
      throw new Error("Cannot retry an unanswered decision");
    const phase = transitionPhase(before, change);
    const phases = [...plan.phases];
    phases[at] = phase;
    writePlan(repo, key, { ...plan, phases });
    journal(repo, key, "phase", {
      id,
      from: before.state,
      to: phase.state,
      ...(phase.commit ? { commit: phase.commit } : {}),
      ...(phase.blockedOn
        ? { blockedOn: phase.blockedOn }
        : change.state === "pending" && change.retryDecision
          ? { blockedOn: change.retryDecision }
          : {}),
      ...(change.state === "active" ? { executor: change.executor } : {}),
    });
    renderDocuments(repo, key);
    return phase;
  });
}
/**
 * Adds an ad-hoc phase to the installed plan (`addPhase`), journaled: the
 * session's, or (`verify`) the fix phase of a failed final acceptance, with
 * the ids of what is `open` that it is for and the `decision` that added it.
 */
export function addAdHocPhase(
  repo: Repository,
  key: string,
  fields: AdHocPhase,
  source: "loop" | "verify" = "loop",
  open?: readonly string[],
  decision?: string,
): Phase {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    const { plan, phase } = addPhase(
      installed(repo, key),
      fields,
      source,
      loadObjective(repo, key).design,
    );
    writePlan(repo, key, plan);
    journal(repo, key, "phase-added", {
      id: phase.id,
      source,
      ...(open ? { open: [...open] } : {}),
      ...(decision ? { decision } : {}),
    });
    renderDocuments(repo, key);
    return phase;
  });
}
/**
 * Writes `report.json`. The deliverable only goes down: once unverified, a
 * report saved as verified keeps the first unverification. The follow-ups
 * are recomputed from the lines of the phases that count (`refreshFollowUps`),
 * so every writer gets the same numbering.
 */
export function saveReport(
  repo: Repository,
  key: string,
  report: ObjectiveReport,
): ObjectiveReport {
  readableRecords(repo, key);
  const current = loadReport(repo, key);
  const record = validate(
    objectiveReportSchema,
    refreshFollowUps(
      {
        ...report,
        deliverable: degrade(current.deliverable, report.deliverable),
        followUps: current.followUps,
        ...(current.followUpSequence !== undefined
          ? { followUpSequence: current.followUpSequence }
          : {}),
      },
      loadDecisions(repo, key),
      loadPlan(repo, key),
    ),
    "report",
  );
  writeJson(file(repo, key, "report.json"), record);
  journal(repo, key, "report", {});
  renderDocuments(repo, key);
  return record;
}

/**
 * Restores the deliverable after final acceptance passed on `tip`, when
 * everything it was unverified for is what acceptance checks again, or was
 * found `gone` (`restore`); otherwise the report is left as it is.
 */
export function restoreDeliverable(
  repo: Repository,
  key: string,
  tip: string,
  gone = false,
): ObjectiveReport {
  readableRecords(repo, key);
  const current = loadReport(repo, key);
  const deliverable = restore(current.deliverable, tip, gone);
  if (deliverable === current.deliverable) return current;
  const record = validate(
    objectiveReportSchema,
    { ...current, deliverable },
    "report",
  );
  writeJson(file(repo, key, "report.json"), record);
  journal(repo, key, "report", {});
  renderDocuments(repo, key);
  return record;
}
/** Records that the final acceptance on `commit` failed, whatever comes of it. */
export function recordFinalFailure(
  repo: Repository,
  key: string,
  commit: string,
  failure: string,
  evidence: string,
  /** The final checks it did not run. */
  notRun?: NotRun,
  /** Those that passed only when run again. */
  intermittent?: Intermittent,
  /** Those that are red because they are out of date. */
  obsolete: { check: string; ran: string[] }[] = [],
): void {
  readableRecords(repo, key);
  const prior = journalEvents(repo, key).findLast(
    (e) => e.type === "final-assessment" || e.type === "final-acceptance",
  );
  if (
    prior?.type === "final-assessment" &&
    (prior.data as { evidence: string }).evidence === evidence
  )
    return;
  journal(repo, key, "final-assessment", {
    commit,
    failure,
    evidence,
    ...(notRun?.length ? { notRun } : {}),
    ...(intermittent?.length ? { intermittent } : {}),
    ...(obsolete.length ? { obsolete } : {}),
  });
  renderDocuments(repo, key);
}
/**
 * Records a final acceptance settled on `commit`: passed, or failed and left
 * at that. None is due again until a phase, the intent or the branch changes.
 */
export function settleFinalAcceptance(
  repo: Repository,
  key: string,
  commit: string,
  passed: boolean,
  /** The intent it judged (`intentDigest`): it settles that one only. */
  intent: string,
  /** The final checks it did not run. */
  notRun?: NotRun,
  /** Those that passed only when run again. */
  intermittent?: Intermittent,
): void {
  withRecords(repo, key, () => {
    readableRecords(repo, key);
    journal(repo, key, "final-acceptance", {
      commit,
      passed,
      intent,
      ...(notRun?.length ? { notRun } : {}),
      ...(intermittent?.length ? { intermittent } : {}),
    });
    renderDocuments(repo, key);
  });
}
/**
 * Adds a baseline entry `B<n>`: `check` is red at the objective's base and
 * no phase's to fix. Entries are only added, by a loop's ruling, and one that
 * its answer added already is there once.
 */
export function addBaseline(
  repo: Repository,
  key: string,
  entry: Omit<BaselineEntry, "id">,
): BaselineEntry {
  readableRecords(repo, key);
  const entries = loadBaseline(repo, key);
  const known = entries.find(
    ({ answer, check }) =>
      answer !== undefined && answer === entry.answer && check === entry.check,
  );
  if (known) return known;
  const record = validate(
    baselineEntrySchema,
    { ...entry, id: `B${entries.length + 1}` },
    "baseline entry",
  );
  writeJson(
    file(repo, key, "baseline.json"),
    validate(
      baselineSchema,
      { version: VERSION, entries: [...entries, record] },
      "baseline",
    ),
  );
  journal(repo, key, "baseline", { id: record.id, check: record.check });
  renderDocuments(repo, key);
  return record;
}

/** The research pass, once made: `research.json`, or undefined. */
export function loadResearch(
  repo: Repository,
  key: string,
): Research | undefined {
  const researchFile = file(repo, key, "research.json");
  return fs.existsSync(researchFile)
    ? readJson(researchFile, researchSchema)
    : undefined;
}
/** Records the research pass. There is one: a second is refused. */
export function saveResearch(
  repo: Repository,
  key: string,
  research: Omit<Research, "version" | "at"> & { at?: string },
): Research {
  readableRecords(repo, key);
  if (loadResearch(repo, key))
    throw new Error(`Objective ${key} was already researched`);
  const record = validate(
    researchSchema,
    {
      version: VERSION,
      at: research.at ?? new Date().toISOString(),
      status: research.status,
      commit: research.commit,
      detail: research.detail,
      ...(research.runs ? { runs: research.runs } : {}),
    } satisfies Research,
    "research",
  );
  writeJson(file(repo, key, "research.json"), record);
  journal(repo, key, "researched", { status: record.status });
  return record;
}
/** The objective's spikes, oldest first. */
export function loadSpikes(repo: Repository, key: string): Spike[] {
  const directory = file(repo, key, "spikes");
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .flatMap((name) => {
      const match = /^S([1-9][0-9]*)\.json$/.exec(name);
      return match ? [Number(match[1])] : [];
    })
    .sort((a, b) => a - b)
    .map((n) => {
      const spike = readJson(path.join(directory, `S${n}.json`), spikeSchema);
      if (spike.id !== `S${n}`)
        throw new Error(`spikes/S${n}.json records spike ${spike.id}`);
      return spike;
    });
}
/** Where a running spike's lock is held, for as long as its session works on it. */
export function spikeLock(repo: Repository, key: string, id: string): string {
  return file(repo, key, path.join("spikes", `${id}.owner`));
}
/**
 * The spikes of objective `key` whose lock somebody holds, in their order,
 * each with when it was taken, by the locks alone: a listing and a stat of
 * each, no record. So one that a dead session left `running` is none, and one
 * that waits to be judged neither. Whoever holds it may be a turn of the
 * spike or what settles one that a session left (`sweepSpikes`).
 */
export function heldSpikes(
  repo: Repository,
  key: string,
): { id: string; since: string }[] {
  let names: string[];
  try {
    names = fs.readdirSync(file(repo, key, "spikes"));
  } catch {
    return [];
  }
  return names
    .flatMap((name) => /^S([1-9][0-9]*)\.owner$/.exec(name)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => a - b)
    .flatMap((n) => {
      const id = `S${n}`;
      const owner = lockHolder(spikeLock(repo, key, id));
      return owner ? [{ id, since: owner.at }] : [];
    });
}
/**
 * Where an archive in progress holds its lock: taken under the records
 * lock before the objective's spikes are swept, and held until the archive
 * is recorded, so no spike starts under an archive.
 */
export function archiveLock(repo: Repository, key: string): string {
  return file(repo, key, "archiving");
}
/** The name every scratch worktree of spike `id` starts with. */
export function spikeScratchPrefix(key: string, id: string): string {
  return scratchName(`spike-${key}-${id.toLowerCase()}-`);
}
function writeSpike(repo: Repository, key: string, spike: Spike): Spike {
  // Fields left undefined (a worktree dropped) are absent, not undefined.
  const record = validate(
    spikeSchema,
    JSON.parse(JSON.stringify(spike)),
    "spike",
  );
  writeJson(file(repo, key, path.join("spikes", `${record.id}.json`)), record);
  atomicText(
    file(repo, key, path.join("spikes", `${record.id}.md`)),
    renderSpike(record),
  );
  return record;
}
/**
 * Opens a spike under the next `S<n>`, running: its question, its timebox
 * and the commit it works on. A spike's file is never removed, so its id is
 * never given again. Refused while the objective is archived or being
 * archived.
 */
export function startSpike(
  repo: Repository,
  key: string,
  spike: Pick<Spike, "question" | "minutes" | "commit" | "judge" | "runs">,
  /**
   * Called with the id before the record is written, under the records
   * lock: where the caller takes the spike's own lock, so no reader ever
   * finds a running spike nobody holds, and creates the scratch directory
   * it returns. Synchronous.
   */
  claim: (
    id: string,
  ) => Pick<Spike, "worktree" | "worktreeIdentity"> = () => ({}),
): Spike {
  return withRecords(repo, key, () => {
    const { objective } = readableRecords(repo, key);
    if (objective.archive) throw new Error(`Objective ${key} is archived`);
    if (probeOwnership(archiveLock(repo, key)).verdict === "held")
      throw new Error(`Objective ${key} is being archived`);
    const id = nextId(
      "S",
      loadSpikes(repo, key).map((s) => s.id),
    );
    const scratch = claim(id);
    const record = writeSpike(repo, key, {
      version: VERSION,
      id,
      state: "running",
      question: spike.question,
      minutes: spike.minutes,
      commit: spike.commit,
      judge: spike.judge,
      runs: spike.runs,
      worktree: scratch.worktree,
      worktreeIdentity: scratch.worktreeIdentity,
      startedAt: new Date().toISOString(),
      tried: [],
      learned: [],
      limits: [],
    });
    journal(repo, key, "spike-started", { id });
    return record;
  });
}
/**
 * How a turn of a spike ends. With what it found: `done`, or `waiting` for
 * the user's judgement. `abandoned` with why, when it has found nothing. And
 * for one that has findings whose later turn came to nothing: as the turn
 * before left it, `waiting` still or `done`, with why in `error`.
 */
export type SpikeEnd = NonNullable<Spike["settling"]>;
/**
 * What became of an ended spike's scratch worktree: verified `removed`;
 * `kept` for a later sweep to remove; or left with processes of the spike
 * that could not be ended (`undrained`, with why), which nothing removes
 * automatically.
 */
export type SpikeScratch = "removed" | "kept" | { undrained: string };
/**
 * Where the code in a spike's worktree was saved, why it could not be
 * (`unsaved`: the worktree is kept then), or that the worktree holds none
 * (`clean`: it is as the spike's commit has it, so no ref says what it holds).
 */
export type SpikeCode =
  | (({ ref: string; commit: string } | { clean: true }) & {
      /**
       * It is to be saved once more before the worktree goes (`RESAVE`):
       * until that is seen gone, whoever is there may change it.
       */
      again?: true;
    })
  | { unsaved: string };
/**
 * What giving up code that could not be saved leaves of a spike's record: no
 * failure any more, and a ref that is known to hold an earlier state.
 */
const givenUp = (
  prior: Spike,
): Partial<Pick<Spike, "unsaved" | "refEarlier">> => ({
  unsaved: undefined,
  ...(saveFailure(prior) && prior.ref ? { refEarlier: true as const } : {}),
});
const codeFields = (
  code: SpikeCode | undefined,
): Partial<Pick<Spike, "ref" | "refCommit" | "unsaved" | "refEarlier">> =>
  code === undefined
    ? {}
    : "ref" in code
      ? {
          ref: code.ref,
          refCommit: code.commit,
          unsaved: code.again ? RESAVE : undefined,
          refEarlier: undefined,
        }
      : "clean" in code
        ? {
            ref: undefined,
            refCommit: undefined,
            unsaved: code.again ? RESAVE : undefined,
            refEarlier: undefined,
          }
        : { unsaved: code.unsaved };
/**
 * Ends the turn spike `id` runs, and says what became of its scratch worktree
 * and of the code in it (`code`; left out when it wrote none, or nobody could
 * look). One that waits keeps its worktree. A spike that has ended stays as it
 * ended; ending it again only completes what an interrupted write left out
 * (its document, its journal entry).
 */
export function endSpike(
  repo: Repository,
  key: string,
  id: string,
  end: SpikeEnd,
  scratch: SpikeScratch = "removed",
  code?: SpikeCode,
): Spike {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    const prior = loadSpikes(repo, key).find((s) => s.id === id);
    if (!prior) throw new Error(`Unknown spike ${id}`);
    if (prior.state !== "running") {
      completeSpike(repo, key, prior, journalEvents(repo, key));
      return prior;
    }
    const found = "verdict" in end;
    if (!found && end.state !== "abandoned" && !prior.turns)
      throw new Error(`Spike ${id} has no findings to stand as`);
    const record = writeSpike(repo, key, {
      ...prior,
      ...(found
        ? {
            ...end,
            // What an earlier turn said of code that is another by now.
            look: end.look,
            error: undefined,
            turns: (prior.turns ?? 0) + 1,
          }
        : end),
      ...codeFields(code),
      ...(scratch === "removed"
        ? {
            worktree: undefined,
            worktreeIdentity: undefined,
            // With the worktree, whatever was left to save is gone.
            ...givenUp({ ...prior, ...codeFields(code) }),
            preparing: undefined,
          }
        : scratch === "kept"
          ? {}
          : { undrained: scratch.undrained }),
      ...(end.state === "waiting" ? {} : { endedAt: new Date().toISOString() }),
      settling: undefined,
      ...(scratch === "removed" ? { removing: undefined } : {}),
    });
    // Each turn's end is said, whatever the journal says of the one before.
    if (record.state === "waiting")
      journal(repo, key, "spike-waiting", {
        id,
        ...(record.verdict ? { verdict: record.verdict } : {}),
      });
    else completeSpike(repo, key, record, journalEvents(repo, key));
    if (scratch === "removed") clearUndrained(repo, key, id);
    return record;
  });
}
/**
 * Says how the turn spike `id` runs ended, before anything of its cleanup:
 * its processes ended, its code saved, its worktree removed, all of which a
 * session that ends may be cut off in. Whoever finds the spike still running
 * then ends it with this, and not as one whose turn died.
 */
export function settleSpike(
  repo: Repository,
  key: string,
  id: string,
  end: SpikeEnd,
): void {
  withRecords(repo, key, () => {
    const prior = loadSpikes(repo, key).find((s) => s.id === id);
    if (prior?.state === "running")
      writeSpike(repo, key, { ...prior, settling: end });
  });
}
/**
 * Says that the removal of spike `id`'s scratch worktree at `cwd` begins,
 * before anything of it is deleted: from here on what is there is no code
 * of the spike, and is never saved as such. Nothing is written for another
 * directory than the one on record.
 */
export function beginSpikeRemoval(
  repo: Repository,
  key: string,
  id: string,
  cwd: string,
): void {
  withRecords(repo, key, () => {
    const prior = loadSpikes(repo, key).find((s) => s.id === id);
    if (prior?.worktree === cwd && !prior.removing)
      writeSpike(repo, key, { ...prior, removing: true });
  });
}
/**
 * Has spike `id`, which waits for the user, run another turn on their
 * `feedback`, inside a new timebox: `running` again, with what it found so
 * far kept. Refused while the objective is archived or being archived.
 */
export function continueSpike(
  repo: Repository,
  key: string,
  id: string,
  turn: { feedback: string; minutes: number; runs?: Spike["runs"] },
  /**
   * Called with the spike before anything is written, under the records
   * lock: where the caller takes the spike's own lock, and makes a new
   * scratch directory when the one on record is gone, which it returns.
   * Synchronous.
   */
  claim: (
    spike: Spike,
  ) => Required<Pick<Spike, "worktree" | "worktreeIdentity">> | undefined,
): Spike {
  return withRecords(repo, key, () => {
    const { objective } = readableRecords(repo, key);
    if (objective.archive) throw new Error(`Objective ${key} is archived`);
    if (probeOwnership(archiveLock(repo, key)).verdict === "held")
      throw new Error(`Objective ${key} is being archived`);
    const prior = waitingSpike(repo, key, id);
    const undrained = undrainedReason(repo, key, prior);
    // What may still write there shares it with no other agent, and is
    // nobody's to replace while it is there.
    if (
      undrained !== undefined &&
      prior.worktree !== undefined &&
      fs.lstatSync(prior.worktree, { throwIfNoEntry: false })
    )
      throw new Error(
        `Spike ${id}'s processes could not be ended (${undrained}), so no turn runs in ${prior.worktree}: remove it yourself once they are gone, and the spike goes on in a new one, with the code its ref holds`,
      );
    const scratch = claim(prior);
    // A worktree made anew is no place its old processes work in.
    if (scratch) clearUndrained(repo, key, id);
    const record = writeSpike(repo, key, {
      ...prior,
      ...(scratch
        ? {
            ...scratch,
            undrained: undefined,
            removing: undefined,
            preparing: true as const,
          }
        : {}),
      state: "running",
      minutes: turn.minutes,
      feedback: [...(prior.feedback ?? []), turn.feedback],
      ...(turn.runs ? { runs: turn.runs } : {}),
    });
    journal(repo, key, "spike-continued", { id });
    return record;
  });
}
/** Says that the worktree spike `id` goes on in is made, with its code. */
export function preparedSpike(repo: Repository, key: string, id: string): void {
  withRecords(repo, key, () => {
    const prior = loadSpikes(repo, key).find((s) => s.id === id);
    if (prior?.preparing)
      writeSpike(repo, key, { ...prior, preparing: undefined });
  });
}
/** Spike `id`, which waits for the user's judgement; refused when it does not. */
function waitingSpike(repo: Repository, key: string, id: string): Spike {
  const prior = loadSpikes(repo, key).find((s) => s.id === id);
  if (!prior) throw new Error(`The objective has no spike ${id}`);
  if (prior.state !== "waiting")
    throw new Error(
      `Spike ${id} does not wait for a judgement: it ${prior.state === "running" ? "is running" : `has ended (${spikeLine(prior)})`}`,
    );
  return prior;
}
/**
 * Ends spike `id`, which waits for the user: `done`, with what they said of
 * it as its `judgement`, in their words, or with none when it is ended
 * without them (an archive, `/obj spike stop`). Its worktree is still on
 * record: whoever calls removes it then, and says so (`forgetSpikeWorktree`).
 */
export function judgeSpike(
  repo: Repository,
  key: string,
  id: string,
  judgement: string | undefined,
  /** Called before anything is written: where the caller takes the spike's own lock. */
  claim: (spike: Spike) => void = () => {},
): Spike {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    const prior = waitingSpike(repo, key, id);
    claim(prior);
    const record = writeSpike(repo, key, {
      ...prior,
      state: "done",
      ...(judgement === undefined ? {} : { judgement }),
      // Until whoever ends it has saved what is there now, which the user
      // may have changed since its last turn: nothing removes it before.
      ...(prior.worktree === undefined || prior.unsaved !== undefined
        ? {}
        : { unsaved: RESAVE }),
      endedAt: new Date().toISOString(),
    });
    completeSpike(repo, key, record, journalEvents(repo, key));
    return record;
  });
}
/** Has the planner read spike `id`, which ended without a judgement so that it could plan. */
export function keepForPlan(repo: Repository, key: string, id: string): void {
  withRecords(repo, key, () => {
    const prior = loadSpikes(repo, key).find((s) => s.id === id);
    if (prior) writeSpike(repo, key, { ...prior, forPlan: true });
  });
}
/**
 * Says of a spike where the code its worktree holds was saved, or why it
 * could not be, before anything of that worktree is removed. Without `code`
 * nothing is left to save, which ends an earlier failure.
 */
export function recordSpikeCode(
  repo: Repository,
  key: string,
  id: string,
  code: SpikeCode | undefined,
): void {
  withRecords(repo, key, () => {
    const prior = loadSpikes(repo, key).find((s) => s.id === id);
    if (!prior) throw new Error(`Unknown spike ${id}`);
    writeSpike(repo, key, {
      ...prior,
      ...(code ? codeFields(code) : givenUp(prior)),
    });
  });
}
/**
 * What the record of a spike that ended, or waits, implies and an
 * interrupted write may lack: its document, and the journal's last word on it.
 */
function completeSpike(
  repo: Repository,
  key: string,
  spike: Spike,
  events: readonly { type: string; data: unknown }[],
): void {
  if (spike.state === "running") return;
  const document = file(repo, key, path.join("spikes", `${spike.id}.md`));
  const text = renderSpike(spike);
  // One of the record before this one is as wrong as none.
  if (!fs.existsSync(document) || fs.readFileSync(document, "utf8") !== text)
    atomicText(document, text);
  const type = spike.state === "waiting" ? "spike-waiting" : "spike-ended";
  const about = events.filter(
    (e) =>
      e.type.startsWith("spike-") &&
      (e.data as { id?: string }).id === spike.id,
  );
  // An end is said once; a spike waits anew after every turn.
  if (
    type === "spike-ended"
      ? about.some((e) => e.type === type)
      : about.at(-1)?.type === type
  )
    return;
  journal(repo, key, type, {
    id: spike.id,
    ...(type === "spike-ended" ? { state: spike.state } : {}),
    ...(spike.verdict ? { verdict: spike.verdict } : {}),
  });
}
/**
 * Completes every spike whose end, or whose turn's, an interrupted write
 * left partial: its document, its journal entry. What a sweep starts with.
 */
export function reconcileSpikes(repo: Repository, key: string): void {
  withRecords(repo, key, () => {
    const events = journalEvents(repo, key);
    for (const spike of loadSpikes(repo, key))
      completeSpike(repo, key, spike, events);
  });
}
const undrainedFile = (repo: Repository, key: string, id: string) =>
  file(repo, key, path.join("spikes", `${id}.undrained`));
/**
 * Marks spike `id`'s scratch worktree unsafe to remove, with why: processes
 * of the spike may still run in it. A file of its own, written before
 * anything else is tried, so the mark holds even when the records cannot be
 * written; it stays until the worktree is seen gone.
 */
export function markUndrained(
  repo: Repository,
  key: string,
  id: string,
  reason: string,
): void {
  atomicText(undrainedFile(repo, key, id), reason);
}
/** Why spike `id`'s scratch worktree is unsafe to remove, when it is. */
export function undrainedReason(
  repo: Repository,
  key: string,
  spike: Pick<Spike, "id" | "undrained">,
): string | undefined {
  try {
    return fs.readFileSync(undrainedFile(repo, key, spike.id), "utf8");
  } catch {
    return spike.undrained;
  }
}
function clearUndrained(repo: Repository, key: string, id: string): void {
  fs.rmSync(undrainedFile(repo, key, id), { force: true });
}
/**
 * Says in an ended spike's record that its processes could not be ended, so
 * that its worktree stays: what `endSpike` says of one that ends in a turn.
 */
export function keepUndrained(
  repo: Repository,
  key: string,
  id: string,
  reason: string,
): void {
  markUndrained(repo, key, id, reason);
  withRecords(repo, key, () => {
    const prior = loadSpikes(repo, key).find((s) => s.id === id);
    if (prior?.worktree !== undefined)
      writeSpike(repo, key, { ...prior, undrained: reason });
  });
}
/** Drops an ended spike's scratch worktree from its record: it is gone. */
export function forgetSpikeWorktree(
  repo: Repository,
  key: string,
  id: string,
): void {
  withRecords(repo, key, () => {
    const prior = loadSpikes(repo, key).find((s) => s.id === id);
    // One that runs or waits keeps its worktree, and its mark.
    if (prior?.state === "running" || prior?.state === "waiting") return;
    clearUndrained(repo, key, id);
    if (prior?.worktree === undefined) return;
    writeSpike(repo, key, {
      ...prior,
      worktree: undefined,
      worktreeIdentity: undefined,
      undrained: undefined,
      removing: undefined,
      // Nothing is left to save.
      ...givenUp(prior),
      preparing: undefined,
    });
  });
}
/** Refuses evidence that names a spike the objective does not have. */
function assertEvidence(
  repo: Repository,
  key: string,
  entries: readonly { id: string; evidence?: string[] }[],
): void {
  if (!entries.some((e) => e.evidence?.length)) return;
  const spikes = new Set(loadSpikes(repo, key).map((s) => s.id));
  for (const entry of entries)
    for (const id of entry.evidence ?? [])
      if (!spikes.has(id))
        throw new Error(`${entry.id} cites unknown spike ${id} as evidence`);
}
/** The discussion's investigations, oldest first. */
export function loadInvestigations(
  repo: Repository,
  key: string,
): ObjectiveInvestigation[] {
  const directory = file(repo, key, "investigations");
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .flatMap((name) => {
      const match = /^([1-9][0-9]*)\.json$/.exec(name);
      return match ? [Number(match[1])] : [];
    })
    .sort((a, b) => a - b)
    .map((n) =>
      readJson(path.join(directory, `${n}.json`), objectiveInvestigationSchema),
    );
}
/** Records one investigation under the next number. */
export function saveInvestigation(
  repo: Repository,
  key: string,
  investigation: DistributiveOmit<
    ObjectiveInvestigation,
    "version" | "number" | "at"
  >,
): ObjectiveInvestigation {
  readableRecords(repo, key);
  const number =
    Math.max(0, ...loadInvestigations(repo, key).map((i) => i.number)) + 1;
  const record = validate(
    objectiveInvestigationSchema,
    {
      version: VERSION,
      number,
      at: new Date().toISOString(),
      ...investigation,
    },
    "investigation",
  );
  writeJson(
    file(repo, key, path.join("investigations", `${number}.json`)),
    record,
  );
  journal(repo, key, "investigated", {
    number,
    kind: record.kind,
    status: record.status,
  });
  return record;
}
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
/**
 * How the objective worktree's provisioning ended, from the journal: its
 * warning, null when it succeeded, undefined when it has not ended (still
 * running, or cut off by a session that ended first) or its worktree was
 * added back since.
 */
export function provisioningOutcome(
  repo: Repository,
  key: string,
): string | null | undefined {
  const last = journalEvents(repo, key).findLast(
    (e) => e.type === "provisioned" || e.type === "reattached",
  );
  return last?.type === "provisioned"
    ? (last.data as { warning: string | null }).warning
    : undefined;
}
