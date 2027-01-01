import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { type Static, Type } from "typebox";
import {
  acquireOwnership,
  type Exec,
  OwnershipUnavailable,
} from "../../core/execution/api.ts";
import { wordsCapped } from "../../core/layout/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import { integrationGit } from "../../core/worktree/api.ts";
import {
  type CheckEdits,
  type ChecksRead,
  checkEdits,
  checksOf,
  projectChecks,
  projectCommands,
  type RepoCheck,
  readChecks,
  sameOrder,
  toCommand,
} from "./checks.ts";
import { type Finding, identifier } from "./contracts.ts";
import {
  commandIdentity,
  droppedBy,
  few,
  phaseCounts,
  renderPhases,
} from "./documents.ts";
import { nextPhase } from "./loop.ts";
import {
  citedSpikes,
  type Decision,
  type DesignPoint,
  type EndedCheck,
  type InstalledPlan,
  isEnded,
  type JournalPayload,
  keptPhases,
  nextPhaseId,
  type Objective,
  type PlanDraft,
  type Proposal,
  planDraftSchema,
  retirements,
  SPIKES_NOTE,
  type Spike,
  type SpikeReference,
  settlesNothing,
  spikeOwed,
  spikeUnsettled,
  spikeWaits,
  staleDesign,
  staleDesignLine,
} from "./objective.ts";
import { executorRefusal, passRefusal } from "./objective-owner.ts";
import type { ChatQuestion } from "./objective-questions.ts";
import {
  type Snapshot,
  type SnapshotAgent,
  withCheckout,
} from "./objective-research.ts";
import {
  aheadOf,
  assertHolds,
  type BuildOrder,
  executorLock,
  installPlan,
  journal,
  journalEvents,
  loadDecisions,
  loadObjective,
  loadPlan,
  loadProposal,
  loadRecords,
  type ObjectiveRecords,
  PlanRefused,
  pendingProposal,
  planningLock,
  readableRecords,
  saveProposal,
  saveReview,
  wantedBy,
  withRecords,
} from "./objective-store.ts";
import {
  attempted,
  describeRefusals,
  type PlanContext,
  type PlanRefusal,
  sayRefusals,
  uncitedDesign,
  validatePlan,
} from "./plan-validation.ts";
import { advice } from "./refusals.ts";
import { digest, lockPresent, type Repository } from "./store.ts";

/**
 * The planning gate: the run's spec stage and spec review moved up to the
 * objective and made repeatable. The planner (the `spec` row) writes the
 * whole next plan from the objective branch's HEAD, read in the objective's
 * own worktree while that is this very commit and in a snapshot otherwise;
 * `validatePlan` refusals go back to it once; the plan review (the
 * `plan-review` row) reads the saved proposal, and critical or high findings
 * get exactly one revision, final and validated like the first. Then it
 * waits for the user, and the gate is over: `waitingPlan` is what waits, for as
 * long as it takes, and only their approval installs it (`installApproved`), as
 * `plan.json`. Never automatic.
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
 * interrupted: one executor at a time), a spike the user has yet to judge
 * (what they make of it belongs in the plan), an open decision
 * other than one a blocked phase waits on (that phase stays blocked through
 * replanning), or no outcome or no requirements yet.
 */
export function planningRefusal(
  records: Pick<ObjectiveRecords, "objective" | "decisions" | "plan"> &
    Partial<Pick<ObjectiveRecords, "spikes">>,
): string | undefined {
  const { objective, decisions, plan, spikes = [] } = records;
  if (objective.archive) return `Objective ${objective.title} is archived`;
  const active = (plan?.phases ?? []).filter((p) => p.state === "active");
  if (active.length)
    return `${active.map((p) => p.id).join(", ")} ${active.length === 1 ? "is" : "are"} active: an executor is running ${active.length === 1 ? "it" : "them"}, or was interrupted. Plan again once it has stopped.`;
  const owed = spikes.filter(spikeOwed);
  if (owed.length) {
    const ids = owed.map((s) => s.id);
    const one = ids.length === 1;
    // A turn of one runs: what it builds is theirs to judge after it.
    return owed.every(spikeWaits)
      ? `${one ? "Spike" : "Spikes"} ${ids.join(", ")} ${one ? "waits" : "wait"} for the user's judgement, which the plan is to be made with: plan once they have said what they make of ${one ? "it" : "each"}${advice.endSpikes}`
      : `${one ? "Spike" : "Spikes"} ${ids.join(", ")} ${one ? "is" : "are"} the user's to judge, and ${one ? "its" : "a"} turn still runs: plan once they have seen what it builds and said what they make of it${advice.endSpikes}`;
  }
  const unsettled = spikes.find(spikeUnsettled);
  if (unsettled)
    return `Spike ${unsettled.id} was ended for the plan, but some of its processes still run (${unsettled.undrained}), so what it wrote is not saved yet. They have to be ended first; its worktree is ${unsettled.worktree}${advice.savesSpike}`;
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
 * Whether a plan comes before any build: there is none, a proposal waits for
 * the user, or they want the installed one changed (`wanted`). A phase in
 * progress goes before the last two.
 */
export const planFirst = ({
  plan,
  proposal,
  wanted,
}: Pick<ObjectiveRecords, "plan" | "proposal" | "wanted">): boolean =>
  !plan ||
  ((proposal !== undefined || wanted !== undefined) &&
    !plan.phases.some((p) => p.state === "active"));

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
}
type Findings = Static<typeof planFindingsSchema>["findings"];
/** What the planner's revision says of each finding of the review. */
const answersSchema = Type.Array(
  Type.Object(
    {
      finding: identifier,
      changed: Type.Boolean({
        description: "Whether the plan was changed for the finding.",
      }),
      answer: Type.String({
        minLength: 1,
        description:
          "In a sentence or two of plain words, for the user: what was changed for it, or why the plan stands.",
      }),
    },
    { additionalProperties: false },
  ),
  { description: "One entry for each finding in `review`, by its id." },
);
const revisedDraftSchema = Type.Object(
  { ...planDraftSchema.properties, answers: answersSchema },
  { additionalProperties: false },
);
type Answers = Static<typeof answersSchema>;
/** How the review's critical/high findings were answered. */
export type Revision =
  | { status: "none" }
  /** Revised into the proposal shown; final, not reviewed again. An older Orca asked for no answers. */
  | { status: "revised"; from: number; answers?: Answers }
  /** The revision failed validation twice: the reviewed proposal is shown. */
  | { status: "refused"; refusals: PlanRefusal[]; answers?: Answers }
  /** The revision was the same plan again, which answers nothing: it is shown. */
  | { status: "unchanged"; answers?: Answers };
export type PlanningOutcome =
  /** It waits for the user's answer (`waitingPlan`). */
  | { status: "presented"; proposal: number }
  /** The user answered the one that waited while it was looked at. */
  | { status: "answered"; proposal: number }
  /** What it was made for changed meanwhile: kept, and never put to the user. */
  | { status: "outdated"; proposal: number }
  /** No plan validated after one round of refusals; nothing was saved. */
  | { status: "invalid"; refusals: PlanRefusal[] };

const PLAN =
  "Write the whole next plan for this objective as the requested JSON, following your instructions. `installed` is the plan installed now (null for the first plan); `nextPhase` is the id the first new phase takes.";
/** Said with every request that has the planner write a plan. */
const SPIKES =
  "`spikes`, when given, is reference data as its `note` says: plan from the spec. A spike sets no requirement and no design, but what it found about how to measure is evidence that acceptance goes by. A spike changes no citation: a phase cites the design points it realizes and the decided decisions that direct it, as your instructions say, and its implementer is then given the spikes those rest on. A spike that no design point and no decision cites was ended early, by the user so that this plan could be made or with its session: what it found by then stands, and they judged none of it.";
const DECLINED =
  "`declined` is the last proposal, which the user wants changed or which the objective changed under; the objective and decisions are as they stand now. Reuse what still holds.";
const REFUSED =
  "Validation refused `previousPlan` for the reasons in `refusals`. Fix every one and write the whole plan again. This is the last attempt.";
const REVISE =
  "The plan review found critical or high problems in `reviewedPlan`. Change that plan for each finding that is right, and weigh the medium and low ones. Say of every finding in `answers` whether the plan you answer with was changed for it from `reviewedPlan`, and what was changed or why it stands: the user reads that beside the finding, and nobody checks it again, so claim no more than you did. Write the whole plan again. This revision is final: it is not reviewed again.";
const REVIEW =
  "Plan review: review `proposal.plan` against the objective, its decided decisions and the code in this checkout, as your instructions describe. `installed` is the plan installed now, if any: done and active phases are carried from it unchanged, but for a done one that a decision of the user's drops now (`dropped`). One that has `dropped` in `installed` already is history, whatever its decision says now. `spikes`, when given, is reference data as its `note` says: a spike sets no requirement and no design, and a plan is held to the spec for those, but what a spike found about how to measure is evidence that acceptance goes by. A plan that would pass off what a spike only faked as the real thing, where the spec asks for the real thing, is a finding. Report findings; none when the plan holds.";

/**
 * What a proposal is made for: when any of it is another, the proposal is out
 * of date. The repository's checks are in it only where they are given: a plan
 * may still hold with others (`holding`), and a review is of the very ones.
 */
const planIdentity = (
  {
    objective,
    decisions,
    plan,
    spikes = [],
  }: Pick<ObjectiveRecords, "objective" | "decisions" | "plan"> &
    Partial<Pick<ObjectiveRecords, "spikes">>,
  commit: string,
  checks?: ChecksRead,
): string => {
  // What the planner read of them: a plan made on other findings, or on
  // another judgement, is out of date. None cited leaves the digest as it
  // was before spikes were handed on.
  const cited = planSpikes(objective, decisions, spikes);
  return digest({
    commit,
    objective,
    decisions,
    previous: plan,
    checks,
    ...(cited.length ? { spikes: cited } : {}),
  });
};
/**
 * Whether a plan presented under `identity` was made for the records as
 * they stand. One presented before spikes were handed to the planner says
 * nothing of them: it holds while everything else does, but for those the user
 * had ended for a plan (`forPlan`), which no such plan has read.
 */
const madeFor = (
  identity: string,
  records: Parameters<typeof planIdentity>[0],
  commit: string,
  checks?: ChecksRead,
): boolean =>
  identity === planIdentity(records, commit, checks) ||
  identity ===
    planIdentity(
      { ...records, spikes: records.spikes?.filter((s) => s.forPlan) },
      commit,
      checks,
    );
/**
 * What of the repository's checks is another since a plan was made with `made`;
 * undefined when nothing is. The file's date and its provenance are no change,
 * and their order is one only where `plan` runs any in another order for it, by
 * what it has ended until then. No later phase runs more than the next, and the
 * final acceptance runs the very same command once.
 */
export function checksSince(
  made: readonly RepoCheck[],
  now: ChecksRead,
  plan: PlanDraft,
): CheckEdits | undefined {
  const is = checksOf(now);
  const { added, removed, changed } = checkEdits(made, is);
  const moved = (ended: readonly EndedCheck[], final: boolean) => {
    const run = (checks: readonly RepoCheck[]) => {
      const known = new Set<string>();
      return (
        (["phase", ...(final ? ["final"] : [])] as const)
          .flatMap((gate) => checks.filter((c) => c.gate === gate))
          .filter((c) => {
            const command = toCommand(c);
            const same = commandIdentity(command);
            if (isEnded(ended, command) || (final && known.has(same)))
              return false;
            known.add(same);
            return true;
          })
          // Which id a shared run goes by says nothing of when it runs.
          .map((c) => (final ? { ...c, id: commandIdentity(toCommand(c)) } : c))
      );
    };
    return !sameOrder(run(made), run(is));
  };
  const reordered =
    moved(retirements(plan, nextPhase(plan)?.id), false) ||
    moved(
      keptPhases(plan).flatMap((p) => p.retires ?? []),
      true,
    );
  return added.length + removed.length + changed.length || reordered
    ? { added, removed, changed, ...(reordered ? { reordered } : {}) }
    : undefined;
}
/** What `edits` come to in words, with at most `most` ids of a kind: `lint, types are gone, e2e is new`. */
export function editsSay(
  { added, removed, changed, reordered }: CheckEdits,
  most = Number.POSITIVE_INFINITY,
): string {
  const say = (checks: readonly { id: string }[], one: string, more: string) =>
    checks.length
      ? [
          `${few(
            checks.map(({ id }) => id),
            most,
          )} ${checks.length === 1 ? one : more}`,
        ]
      : [];
  return [
    ...say(removed, "is gone", "are gone"),
    ...say(added, "is new", "are new"),
    ...say(
      changed.map(({ to }) => to),
      "changed",
      "changed",
    ),
    ...(reordered ? ["they run in another order"] : []),
  ].join(", ");
}
/** Whether the rules of a plan still take `plan`, with these `checks`. */
const stillFits = (
  plan: PlanDraft,
  { objective, decisions, plan: previous }: ObjectiveRecords,
  residue: ReadonlySet<string>,
  checks: readonly RepoCheck[],
): boolean =>
  validatePlan(plan, {
    checks: checks.map(toCommand),
    objective,
    decisions,
    previous,
    residue,
  }).ok;
/**
 * The spikes a plan is made with: those the design and the decisions it plans
 * from cite, and those the user had ended so that it could be made.
 */
const planSpikes = (
  objective: Objective,
  decisions: readonly Decision[],
  spikes: readonly Spike[],
): SpikeReference[] =>
  citedSpikes(
    [
      ...objective.design,
      ...decisions.filter((d) => !settlesNothing(d)),
      { evidence: spikes.filter((s) => s.forPlan).map((s) => s.id) },
    ],
    spikes,
  );

/**
 * What moves whether a plan waits, by the last of them. An approval alone does
 * not: what came of it follows at once, unless Orca ended in between.
 */
const PLAN_EVENTS: readonly string[] = [
  "plan-presented",
  "plan-outdated",
  "proposal-feedback",
  "proposed",
  "plan-installed",
];
/**
 * The plan that waits for the user's approval, whichever session asked: it does
 * until they approve it, ask for changes, or another one is made. That the
 * objective changed under it is said once they approve.
 */
export function waitingPlan(
  repo: Repository,
  key: string,
):
  | (JournalPayload<"plan-presented"> & {
      asks: ChatQuestion;
      /** Where in the journal it was put before them. */
      at: number;
      /** Whether an approval of it was recorded, of which nothing came. */
      interrupted: boolean;
    })
  | undefined {
  // Asked every second of every objective: most have none, and no journal is read.
  if (pendingProposal(repo, key) === undefined) return undefined;
  const events = journalEvents(repo, key);
  const at = events.findLastIndex(({ type }) => PLAN_EVENTS.includes(type));
  const last = events[at];
  if (last?.type !== "plan-presented" || loadObjective(repo, key).archive)
    return undefined;
  const presented = last.data as JournalPayload<"plan-presented">;
  return {
    ...presented,
    asks: {
      id: presented.question,
      title: `Build plan ${presented.proposal}?`,
    },
    at,
    interrupted: events.slice(at).some(({ type }) => type === "plan-answered"),
  };
}

/**
 * Whether the plan that waits as `waits` was put before the user on an approval
 * they gave before it, and what that does was cut off: one of which an approval
 * was recorded waits for them again, as any other.
 */
export function cutOffAhead(
  repo: Repository,
  key: string,
  { question, interrupted }: { question: string; interrupted: boolean },
): boolean {
  if (interrupted) return false;
  const events = journalEvents(repo, key);
  const installed = loadPlan(repo, key)?.proposal;
  const at = events.findLastIndex(
    ({ type, data }) =>
      type === "plan-presented" &&
      (data as JournalPayload<"plan-presented">).question === question,
  );
  return (
    aheadOf(events, installed) !== undefined &&
    aheadOf(events.slice(0, at), installed) !== undefined
  );
}

/** The proposal that was shown as `presented`, unless another one is there now. */
function shownProposal(
  repo: Repository,
  key: string,
  { proposal: number, digest: shown }: JournalPayload<"plan-presented">,
): Proposal | undefined {
  if (pendingProposal(repo, key) !== number) return undefined;
  const proposal = loadProposal(repo, key, number);
  return digest(proposal) === shown ? proposal : undefined;
}
/**
 * The same, if what it was made for is what the records and the branch at `tip`
 * still say, and if it still fits the checks: with a file that does not read
 * nobody can say, and it is not out of date for that. `changed` is what of them
 * is another since: without a proposal, what it does not fit any more.
 */
function holding(
  repo: Repository,
  key: string,
  presented: JournalPayload<"plan-presented">,
  records: ObjectiveRecords,
  tip: string,
  residue: ReadonlySet<string>,
  checks: ChecksRead,
): { proposal?: Proposal; changed?: CheckEdits } {
  const { identity, checks: made } = presented;
  const proposal = madeFor(identity, records, tip, made ? undefined : checks)
    ? shownProposal(repo, key, presented)
    : undefined;
  const changed = proposal && made && checksSince(made, checks, proposal.plan);
  if (!changed) return { proposal };
  const fits = (them: readonly RepoCheck[]) =>
    stillFits(proposal.plan, records, residue, them);
  if (checks.state !== "valid" || fits(checks.file.checks))
    return { proposal, changed };
  // What the worktree has since may be against it too, with any checks.
  return fits(made) ? { changed } : {};
}

/**
 * The plan that waits as the chat shows it, from the records; undefined when
 * those have another in its place, which nobody has reviewed.
 */
export function presentedPlan(
  repo: Repository,
  key: string,
  presented: JournalPayload<"plan-presented">,
):
  | {
      title: string;
      /** The same in the objective's own chat, which knows what it is for. */
      name: string;
      summary: string;
      details: string;
      /** The serious findings of its review that stand open, a line each: it was not changed for them, or the planner does not say so. */
      serious: string[];
    }
  | undefined {
  const objective = loadObjective(repo, key);
  const proposal = shownProposal(repo, key, presented);
  if (!proposal) return undefined;
  const { findings, revision } = reviewed(repo, key, presented.proposal) ?? {
    findings: [],
    revision: { status: "none" },
  };
  const details = approvalDocument(
    proposal,
    findings,
    revision,
    uncitedDesign(objective, proposal.plan),
    loadDecisions(repo, key),
    loadPlan(repo, key),
  );
  // What a plan was changed for is no alarm, and nobody is told that it is
  // solved: no review has seen the change. What the planner did not accept is
  // the user's to know before they approve, so the closed row has it.
  const found = answeredFindings(findings, revision);
  const serious = leftOpen(found, revision);
  // The review is to judge what a plan ends, and never saw what came after it.
  const ends = ({ plan }: Proposal) =>
    plan.phases.flatMap((p) =>
      (p.retires ?? []).map((r) => ({
        check: r.check,
        what: digest([p.id, r.check, r.ran]),
      })),
    );
  const seen =
    revision.status === "revised"
      ? ends(loadProposal(repo, key, revision.from))
      : ends(proposal);
  // Another phase that ends it, or another command, is another thing to judge.
  const unseen = ends(proposal)
    .filter(({ what }) => !seen.some((one) => one.what === what))
    .map(({ check }) => check);
  const says = reviewSays(found, revision);
  const review = says ? ` · ${serious.length ? "! " : ""}${says}` : "";
  const { total, dropped } = phaseCounts(proposal.plan.phases);
  const name = `Plan ${presented.proposal} · ${total} phase${total === 1 ? "" : "s"}${dropped}${review}`;
  const unjudged = (most: number) =>
    unseen.length
      ? [
          `! The plan ends ${few(unseen, most)} since its review, which did not judge that`,
        ]
      : [];
  return {
    title: `Plan for ${objective.title}${review}`,
    name,
    summary: [
      ...serious.flatMap((f) => [
        `! ${f.id} (${f.severity}) ${plainText(wordsCapped(f.rationale, FOUND_CHARS))}`,
        // What it says of a plan that was thrown away is in the whole document.
        ...(revision.status === "refused"
          ? []
          : f.answer
            ? [
                `  The planner: ${plainText(wordsCapped(f.answer, FOUND_CHARS))}`,
              ]
            : "answers" in revision
              ? ["  The planner says nothing of it"]
              : []),
      ]),
      ...unjudged(3),
      approvalSummary(proposal),
    ].join("\n"),
    // Whoever reads the whole document sees no row, and it ends with the review.
    details: [details, ...unjudged(unseen.length)].join("\n"),
    serious: serious.map((f) => findingLine(f).slice("- ".length)),
  };
}
/** A finding and what the planner says of it. */
interface Answered extends Finding {
  /** Whether the plan was changed for it; absent where the planner does not say. */
  changed?: boolean;
  answer?: string;
}
function answeredFindings(
  findings: readonly Finding[],
  revision: Revision,
): Answered[] {
  const answers = "answers" in revision ? (revision.answers ?? []) : [];
  return findings.map((finding) => {
    const said = answers.filter((a) => a.finding === finding.id);
    if (!said.length) return { ...finding };
    const [{ changed }] = said;
    return {
      ...finding,
      // A plan that stayed as it was is changed for none, whatever it says, and
      // two answers that differ say nothing certain.
      ...(revision.status === "revised" &&
      said.every((a) => a.changed === changed)
        ? { changed }
        : {}),
      answer: said.map((a) => a.answer).join(" "),
    };
  });
}
/** The serious ones that a revision leaves open; none where an older Orca asked for no answers. */
const leftOpen = (
  found: readonly Answered[],
  revision: Revision,
): Answered[] =>
  revision.status === "none" ||
  (revision.status === "revised" && !revision.answers)
    ? []
    : found.filter((f) => blocking(f) && f.changed !== true);
/** What the plan's title says of its review; nothing where it asked for no revision. */
function reviewSays(found: readonly Answered[], revision: Revision): string {
  if (revision.status === "none") return "";
  const [all, these] = [found.length, found.length === 1 ? "it" : "them"];
  const review = `the review found ${all} problem${all === 1 ? "" : "s"}`;
  if (revision.status !== "revised")
    return `${review}, and the plan was not changed for ${these}`;
  const changed = found.filter((f) => f.changed).length;
  const open = leftOpen(found, revision);
  const serious = `${open.length} serious one${open.length === 1 ? "" : "s"}`;
  return `${review} in the first draft; ${
    !revision.answers
      ? `the plan was revised after ${these}`
      : open.some((f) => f.changed === undefined)
        ? `the planner does not say that it changed the plan for ${serious}`
        : open.length
          ? `the plan was not changed for ${found.every((f) => f.changed === false) ? these : serious}`
          : `the plan was changed for ${changed === all ? these : `${changed} of them`}`
  }`;
}
/**
 * What the review found in the plan that waits, or else in the installed one,
 * or before there is any in the last that was made, and what the planner says of
 * each, for the conversation.
 */
export function planReviewed(
  repo: Repository,
  key: string,
  { plan, proposal }: Pick<ObjectiveRecords, "plan" | "proposal">,
) {
  const number = waitingPlan(repo, key)?.proposal ?? plan?.proposal ?? proposal;
  const review = number === undefined ? undefined : reviewed(repo, key, number);
  if (!review) return undefined;
  return {
    proposal: number,
    revision: review.revision.status,
    note: "`revision` says what came of the planner's one revision: with `refused` and `unchanged` the plan is as it was reviewed, and with `refused` an `answer` is about the plan that was thrown away. No review has seen a `revised` one. `changed` and `answer` are the planner's word.",
    findings: answeredFindings(review.findings, review.revision).map(
      ({ id, severity, location, rationale, evidence, changed, answer }) => ({
        id,
        severity,
        location,
        rationale,
        evidence,
        changed,
        answer,
      }),
    ),
  };
}

/**
 * Records what the user wants changed in the plan there is, which retires the
 * one that waits: before anything else that is done about it, which may fail.
 * The next plan is made with all that was wanted since the last one.
 */
export function wantChanged(
  repo: Repository,
  key: string,
  feedback: string,
): void {
  withRecords(repo, key, () => {
    // Asked for again, as after a refusal, it is wanted once.
    if (!wantedBy(journalEvents(repo, key)).includes(feedback))
      journal(repo, key, "proposal-feedback", {
        number:
          pendingProposal(repo, key) ?? loadPlan(repo, key)?.proposal ?? 0,
        feedback,
      });
  });
}
/** Plans, validates, reviews, revises once, and leaves the result to the user. */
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
  const { objective: asked } = ready();
  // One that waits and still holds is only shown again: that takes no pass, and
  // the user may answer it all the while.
  const waits = waitingPlan(repo, key);
  if (waits) {
    const { objective, plan } = readableRecords(repo, key);
    const residue = await planResidue(exec, repo, objective, plan);
    // Last, so that nothing is waited for once it is known.
    const tip = await integrationGit(exec, repo.commonDir)
      .resolve(`refs/heads/${asked.branch}`)
      .catch(() => "");
    gate.signal?.throwIfAborted();
    const { proposal } = waits;
    if (waitingPlan(repo, key)?.question !== waits.question)
      return { status: "answered", proposal };
    const checks = readChecks(repo.root);
    if (holding(repo, key, waits, ready(), tip, residue, checks).proposal)
      return { status: "presented", proposal };
  }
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
    // Read once: what the plan is made for, held to and shown is the same.
    const checks = readChecks(repo.root);
    const identity = planIdentity(records, commit);
    /** What its review is of, which another list of checks may judge otherwise. */
    const judged = planIdentity(records, commit, checks);
    const context: PlanContext = {
      checks: projectCommands(checks),
      objective,
      decisions,
      previous,
      residue,
      spikes: planSpikes(objective, decisions, records.spikes),
    };
    const declined =
      records.proposal !== undefined
        ? loadProposal(repo, key, records.proposal)
        : undefined;
    /** Whether the objective is another than the one `number` was made for. */
    const changed = (tip: string, number: number) => {
      const current = loadRecords(repo, key);
      const now = readChecks(repo.root);
      const plan = () => loadProposal(repo, key, number).plan;
      return (
        identity !== planIdentity(current, tip) ||
        current.proposal !== number ||
        (now.state === "valid" &&
          checksSince(checksOf(checks), now, plan()) !== undefined &&
          !stillFits(plan(), current, residue, now.file.checks)) ||
        // A spike the user has yet to judge began meanwhile: what they
        // make of it belongs in the plan.
        current.spikes.some((one) => spikeOwed(one) || spikeUnsettled(one))
      );
    };
    const tipNow = () =>
      integrationGit(exec, repo.commonDir).resolve(
        `refs/heads/${objective.branch}`,
      );
    gate.begun?.();
    const wanted = wantedBy(journalEvents(repo, key));
    const feedback = wanted.length ? wanted.join("\n\n") : undefined;
    // After feedback the same plan is no answer, however good its review was.
    const prior =
      declined && feedback === undefined
        ? reviewed(repo, key, declined.number)
        : undefined;
    const reuse =
      declined &&
      prior?.identity === judged &&
      // What was reviewed, and not what somebody made of it since.
      prior.digest === digest(declined);
    const drafted: Drafted = reuse
      ? {
          proposal: declined,
          findings: prior.findings,
          revision: prior.revision,
        }
      : await withCheckout(
          gate,
          key,
          commit,
          "plan",
          (snapshot) =>
            draftAndReview(
              snapshot,
              repo,
              key,
              context,
              checks,
              declined,
              async (number) => changed(await tipNow(), number),
              feedback,
            ),
          // Read in a worktree that changed meanwhile: a plan nobody is
          // asked about needs no second pass, and neither does one made
          // for what the branch or the objective no longer is. What a pass
          // that is made again saved stays the pending proposal until the
          // second saves its own, as an outdated one's does.
          async (drafted) =>
            "outdated" in drafted
              ? drafted
              : "proposal" in drafted &&
                  (await changed(await tipNow(), drafted.proposal.number))
                ? { outdated: drafted.proposal.number }
                : undefined,
        );
    const ended = (status: JournalPayload<"planning-ended">["status"]) =>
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
        identity: judged,
        digest: digest(proposal),
        findings,
        revision,
      });
    gate.signal?.throwIfAborted();
    // The discussion goes on while it plans: nobody is asked to approve a
    // plan that could not be installed.
    const tip = await tipNow();
    return withRecords(repo, key, () => {
      gate.signal?.throwIfAborted();
      if (changed(tip, proposal.number)) {
        ended("outdated");
        return { status: "outdated", proposal: proposal.number };
      }
      journal(repo, key, "plan-presented", {
        question: randomUUID(),
        proposal: proposal.number,
        digest: digest(proposal),
        identity,
        checks: [...checksOf(checks)],
      });
      ended("presented");
      return { status: "presented", proposal: proposal.number };
    });
  } finally {
    owner.release();
  }
}

/** What the review of proposal `number` came to, and what that was made for. */
function reviewed(
  repo: Repository,
  key: string,
  number: number,
):
  | {
      identity: string;
      digest?: string;
      findings: Finding[];
      revision: Revision;
    }
  | undefined {
  return journalEvents(repo, key).findLast(
    ({ type, data }) =>
      type === "proposal-reviewed" &&
      (data as { number: number }).number === number,
  )?.data as ReturnType<typeof reviewed>;
}

/**
 * What the user's approval of the plan that waited came to. It stands for one
 * build, of exactly this plan (`LoopExecutor.start`).
 */
export type InstalledApproval =
  | {
      status: "installed";
      plan: InstalledPlan;
      /** What the one build is started with; none when `problem` says why not. */
      approval?: string;
      /** What failed once it was installed: then no build is approved. */
      problem?: string;
      /** What of the repository's checks is another since the plan was made. */
      changed?: CheckEdits;
    }
  /**
   * What the plan was made for changed since: nothing was installed. `changed`
   * when it was the checks alone, which the plan does not fit any more.
   */
  | { status: "outdated"; changed?: CheckEdits };

/** An approval that was refused before anything was recorded: the plan waits as it did. */
export class StillWaits extends Error {}

/**
 * Installs the plan that waits as `question` and approves one build of it, by
 * the user's `order`, which is recorded as the approval before anything comes
 * of it, if it holds right then (`assertHolds`). Throws while a build or a
 * planning pass runs, or when another plan waits by now, and then nothing is
 * recorded and the plan still waits.
 * Only by an order of the user's (`userOrder`), or the approval they gave in
 * advance, which the caller has seen to.
 */
export async function installApproved(
  exec: Exec,
  repo: Repository,
  key: string,
  question: string,
  order: BuildOrder,
  /** Why no build of the plan could begin, asked of the one that still holds. */
  refusal: (
    proposal: Proposal,
    decisions: readonly Decision[],
  ) => Error | undefined = () => undefined,
): Promise<InstalledApproval> {
  const before = readableRecords(repo, key);
  const residue = await planResidue(exec, repo, before.objective, before.plan);
  // Last, so that nothing is waited for once it is known. A branch that is gone
  // is another tip too.
  const tip = await integrationGit(exec, repo.commonDir)
    .resolve(`refs/heads/${before.objective.branch}`)
    .catch(() => "");
  // Under the records lock from this read to the installation: the plan is
  // installed, and its design digests taken, from the objective and decisions
  // it was made for, or not at all.
  return withRecords<InstalledApproval>(repo, key, () => {
    const waits = waitingPlan(repo, key);
    if (waits?.question !== question)
      throw new Error("That plan does not wait for an approval any more");
    // An executor reads the plan it finds: none is installed under one.
    if (lockPresent(executorLock(repo, key)))
      throw new Error(
        executorRefusal(
          repo,
          key,
          "A build is running for this objective. Approve the plan once it has stopped.",
        ),
      );
    // It may be about to ask for another plan, in place of this one.
    if (lockPresent(planningLock(repo, key)))
      throw new Error(
        passRefusal(
          repo,
          key,
          "The objective is being planned. Approve the plan that waits then.",
        ),
      );
    const { proposal: number } = waits;
    // Read once: a build is approved with the checks the plan was held to.
    const checks = readChecks(repo.root);
    const records = readableRecords(repo, key);
    const { objective, decisions } = records;
    const { proposal, changed } = holding(
      ...[repo, key, waits, records, tip, residue, checks],
    );
    const since = changed ? { changed } : {};
    // One that still holds and that no build could begin stays as it is. One
    // that is out of date is retired first, whatever it could not build.
    const refused = proposal && refusal(proposal, decisions);
    // Without any file, as when the plan was made, the build itself says so.
    if (
      proposal &&
      (changed || checks.state !== "absent") &&
      !checksOf(checks).some(({ gate }) => gate === "phase")
    )
      throw new StillWaits(
        `Nothing was approved, plan ${number} still waits: no check that runs after each phase can be read any more, and a build needs one. /health setup works the checks out again`,
      );
    if (refused)
      throw new StillWaits(
        `Nothing was approved, plan ${number} still waits: ${refused.message}`,
      );
    // Last of all: whatever they took back until now installs nothing.
    try {
      assertHolds(repo, key, order);
    } catch (error) {
      throw new StillWaits(errorMessage(error));
    }
    const { words, message, at, until } = order;
    journal(repo, key, "plan-answered", {
      question,
      words,
      message,
      at,
      ...(until === undefined ? {} : { until }),
    });
    if (!proposal) {
      journal(repo, key, "plan-outdated", { question });
      return { status: "outdated", ...since };
    }
    try {
      const plan = installPlan(repo, key, number, {
        ...{ proposal, residue, checks },
      });
      const approval = digest({ tip, plan, objective, decisions, checks });
      journal(repo, key, "build-approved", {
        proposal: number,
        identity: approval,
        tip,
      });
      return { status: "installed", plan, approval, ...since };
    } catch (error) {
      const why = errorMessage(error);
      // Shown again it would be refused again, so the next pass makes another.
      // After any other failure it still waits, unless it is installed already.
      if (error instanceof PlanRefused)
        journal(repo, key, "proposal-feedback", { number, feedback: why });
      const plan = loadPlan(repo, key);
      if (plan?.proposal !== number) throw error;
      return { status: "installed", plan, problem: why, ...since };
    }
  });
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
  checks: ReturnType<typeof readChecks>,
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
    decisions: decisions.filter((d) => !settlesNothing(d)),
    installed: previous ? shown : null,
    // What Orca runs by itself, which a phase may retire.
    projectChecks: projectChecks(checks),
    // Pending phases planned for design points that read otherwise now.
    ...(previous && staleDesign(previous, objective.design).length
      ? {
          changedDesign: staleDesign(previous, objective.design).map(
            staleDesignLine,
          ),
        }
      : {}),
    // What the design and the decisions rest on, to read: never direction.
    ...(context.spikes?.length
      ? { spikes: { note: SPIKES_NOTE, entries: context.spikes } }
      : {}),
    ...(snapshot.provisioning ? { provisioning: snapshot.provisioning } : {}),
  };
  const draft = async (
    feedback: Record<string, unknown>,
  ): Promise<{ plan: PlanDraft; answers: Answers }> => {
    const { answers = [], ...plan }: PlanDraft & { answers?: Answers } =
      await snapshot.ask(
        "planner",
        "spec",
        JSON.stringify({
          ...feedback,
          // With a first plan and a revision alike.
          ...(context.spikes?.length &&
          typeof feedback.instructions === "string"
            ? { instructions: `${feedback.instructions} ${SPIKES}` }
            : {}),
          ...subject,
          nextPhase: nextPhaseId(previous),
          ...(declined
            ? { declined: { number: declined.number, plan: declined.plan } }
            : {}),
        }),
        feedback.review ? revisedDraftSchema : planDraftSchema,
      );
    return { plan, answers };
  };
  /** One plan, and once more with the refusals when validation refuses it. */
  const attempt = async (
    feedback: Record<string, unknown>,
    moot = async () => false,
  ) => {
    const first = await draft(feedback);
    const verdict = validatePlan(first.plan, context);
    // Its refusals do as they are when nobody works on it any more.
    if (verdict.ok || (await moot()))
      return { ...verdict, answers: first.answers };
    const second = await draft({
      ...feedback,
      instructions: `${REFUSED}\n\n${feedback.instructions}`,
      refusals: describeRefusals(verdict.refusals),
      previousPlan: first.plan,
    });
    return { ...validatePlan(second.plan, context), answers: second.answers };
  };
  const instructions = [
    PLAN,
    ...(declined ? [DECLINED] : []),
    ...(feedback ? [`What has to change: ${JSON.stringify(feedback)}`] : []),
  ].join(" ");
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
      reviewedPlan: reviewed.plan,
      review: findings,
    },
    moot,
  );
  if (!revised.ok && outran) return { outdated: reviewed.number };
  if (!revised.ok)
    return {
      proposal: reviewed,
      findings,
      revision: {
        status: "refused",
        refusals: revised.refusals,
        answers: revised.answers,
      },
    };
  const { answers } = revised;
  // By what it says, in whatever order its fields come.
  if (isDeepStrictEqual(revised.plan, reviewed.plan))
    return {
      proposal: reviewed,
      findings,
      revision: { status: "unchanged", answers },
    };
  return {
    proposal: saveProposal(repo, key, revised.plan),
    findings,
    revision: { status: "revised", from: reviewed.number, answers },
  };
}
function recorded(findings: Findings): Finding[] {
  // The planner answers each by its id, so no two may share one.
  const own = new Set(findings.map((f) => f.id)).size === findings.length;
  return findings.map((f, n) => ({
    ...f,
    id: own ? f.id : `F${n + 1}`,
    disposition: "open" as const,
  }));
}

function findingLine(finding: Finding): string {
  return `- ${finding.id} (${finding.severity}) ${finding.location}: ${finding.rationale}`;
}
/**
 * What the user is shown: the proposal rendered as `phases.md` would
 * render it, then the review and what became of its findings.
 */
export function approvalDocument(
  proposal: Pick<Proposal, "number" | "plan">,
  findings: readonly Finding[],
  revision: Revision,
  /** The design points no phase of the proposal cites (`uncitedDesign`). */
  uncited: readonly DesignPoint[] = [],
  /** The objective's, for what each one that drops a phase now says. */
  decisions: readonly Decision[] = [],
  /** The installed plan: what it has dropped already is history. */
  installed?: Pick<InstalledPlan, "phases">,
): string {
  const lines = answeredFindings(findings, revision)
    .map((f) =>
      [
        findingLine(f),
        ...(f.answer
          ? [
              `  - ${revision.status === "refused" ? "The planner, of the plan that was thrown away" : f.changed === undefined ? "The planner" : f.changed ? "Changed" : "Not changed"}: ${f.answer}`,
            ]
          : "answers" in revision
            ? ["  - The planner says nothing of it"]
            : []),
      ].join("\n"),
    )
    .join("\n");
  const review =
    revision.status === "revised"
      ? `The review of proposal ${revision.from} found critical or high problems. This is its one revision. No review has seen it, so nobody checked that it solves them. The findings on proposal ${revision.from}${revision.answers ? ", and what the planner says of each" : ""}:\n\n${lines}`
      : revision.status === "refused"
        ? `The review found serious problems (critical or high), and the planner's revision broke the rules of a plan twice, so it was thrown away. This is the plan as it was reviewed, with those problems unresolved:\n\n${lines}\n\nWhy the revision was refused:\n\n${sayRefusals(revision.refusals)}`
        : revision.status === "unchanged"
          ? `The review found serious problems (critical or high), and the planner answered with the same plan. This is that plan, with those problems unresolved:\n\n${lines}`
          : findings.length
            ? `No critical or high findings. Remaining findings:\n\n${lines}`
            : "The review found nothing.";
  // Not a failure: the user decides whether the plan is missing something
  // or the point needs no work.
  const unbound = uncited.length
    ? `\n\n## In the spec, in no phase\n\nNo phase cites these design points, so no phase is held to them. That is fine if they need no work; otherwise write what is missing.\n\n${uncited.map((g) => `- ${g.id}: ${g.title}`).join("\n")}`
    : "";
  const earlier = proposal.plan.phases.filter(
    (p) =>
      p.dropped &&
      installed?.phases.some((old) => old.id === p.id && old.dropped),
  );
  const gone = proposal.plan.phases.flatMap((p) => {
    if (!p.dropped || earlier.includes(p)) return [];
    const by = decisions.find((d) => d.id === p.dropped);
    return `- ${p.id} ${p.title}: ${droppedBy(p)}${by ? ` (${by.question} → ${by.decision ?? "open again"})` : ""}`;
  });
  const dropped = gone.length
    ? `\n\n## Dropped\n\nThis work was finished, and a decision of yours drops it. It stays in the plan as a record. Its checks do not run at the final acceptance, and nothing is judged by it.\n\n${gone.join("\n")}`
    : "";
  // Without what the decision says: that may be another thing by now.
  const before = earlier.length
    ? `\n\n## Dropped earlier\n\nAn earlier plan dropped this finished work, and it stays dropped.\n\n${earlier.map((p) => `- ${p.id} ${p.title}: ${droppedBy(p)}`).join("\n")}`
    : "";
  return `${renderPhases(proposal.plan, `Proposed plan ${proposal.number}`).trimEnd()}${dropped}${before}${unbound}\n\n## Review\n\n${review}\n`;
}

/** How much of a finding a closed row shows: the whole of it is in the document. */
const FOUND_CHARS = 200;
/** `text` on one line that is drawn as Markdown: nothing of it may open what another closes. */
const plainText = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_~\]<>|#$]/g, "\\$&");

/**
 * What the chat shows of a plan before it is expanded: its phases, a line
 * each, with the title as plain text, whatever it has in it, and which of them
 * is done or was dropped, by which decision. The review and
 * everything else are in the whole document.
 */
export function approvalSummary({ plan }: Pick<Proposal, "plan">): string {
  return plan.phases
    .map(({ id, title, state, dropped, retires = [] }) => {
      const mark = dropped
        ? ` · ${droppedBy({ dropped })}`
        : state === "done"
          ? " · done"
          : retires.length
            ? ` · ends the checks ${few(
                retires.map((r) => r.check),
                3,
              )}`
            : "";
      return `${id} ${plainText(title)}${mark}`;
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
/** The gate's outcome in one line, then any refusals. */
export function planningSummary(outcome: PlanningOutcome): string {
  switch (outcome.status) {
    case "presented":
      return `Plan ${outcome.proposal} waits for your answer`;
    case "answered":
      return `Plan ${outcome.proposal} was answered`;
    case "outdated":
      return `Plan ${outcome.proposal} is out of date · the objective changed while it was planned, or a spike is yours to judge first`;
    default:
      return `Planning failed: the planner's plan broke the rules of a plan twice, so there is none. /obj start tries again.\n${sayRefusals(outcome.refusals)}`;
  }
}
