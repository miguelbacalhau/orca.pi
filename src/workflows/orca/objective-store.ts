import * as fs from "node:fs";
import * as path from "node:path";
import {
  acquireOwnership,
  durableAppend,
  durableDirectory,
  type Ownership,
  OwnershipUnavailable,
  readDurableLines,
} from "../../core/execution/api.ts";
import { projectCommands } from "./checks.ts";
import { VERSION, validate } from "./contracts.ts";
import {
  renderDecisions,
  renderObjective,
  renderPhases,
  renderReport,
  renderSpec,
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
  idNumber,
  installedPlanSchema,
  intentDigest,
  type JournalEvent,
  type JournalPayload,
  type JournalType,
  nextId,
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
  type Research,
  refreshFollowUps,
  researchSchema,
  restore,
  transitionPhase,
  type Verification,
  validateJournalEvent,
  verificationOf,
} from "./objective.ts";
import { describeRefusals, validatePlan } from "./plan-validation.ts";
import {
  atomicText,
  digest,
  type Repository,
  readJson,
  writeJson,
} from "./store.ts";

/**
 * Objectives on disk, under `<root>/.orca/pi/objectives/<key>/`. Every write
 * goes through here, validates the record it writes, journals what changed,
 * and re-renders the four documents. Writers are one session (or the one
 * executor it runs) at a time, by convention; nothing here locks.
 */

export function objectivesRoot(repo: Repository): string {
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
const WAIT_MS = 5000;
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
  wait = WAIT_MS,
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
  const deadline = Date.now() + wait;
  let lock: Ownership;
  for (;;) {
    try {
      lock = acquireOwnership(directory);
      break;
    } catch (error) {
      if (!(error instanceof OwnershipUnavailable)) throw error;
      if (Date.now() >= deadline)
        throw new Error(
          `Objective ${key} is being written by another session. Try again.`,
        );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  holding.set(directory, 1);
  try {
    return act();
  } finally {
    holding.delete(directory);
    lock.release();
  }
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
 * A declined proposal stays pending, so the objective lists as `planning`.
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
}
export function loadRecords(repo: Repository, key: string): ObjectiveRecords {
  const plan = loadPlan(repo, key);
  const proposal = pendingProposal(repo, key, plan);
  const objective = loadObjective(repo, key);
  const decisions = loadDecisions(repo, key);
  return {
    objective,
    decisions,
    ...(plan ? { plan } : {}),
    ...(proposal !== undefined ? { proposal } : {}),
    report: loadReport(repo, key),
    baseline: loadBaseline(repo, key),
    verification: verificationOf(
      plan,
      journalEvents(repo, key),
      intentDigest(objective, decisions),
    ),
  };
}
/** The derived state. `merged` (branch in the trunk) is git's to say. */
export function stateOf(
  records: ObjectiveRecords,
  merged = false,
): ObjectiveState {
  return objectiveState({
    objective: records.objective,
    decisions: records.decisions,
    plan: records.plan,
    proposed: records.proposal !== undefined,
    merged,
    verify: records.verification.pending,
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
        typeof raw.branch === "string"
          ? raw.branch
          : `feature/${key.slice(KEY_STAMP)}`,
      archived: raw.archive !== undefined && raw.archive !== null,
      refusal: error instanceof Error ? error.message : String(error),
    };
  }
}
/** Where a key's slug starts, past `<YYYYMMDD-HHMMSS>-`. */
const KEY_STAMP = 16;
/** Whether `ref` names the objective `key`: its key, or its slug. */
export function namesObjective(key: string, ref: string): boolean {
  return key === ref || key.slice(KEY_STAMP) === ref;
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
    const held = new Set(prior.design.map((g) => g.id));
    for (const point of content.design ?? [])
      if (!held.has(point.id) && idNumber(point.id) <= prior.designSequence)
        throw new Error(
          `Design id ${point.id} was given before and removed; ids are never reused`,
        );
    const next: Objective = {
      ...prior,
      ...content,
      designSequence: Math.max(
        prior.designSequence,
        ...(content.design ?? []).map((g) => idNumber(g.id)),
      ),
      updatedAt: new Date().toISOString(),
    };
    validate(objectiveSchema, next, "objective");
    assertObjective(next);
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
    writeJson(file(repo, key, "decisions.json"), record);
    journal(repo, key, "decision", { id, state: decision.state });
    renderDocuments(repo, key);
    return decision;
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
/**
 * Installs proposal `n` as `plan.json`. Refused when the installed plan has
 * moved since the proposal was validated, when a newer proposal is installed,
 * or when the proposal no longer validates against the objective and its
 * decisions as they are now. `residue` is `validatePlan`'s.
 */
export function installPlan(
  repo: Repository,
  key: string,
  n: number,
  options: { residue?: ReadonlySet<string>; now?: Date } = {},
): InstalledPlan {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    const proposal = loadProposal(repo, key, n);
    const previous = loadPlan(repo, key);
    if (previous && previous.proposal >= n)
      throw new Error(
        `Proposal ${n} is older than installed proposal ${previous.proposal}`,
      );
    if (proposal.basis !== planDigest(previous))
      throw new Error(
        `Proposal ${n} was validated against another plan: replan from the installed one`,
      );
    const objective = loadObjective(repo, key);
    const verdict = validatePlan(proposal.plan, {
      checks: projectCommands(repo.root),
      objective,
      decisions: loadDecisions(repo, key),
      previous,
      residue: options.residue,
    });
    if (!verdict.ok)
      throw new Error(
        `Proposal ${n} no longer validates:\n${describeRefusals(verdict.refusals)}`,
      );
    const sequence = Math.max(
      previous?.sequence ?? 0,
      ...proposal.plan.phases.map((p) => idNumber(p.id)),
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
          proposal.plan.phases.map((p) => [
            p.id,
            (p.state === "done" ? previous?.designDigests[p.id] : undefined) ??
              citedDigests(p, objective.design),
          ]),
        ),
        ...proposal.plan,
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
 * session's, or (`verify`) the fix phase of a failed final acceptance.
 */
export function addAdHocPhase(
  repo: Repository,
  key: string,
  fields: AdHocPhase,
  source: "loop" | "verify" = "loop",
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
    journal(repo, key, "phase-added", { id: phase.id, source });
    renderDocuments(repo, key);
    return phase;
  });
}
/**
 * Writes `report.json`. The deliverable only goes down: once unverified, a
 * report saved as verified keeps the first unverification. The follow-ups
 * are recomputed from the phase lines (`refreshFollowUps`), so every writer
 * gets the same numbering.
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
 * everything it was unverified for is what acceptance checks again
 * (`restore`); otherwise the report is left as it is.
 */
export function restoreDeliverable(
  repo: Repository,
  key: string,
  tip: string,
): ObjectiveReport {
  readableRecords(repo, key);
  const current = loadReport(repo, key);
  const deliverable = restore(current.deliverable, tip);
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
/**
 * Records a final acceptance settled on `commit`: passed, or failed and
 * accepted as it is. Until a phase changes, none runs again.
 */
export function recordFinalFailure(
  repo: Repository,
  key: string,
  commit: string,
  failure: string,
  evidence: string,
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
  journal(repo, key, "final-assessment", { commit, failure, evidence });
  renderDocuments(repo, key);
}
export function settleFinalAcceptance(
  repo: Repository,
  key: string,
  commit: string,
  passed: boolean,
  /** The intent it judged (`intentDigest`): it settles that one only. */
  intent: string,
): void {
  withRecords(repo, key, () => {
    readableRecords(repo, key);
    journal(repo, key, "final-acceptance", { commit, passed, intent });
    renderDocuments(repo, key);
  });
}
/**
 * Adds a baseline entry `B<n>`: `check` is red at the objective's base and
 * no phase's to fix. Entries are only added, by a loop's ruling.
 */
export function addBaseline(
  repo: Repository,
  key: string,
  entry: Omit<BaselineEntry, "id">,
): BaselineEntry {
  readableRecords(repo, key);
  const entries = loadBaseline(repo, key);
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
    } satisfies Research,
    "research",
  );
  writeJson(file(repo, key, "research.json"), record);
  journal(repo, key, "researched", { status: record.status });
  return record;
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
 * running, or cut off by a session that ended first).
 */
export function provisioningOutcome(
  repo: Repository,
  key: string,
): string | null | undefined {
  const last = journalEvents(repo, key).findLast(
    (e) => e.type === "provisioned",
  );
  return last ? (last.data as { warning: string | null }).warning : undefined;
}
