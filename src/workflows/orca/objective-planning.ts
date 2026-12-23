import * as fs from "node:fs";
import { type Static, Type } from "typebox";
import {
  acquireOwnership,
  type Exec,
  OwnershipUnavailable,
} from "../../core/execution/api.ts";
import { integrationGit } from "../../core/worktree/api.ts";
import { projectCommands, readChecks } from "./checks.ts";
import { type Finding, identifier } from "./contracts.ts";
import { renderPhases } from "./documents.ts";
import {
  type DesignPoint,
  type InstalledPlan,
  isVerifyRuling,
  nextPhaseId,
  type Objective,
  type Proposal,
  planDraftSchema,
  staleDesign,
  staleDesignLine,
} from "./objective.ts";
import { executorRefusal } from "./objective-owner.ts";
import {
  type Snapshot,
  type SnapshotAgent,
  withSnapshot,
} from "./objective-research.ts";
import {
  executorLock,
  installPlan,
  journal,
  journalEvents,
  loadProposal,
  loadRecords,
  type ObjectiveRecords,
  planningLock,
  readableRecords,
  saveProposal,
  saveReview,
  withRecords,
} from "./objective-store.ts";
import {
  attempted,
  describeRefusals,
  type PlanContext,
  type PlanRefusal,
  uncitedDesign,
  validatePlan,
} from "./plan-validation.ts";
import { digest, lockPresent, type Repository } from "./store.ts";

/**
 * The planning gate: the run's spec stage and spec review moved up to the
 * objective and made repeatable. The planner (the `spec` row) writes the
 * whole next plan in a read-only snapshot of the objective branch's HEAD;
 * `validatePlan` refusals go back to it once; the plan review (the
 * `plan-review` row) reads the saved proposal, and critical or high findings
 * get exactly one revision, final and validated like the first; then the
 * user approves it, which installs it as `plan.json`, or declines, which
 * keeps the proposal and leaves the objective `planning`. Never automatic.
 */

const text = Type.String({ minLength: 1 });
/** What the plan reviewer returns: findings with a severity, every one open. */
export const planFindingsSchema = Type.Object(
  {
    findings: Type.Array(
      Type.Object(
        {
          id: identifier,
          severity: Type.Union([
            Type.Literal("critical"),
            Type.Literal("high"),
            Type.Literal("medium"),
            Type.Literal("low"),
          ]),
          location: text,
          rationale: text,
          evidence: text,
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

/** Critical and high findings get the one revision; medium and low are reported. */
export const blocking = (finding: Pick<Finding, "severity">): boolean =>
  finding.severity === "critical" || finding.severity === "high";

/**
 * Why the gate cannot start for these records, or undefined when it can:
 * an archived objective, an active phase (an executor runs it, or it was
 * interrupted: one executor at a time), an open decision other than one a
 * blocked phase waits on (that phase stays blocked through replanning), or
 * no outcome or no requirements yet.
 */
export function planningRefusal(
  records: Pick<ObjectiveRecords, "objective" | "decisions" | "plan">,
): string | undefined {
  const { objective, decisions, plan } = records;
  if (objective.archive) return `Objective ${objective.title} is archived`;
  const active = (plan?.phases ?? []).filter((p) => p.state === "active");
  if (active.length)
    return `${active.map((p) => p.id).join(", ")} ${active.length === 1 ? "is" : "are"} active: an executor is running ${active.length === 1 ? "it" : "them"}, or was interrupted. Plan again once it has stopped.`;
  const held = new Set(
    (plan?.phases ?? []).flatMap((p) =>
      p.state === "blocked" && p.blockedOn ? [p.blockedOn] : [],
    ),
  );
  const open = decisions.filter((d) => d.state === "open" && !held.has(d.id));
  if (open.length)
    return `${open.length === 1 ? "Decision" : "Decisions"} ${open.map((d) => d.id).join(", ")} ${open.length === 1 ? "is" : "are"} open: decide or defer ${open.length === 1 ? "it" : "them"} before planning`;
  if (!objective.outcome.trim())
    return "The objective has no outcome yet: write it before planning";
  if (!objective.requirements.length)
    return "The objective has no requirements yet: write them before planning";
  return undefined;
}

/**
 * Whether a plan comes before any build: there is none, or a proposal waits
 * for the user, which a phase in progress goes before.
 */
export const planFirst = ({
  plan,
  proposal,
}: Pick<ObjectiveRecords, "plan" | "proposal">): boolean =>
  !plan ||
  (proposal !== undefined && !plan.phases.some((p) => p.state === "active"));

/**
 * The attempted, unfinished phases whose work may remain in a worktree,
 * for `validatePlan`'s `residue`: a loop's phase while the objective
 * worktree is dirty. A worktree whose status cannot be read counts as dirty.
 */
export async function planResidue(
  exec: Exec,
  _repo: Repository,
  objective: Objective,
  plan: InstalledPlan | undefined,
): Promise<Set<string>> {
  const residue = new Set<string>();
  let dirty: boolean | undefined;
  for (const phase of plan?.phases ?? []) {
    if (phase.state === "done" || !attempted(phase)) continue;
    dirty ??= await worktreeDirty(exec, objective.worktree);
    if (dirty) residue.add(phase.id);
  }
  return residue;
}
async function worktreeDirty(exec: Exec, worktree: string): Promise<boolean> {
  if (!fs.existsSync(worktree)) return false;
  try {
    const result = await exec.exec("git", ["status", "--porcelain"], {
      cwd: worktree,
    });
    return result.code !== 0 || result.stdout.trim() !== "";
  } catch {
    return true;
  }
}

export interface PlanningGate extends SnapshotAgent {
  /** Hears that nothing refuses the pass: from here on it plans. */
  begun?(): void;
  /** Puts the proposal to the user; true installs it. */
  approve(
    title: string,
    document: string,
  ): Promise<boolean | "build" | "save" | "later" | { feedback: string }>;
}
type Findings = Static<typeof planFindingsSchema>["findings"];
/** How the review's critical/high findings were answered. */
export type Revision =
  | { status: "none" }
  /** Revised into the proposal shown; final, not reviewed again. */
  | { status: "revised"; from: number }
  /** The revision failed validation twice: the reviewed proposal is shown. */
  | { status: "refused"; refusals: PlanRefusal[] };
export type PlanningOutcome =
  | {
      status: "installed" | "declined";
      proposal: number;
      findings: Finding[];
      revision: Revision;
      plan?: InstalledPlan;
      approval?: string;
    }
  /** What it was made for changed meanwhile: kept, and never put to the user. */
  | { status: "outdated"; proposal: number }
  /** No plan validated after one round of refusals; nothing was saved. */
  | { status: "invalid"; refusals: PlanRefusal[] };

const PLAN =
  "Write the whole next plan for this objective as the requested JSON, following your instructions. `installed` is the plan installed now (null for the first plan); `nextPhase` is the id the first new phase takes.";
const DECLINED =
  "`declined` is the last proposal, which the user declined or which the objective changed under; what they want changed is in the objective and decisions as they stand now. Reuse what still holds.";
const REFUSED =
  "Validation refused `previousPlan` for the reasons in `refusals`. Fix every one and write the whole plan again. This is the last attempt.";
const REVISE =
  "The plan review found critical or high problems in `previousPlan`. Address or rebut each finding (a rebuttal is a risks entry naming the finding and why it stands); weigh the medium and low ones. Write the whole plan again. This revision is final: it is not reviewed again.";
const REVIEW =
  "Plan review: review `proposal.plan` against the objective, its decided decisions and the code in this checkout, as your instructions describe. `installed` is the plan installed now, if any: done and active phases are carried from it unchanged. Report findings; none when the plan holds.";

/** Plans, validates, reviews, revises once, and puts the result to the user. */
export async function planObjective(
  gate: PlanningGate,
  key: string,
): Promise<PlanningOutcome> {
  gate.signal?.throwIfAborted();
  const { exec, repo } = gate;
  const ready = () => {
    const records = readableRecords(repo, key);
    const refusal = planningRefusal(records);
    if (refusal) throw new Error(refusal);
    // One executor at a time, and no planning beside it: a loop's final
    // acceptance or a run's drain holds the lock with no phase active.
    if (lockPresent(executorLock(repo, key)))
      throw new Error(
        executorRefusal(
          repo,
          key,
          "A build is running for this objective. Plan again once it has stopped.",
        ),
      );
    return records;
  };
  ready();
  let owner: ReturnType<typeof acquireOwnership>;
  try {
    owner = acquireOwnership(planningLock(repo, key));
  } catch (error) {
    if (error instanceof OwnershipUnavailable)
      throw new Error("A planning pass for this objective is already running");
    throw error;
  }
  try {
    // Read again under the lock: another pass may have installed meanwhile.
    const records = ready();
    const { objective, decisions, plan: previous } = records;
    const commit = await integrationGit(exec, repo.commonDir)
      .resolve(`refs/heads/${objective.branch}`)
      .catch(() => {
        throw new Error(
          `Branch ${objective.branch} is missing: the objective's code is gone`,
        );
      });
    const residue = await planResidue(exec, repo, objective, previous);
    const context: PlanContext = {
      checks: projectCommands(repo.root),
      objective,
      decisions,
      previous,
      residue,
    };
    const declined =
      records.proposal !== undefined
        ? loadProposal(repo, key, records.proposal)
        : undefined;
    const frozenChecks = readChecks(repo.root);
    const identity = digest({
      commit,
      objective,
      decisions,
      previous,
      checks: frozenChecks,
    });
    /** Whether the objective is another than the one `number` was made for. */
    const changed = (tip: string, number: number) => {
      const current = loadRecords(repo, key);
      return (
        identity !==
          digest({
            commit: tip,
            objective: current.objective,
            decisions: current.decisions,
            previous: current.plan,
            checks: readChecks(repo.root),
          }) || current.proposal !== number
      );
    };
    const tipNow = () =>
      integrationGit(exec, repo.commonDir).resolve(
        `refs/heads/${objective.branch}`,
      );
    gate.begun?.();
    const history = journalEvents(repo, key);
    const cached = history.findLast(
      (e) => e.type === "proposal-reviewed" || e.type === "proposal-feedback",
    );
    const prior = cached?.data as
      | {
          identity: string;
          number: number;
          findings: Finding[];
          revision: Revision;
          feedback: string;
        }
      | undefined;
    const reuse =
      declined &&
      cached?.type === "proposal-reviewed" &&
      prior?.number === declined.number &&
      prior.identity === identity;
    const drafted: Drafted = reuse
      ? {
          proposal: declined,
          findings: prior.findings,
          revision: prior.revision,
        }
      : await withSnapshot(gate, key, commit, "plan", (snapshot) =>
          draftAndReview(
            snapshot,
            repo,
            key,
            context,
            declined,
            async (number) => changed(await tipNow(), number),
            cached?.type === "proposal-feedback" ? prior?.feedback : undefined,
          ),
        );
    const ended = (status: PlanningOutcome["status"]) =>
      journal(repo, key, "planning-ended", { status });
    if ("refusals" in drafted) {
      ended("invalid");
      return { status: "invalid", refusals: drafted.refusals };
    }
    if ("outdated" in drafted) {
      ended("outdated");
      return { status: "outdated", proposal: drafted.outdated };
    }
    const { proposal, findings, revision } = drafted;
    if (!reuse)
      journal(repo, key, "proposal-reviewed", {
        number: proposal.number,
        identity,
        findings,
        revision,
      });
    gate.signal?.throwIfAborted();
    // The discussion goes on while it plans: nobody is asked to approve a
    // plan that could not be installed.
    if (changed(await tipNow(), proposal.number)) {
      ended("outdated");
      return { status: "outdated", proposal: proposal.number };
    }
    const approved = await gate.approve(
      `Plan for ${objective.title}`,
      approvalDocument(
        proposal,
        findings,
        revision,
        uncitedDesign(objective, proposal.plan),
      ),
    );
    gate.signal?.throwIfAborted();
    if (!approved || typeof approved === "object")
      journal(repo, key, "proposal-feedback", {
        number: proposal.number,
        feedback: approved ? approved.feedback : "Revise the declined plan.",
      });
    if (!approved || approved === "later" || typeof approved === "object") {
      ended("declined");
      return {
        status: "declined",
        proposal: proposal.number,
        findings,
        revision,
      };
    }
    const tip = await tipNow();
    // Under the records lock from this read to the installation: the plan
    // is installed, and its design digests taken, from the objective and
    // decisions that were approved, or not at all.
    const { plan, approval } = withRecords(repo, key, () => {
      // Stopped since the answer: whoever stopped it was told that nothing is
      // installed.
      gate.signal?.throwIfAborted();
      // An executor that started since reads the plan it finds: none is
      // installed under one.
      if (lockPresent(executorLock(repo, key)))
        throw new Error(
          executorRefusal(
            repo,
            key,
            "A build started during approval. Plan again once it has stopped.",
          ),
        );
      if (changed(tip, proposal.number))
        throw new Error(
          "The tip or objective changed during approval. /obj start shows a plan for it as it is now.",
        );
      const plan = installPlan(repo, key, proposal.number, { residue });
      ended("installed");
      const approval =
        approved === "build"
          ? digest({ tip, plan, objective, decisions, checks: frozenChecks })
          : undefined;
      if (approval)
        journal(repo, key, "build-approved", {
          proposal: proposal.number,
          identity: approval,
          tip,
        });
      return { plan, approval };
    });
    return {
      status: "installed",
      ...(approval ? { approval } : {}),
      proposal: proposal.number,
      findings,
      revision,
      plan,
    };
  } finally {
    owner.release();
  }
}

type Drafted =
  | { proposal: Proposal; findings: Finding[]; revision: Revision }
  /** A plan for what the objective no longer is, kept for the next pass. */
  | { outdated: number }
  | { refusals: PlanRefusal[] };
async function draftAndReview(
  snapshot: Snapshot,
  repo: Repository,
  key: string,
  context: PlanContext,
  declined: Proposal | undefined,
  /** Whether the objective is another than the one a proposal was made for. */
  changed: (number: number) => Promise<boolean>,
  feedback?: string,
): Promise<Drafted> {
  const { objective, decisions, previous } = context;
  // The digests are the store's bookkeeping, not part of what is planned.
  const { designDigests: _digests, ...shown } = previous ?? {};
  const subject = {
    objective: {
      title: objective.title,
      outcome: objective.outcome,
      requirements: objective.requirements,
      nonGoals: objective.nonGoals,
      constraints: objective.constraints,
      design: objective.design,
    },
    // A ruling on a failed final acceptance is no direction for a plan.
    decisions: decisions.filter((d) => !isVerifyRuling(d)),
    installed: previous ? shown : null,
    // Pending phases planned for design points that read otherwise now.
    ...(previous && staleDesign(previous, objective.design).length
      ? {
          changedDesign: staleDesign(previous, objective.design).map(
            staleDesignLine,
          ),
        }
      : {}),
    ...(snapshot.provisioning ? { provisioning: snapshot.provisioning } : {}),
  };
  const draft = (feedback: Record<string, unknown>) =>
    snapshot.ask(
      "planner",
      "spec",
      JSON.stringify({
        ...feedback,
        ...subject,
        nextPhase: nextPhaseId(previous),
        ...(declined
          ? { declined: { number: declined.number, plan: declined.plan } }
          : {}),
      }),
      planDraftSchema,
    );
  /** One plan, and once more with the refusals when validation refuses it. */
  const attempt = async (
    feedback: Record<string, unknown>,
    moot = async () => false,
  ) => {
    const first = await draft(feedback);
    const verdict = validatePlan(first, context);
    // Its refusals do as they are when nobody works on it any more.
    if (verdict.ok || (await moot())) return verdict;
    return validatePlan(
      await draft({
        ...feedback,
        instructions: `${REFUSED}\n\n${feedback.instructions}`,
        refusals: describeRefusals(verdict.refusals),
        previousPlan: first,
      }),
      context,
    );
  };
  const instructions = declined
    ? `${PLAN} ${DECLINED} User feedback: ${JSON.stringify(feedback ?? "")}`
    : PLAN;
  const planned = await attempt({ instructions });
  if (!planned.ok) return { refusals: planned.refusals };
  const reviewed = saveProposal(repo, key, planned.plan);
  // Nobody is asked about one that is out of date, so nobody works on it.
  if (await changed(reviewed.number)) return { outdated: reviewed.number };
  const { findings: raw } = await snapshot.ask(
    "plan-review",
    "plan-review",
    JSON.stringify({
      instructions: REVIEW,
      ...subject,
      proposal: { number: reviewed.number, plan: reviewed.plan },
    }),
    planFindingsSchema,
  );
  const findings = recorded(raw);
  saveReview(repo, key, reviewed.number, findings);
  if (!findings.some(blocking))
    return { proposal: reviewed, findings, revision: { status: "none" } };
  let outran = false;
  const moot = async () => {
    outran ||= await changed(reviewed.number);
    return outran;
  };
  if (await moot()) return { outdated: reviewed.number };
  const revised = await attempt(
    {
      instructions: REVISE,
      previousPlan: reviewed.plan,
      review: findings,
    },
    moot,
  );
  if (!revised.ok && outran) return { outdated: reviewed.number };
  if (!revised.ok)
    return {
      proposal: reviewed,
      findings,
      revision: { status: "refused", refusals: revised.refusals },
    };
  return {
    proposal: saveProposal(repo, key, revised.plan),
    findings,
    revision: { status: "revised", from: reviewed.number },
  };
}
function recorded(findings: Findings): Finding[] {
  return findings.map((f) => ({ ...f, disposition: "open" as const }));
}

function findingLine(finding: Finding): string {
  return `- ${finding.id} (${finding.severity}) ${finding.location}: ${finding.rationale}`;
}
const UNCITED = "## In the spec, in no phase";
/**
 * What the approval shows: the proposal rendered as `phases.md` would
 * render it, then the review and what became of its findings.
 */
export function approvalDocument(
  proposal: Pick<Proposal, "number" | "plan">,
  findings: readonly Finding[],
  revision: Revision,
  /** The design points no phase of the proposal cites (`uncitedDesign`). */
  uncited: readonly DesignPoint[] = [],
): string {
  const lines = findings.map(findingLine).join("\n");
  const review =
    revision.status === "revised"
      ? `The review of proposal ${revision.from} found critical or high problems. This is its one revision, which answers them (a rebuttal is a risk entry) and is final: it was not reviewed again. The findings on proposal ${revision.from}:\n\n${lines}`
      : revision.status === "refused"
        ? `The review found critical or high problems, and their revision failed validation twice, so it was discarded. This is the reviewed proposal with its findings unresolved:\n\n${lines}\n\nThe revision's refusals:\n\n${describeRefusals(revision.refusals)}`
        : findings.length
          ? `No critical or high findings. Remaining findings:\n\n${lines}`
          : "The review found nothing.";
  // Not a failure: the user decides whether the plan is missing something
  // or the point needs no work.
  const unbound = uncited.length
    ? `\n\n${UNCITED}\n\nNo phase cites these design points, so no phase is held to them. Approve if they need no work; otherwise decline and say what is missing.\n\n${uncited.map((g) => `- ${g.id}: ${g.title}`).join("\n")}`
    : "";
  return `${renderPhases(proposal.plan, `Proposed plan ${proposal.number}`).trimEnd()}${unbound}\n\n## Review\n\n${review}\n`;
}

/**
 * What the approval shows before it is expanded: the document's title, its
 * phases, the findings that are critical or high, and the design points no
 * phase cites, which the user approves knowingly or not at all.
 */
export function approvalSummary(document: string): string {
  let uncited = false;
  return document
    .split("\n")
    .filter((line) => {
      if (line.startsWith("## ")) uncited = line === UNCITED;
      return (
        line.startsWith("# ") ||
        line.startsWith("### ") ||
        line.includes("critical") ||
        line.includes("high") ||
        (uncited && (line === UNCITED || line.startsWith("- ")))
      );
    })
    .join("\n");
}

/** No plan validated: nothing was saved, and why was told. */
export class NoPlan extends Error {
  constructor(outcome: PlanningOutcome) {
    super(planningSummary(outcome));
    this.name = "NoPlan";
  }
}
/** The plan was approved and installed, and then its build did not start. */
export class NotBuilt extends Error {
  constructor(why: string) {
    super(`The plan is installed, but its build did not start: ${why}`);
    this.name = "NotBuilt";
  }
}

/** The gate's outcome in one line, then any refusals. */
export function planningSummary(outcome: PlanningOutcome): string {
  switch (outcome.status) {
    case "installed":
      return `Plan ${outcome.proposal} installed · ${outcome.plan?.phases.length ?? 0} phases`;
    case "declined":
      return `Plan ${outcome.proposal} declined · kept as a proposal; the objective is planning`;
    case "outdated":
      return `Plan ${outcome.proposal} is out of date · the objective changed while it was planned`;
    default:
      return `No plan: validation refused it twice\n${describeRefusals(outcome.refusals)}`;
  }
}
