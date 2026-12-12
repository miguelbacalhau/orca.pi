import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import {
  acquireOwnership,
  type Exec,
  type Ownership,
  OwnershipUnavailable,
} from "../../core/execution/api.ts";
import { type PickChoice, pick } from "../../core/modal/api.ts";
import { errorMessage, type NoticeLevel } from "../../core/notice/api.ts";
import {
  type AgentMetadata,
  listAgents,
  sumUsage,
} from "../../core/subagents/api.ts";
import {
  defineWorkflow,
  readJournal,
  runWorkflow,
  type WorkflowContext,
  type WorkflowDefinition,
  type WorkflowHandle,
  type WorkflowResult,
} from "../../core/workflow/api.ts";
import { type RepoCheck, readChecks, toCommand } from "./checks.ts";
import { resolveModels } from "./config.ts";
import {
  type AcceptedCheck,
  acceptedCheckSchema,
  type Command,
  changeSchema,
  type Decline,
  declineSchema,
  type Finding,
  planSchema,
  type RunOptions,
  repairSchema,
  type Spec,
  stages,
  VERSION,
  validate,
  verificationSchema,
} from "./contracts.ts";
import { commandLine } from "./documents.ts";
import { objectiveLines, objNotice } from "./notice.ts";
import {
  type AdHocPhase,
  addPhase,
  type BaselineEntry,
  type Decision,
  degrade,
  type Executor,
  type InstalledPlan,
  nextPhaseId,
  type Phase,
  type ReportPhase,
  recordPhase,
  verificationOf,
} from "./objective.ts";
import { objectiveBrief, objectiveSpec, phaseItem } from "./objective-spec.ts";
import {
  addAdHocPhase,
  addBaseline,
  executorLock,
  journal,
  journalEvents,
  loadBaseline,
  loadDecisions,
  loadRecords,
  loadReport,
  type ObjectiveRecords,
  objectiveDir,
  restoreDeliverable,
  saveDecision,
  saveReport,
  settleFinalAcceptance,
  updatePhase,
} from "./objective-store.ts";
import {
  type ReviewPolicy,
  type Ruling,
  reviewAndCommit,
  type StageQuestion,
  type StopPoint,
  settleStage,
} from "./pipeline.ts";
import { describeRefusals, validatePlan } from "./plan-validation.ts";
import {
  type CheckResult,
  phaseImplementPrompt,
  redAtBase,
  type StageAnswer,
  stageStatus,
} from "./prompts.ts";
import { type OrcaHost, Runtime, validateModels } from "./runtime.ts";
import { type StageRunner, stageRunner } from "./stage-runner.ts";
import { executorIndicator } from "./status.ts";
import {
  briefDigest,
  digest,
  event,
  events,
  type Manifest,
  manifestSchema,
  type Repository,
  readJson,
  writeJson,
} from "./store.ts";

/**
 * The loop executor: an objective's pending phases, one after another in
 * file order, inside the objective worktree, one commit per phase on
 * `feature/<slug>`. Each phase is the run's per-item pipeline (plan →
 * implement → checks and review → repair → commit of the reviewed tree)
 * with the user settling its stop points, and each attempt is a checkpointed
 * workflow under `loop/P<n>/<attempt>/`, so an interrupted phase resumes from
 * its last completed step.
 */

/** The loop's executor record on a phase. */
export const LOOP: Executor = { kind: "loop" };
/**
 * The limits the loop starts each phase with, and the run each item:
 * `/orca config` has no rows for them. `repairRounds` bounds a run's item,
 * and a loop phase whose attempt began before the stall rule
 * (`contract.json` without `stall`), where rulings may go past it; a loop
 * phase since has no cap, and the stall rule is its brake.
 */
export const LOOP_LIMITS = { repairRounds: 2, agentAttempts: 2 } as const;

const text = Type.String({ minLength: 1 });
const readingsSchema = Type.Array(
  Type.Object(
    { question: text, reading: text, why: Type.Optional(text) },
    { additionalProperties: false },
  ),
  {
    description:
      "Each ambiguity you resolved to the narrower reading where that reading changes behavior a user could notice; empty when none did.",
  },
);
const statusSchema = Type.Union(
  [
    Type.Literal("done"),
    Type.Literal("needs_input"),
    Type.Literal("infeasible"),
  ],
  {
    description:
      "`done`: the work asked for is in the tree. `needs_input`: a decision only the user can make stands in the way; `questions` holds it. `infeasible`: the phase cannot be built as planned; the summary says exactly why.",
  },
);
const questionsSchema = Type.Array(text, {
  description:
    "The questions only the user can answer, each answerable on its own; empty unless the status is `needs_input`.",
});
const { blockers: _blockers, ...changeFields } = changeSchema.properties;
/**
 * The implementer's answer in a loop: a status in place of the run's
 * blockers (questions for the user, or a phase that cannot be built), and
 * behavior-changing readings.
 */
export const loopChangeSchema = Type.Object(
  {
    ...changeFields,
    readings: readingsSchema,
    status: statusSchema,
    questions: questionsSchema,
  },
  { additionalProperties: false },
);
/** The repair's answer in a loop: likewise, with its declines. */
export const loopRepairSchema = Type.Object(
  {
    ...changeFields,
    declines: repairSchema.properties.declines,
    readings: readingsSchema,
    status: statusSchema,
    questions: questionsSchema,
  },
  { additionalProperties: false },
);
/**
 * The answers of an attempt begun before a loop's stages had a status: the
 * run's, blockers included, plus readings. Such an attempt replays and
 * finishes under them, and its blockers are still a stop point.
 */
export const legacyChangeSchema = Type.Object(
  { ...changeSchema.properties, readings: readingsSchema },
  { additionalProperties: false },
);
export const legacyRepairSchema = Type.Object(
  { ...repairSchema.properties, readings: readingsSchema },
  { additionalProperties: false },
);
type Reading = Static<typeof readingsSchema>[number];
type LoopChange = Omit<
  Static<typeof loopChangeSchema>,
  "status" | "questions"
> &
  Partial<Pick<Static<typeof loopChangeSchema>, "status" | "questions">> & {
    blockers?: string[];
  };
const LEGACY_SMALLER_SCOPE =
  "Ambiguity resolves to the narrower reading that still meets every requirement; never drop a requirement, and never report an ambiguity as a blocker. List in `readings` each such reading that changes behavior a user could notice: it is recorded as a decision the user can overturn.";
const SMALLER_SCOPE =
  "Ambiguity the code does not settle resolves to the narrower reading that still meets every requirement; never drop a requirement. List in `readings` each such reading that changes behavior a user could notice: it is recorded as a decision the user can overturn.";
/** Thrown inside a phase when a ruling blocked it on open decision `decision`. */
export class PhaseBlocked extends Error {
  constructor(readonly decision: string) {
    super(`Blocked on ${decision}`);
    this.name = "PhaseBlocked";
  }
}

/** `/obj loop [--until P<n>] [instructions]`'s words. */
export function parseLoop(words: readonly string[]): {
  until?: string;
  instructions: string;
} {
  const rest: string[] = [];
  let until: string | undefined;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "--until") {
      const value = words[++i];
      if (value === undefined || !/^P[1-9][0-9]{0,8}$/.test(value))
        throw new Error("--until needs a phase id, such as P3");
      if (until !== undefined) throw new Error("--until is given twice");
      until = value;
    } else rest.push(words[i]);
  }
  return { ...(until ? { until } : {}), instructions: rest.join(" ").trim() };
}

/**
 * The phase the loop works on next: the one it left active (interrupted),
 * else the first pending phase in file order whose dependencies are done.
 * A blocked phase stops the whole pass: while one is blocked no pending
 * phase starts, however independent, since what it waits on may change the
 * scope the later phases build under.
 */
export function nextPhase(plan: InstalledPlan): Phase | undefined {
  const active = plan.phases.find(
    (p) => p.state === "active" && p.executor?.kind === "loop",
  );
  if (active) return active;
  if (plan.phases.some((p) => p.state === "blocked")) return undefined;
  const done = new Set(
    plan.phases.filter((p) => p.state === "done").map((p) => p.id),
  );
  return plan.phases.find(
    (p) => p.state === "pending" && p.dependencies.every((id) => done.has(id)),
  );
}

/**
 * Why no phase starts while one is blocked, or undefined when none is: the
 * blocked phases with the decision each waits on, and what lifts the stop:
 * deciding what is still undecided, then replanning, which rewrites the
 * phase as pending.
 */
export function blockedStop(
  plan: InstalledPlan,
  decisions: readonly Decision[],
): string | undefined {
  const blocked = plan.phases.filter((p) => p.state === "blocked");
  if (!blocked.length) return undefined;
  const decided = new Set(
    decisions.filter((d) => d.state === "decided").map((d) => d.id),
  );
  const undecided = [
    ...new Set(
      blocked.flatMap((p) =>
        p.blockedOn && !decided.has(p.blockedOn) ? [p.blockedOn] : [],
      ),
    ),
  ];
  const ids = blocked.map((p) => p.id).join(", ");
  const [first, ...rest] = blocked;
  const names = [
    `${first.id} is blocked on ${first.blockedOn}`,
    ...rest.map((p) => `${p.id} on ${p.blockedOn}`),
  ].join(", ");
  return `${names}: no phase starts while one is blocked. ${
    undecided.length
      ? `Decide ${undecided.join(", ")} in the discussion, then /obj plan rewrites ${ids} as pending`
      : `What ${blocked.length === 1 ? "it waits" : "they wait"} on is decided: /obj plan rewrites ${ids} as pending`
  }`;
}

/**
 * Every phase done and no final acceptance settled since the last phase
 * changed: one that failed and was stopped, discussed, or sent to a fix
 * phase settles nothing, so it runs again.
 */
export function needsFinalAcceptance(
  plan: InstalledPlan,
  history: readonly { type: string; data: unknown }[],
): boolean {
  return verificationOf(plan, history).pending;
}

/**
 * Why the loop cannot start on these records, or undefined: an archived
 * objective, no installed plan, a phase another executor holds, an open
 * decision no blocked phase waits on, a blocked phase (see `blockedStop`;
 * only a phase the loop left active still resumes past it, and no ad-hoc
 * phase is added), an `until` that names no phase still to build, or
 * nothing to run. `adHoc`: an ad-hoc phase is about to be added, so there
 * is something to run.
 */
export function loopRefusal(
  records: Pick<ObjectiveRecords, "objective" | "decisions" | "plan">,
  options: { until?: string; adHoc?: boolean; finalPending?: boolean } = {},
): string | undefined {
  const { objective, decisions, plan } = records;
  if (objective.archive) return `Objective ${objective.title} is archived`;
  if (!plan)
    return "No plan is installed: plan the objective first with /obj plan";
  const held = plan.phases.filter(
    (p) => p.state === "active" && p.executor?.kind === "run",
  );
  if (held.length)
    return `${held.map((p) => p.id).join(", ")} ${held.length === 1 ? "is" : "are"} active under a run: one executor at a time`;
  const blockedOn = new Set(
    plan.phases.flatMap((p) =>
      p.state === "blocked" && p.blockedOn ? [p.blockedOn] : [],
    ),
  );
  const open = decisions.filter(
    (d) => d.state === "open" && !blockedOn.has(d.id),
  );
  if (open.length)
    return `${open.length === 1 ? "Decision" : "Decisions"} ${open.map((d) => d.id).join(", ")} ${open.length === 1 ? "is" : "are"} open: decide or defer ${open.length === 1 ? "it" : "them"} before building`;
  const stop = blockedStop(plan, decisions);
  if (stop && (options.adHoc || nextPhase(plan)?.state !== "active"))
    return stop;
  if (options.until !== undefined) {
    const target = plan.phases.find((p) => p.id === options.until);
    if (!target) return `No phase ${options.until} in the plan`;
    if (target.state === "done") return `${target.id} is already done`;
    if (target.state === "blocked")
      return `${target.id} is blocked on ${target.blockedOn}`;
  }
  if (options.adHoc || nextPhase(plan) || options.finalPending)
    return undefined;
  return "Every phase is done; nothing to run";
}

/**
 * Validates an ad-hoc phase as the plan it would make: through plan
 * validation against the objective and its decisions, so every requirement
 * and decision it cites exists and is decided. Returns refusal text, or
 * undefined when it validates.
 */
export function adHocRefusal(
  records: Pick<ObjectiveRecords, "objective" | "decisions" | "plan">,
  fields: AdHocPhase,
  residue: ReadonlySet<string>,
  source: "loop" | "verify" = "loop",
): string | undefined {
  const { plan: current } = records;
  if (!current) return "No plan is installed";
  let next: InstalledPlan;
  let id: string;
  try {
    const added = addPhase(current, fields, source);
    next = added.plan;
    id = added.phase.id;
  } catch (error) {
    return errorMessage(error);
  }
  const {
    version: _v,
    proposal: _p,
    installedAt: _i,
    sequence: _s,
    ...draft
  } = next;
  const verdict = validatePlan(draft, {
    objective: records.objective,
    decisions: records.decisions,
    previous: current,
    residue,
    adHoc: id,
  });
  return verdict.ok ? undefined : describeRefusals(verdict.refusals);
}

/** A decision's `source` when a ruling at `stop` of `phase` recorded it. */
export function rulingSource(phase: string, stop: StopPoint): string {
  return `${phase} round ${stop.round} (${stop.kind})`;
}
/** A behavior-changing reading's `source`. */
export function readingSource(phase: string): string {
  return `${phase} (smaller scope)`;
}
/** The `source` of a question `stage` put to the user, and of its answer. */
export function questionSource(
  phase: string,
  stage: StageQuestion["stage"],
): string {
  return `${phase} (${stage === "implement" ? "implementer" : "repair"} question)`;
}
/** The `source` of the open decision a phase judged unbuildable waits on. */
export function infeasibleSource(phase: string): string {
  return `${phase} (infeasible)`;
}

const RULE = {
  continue: "Continue: one more repair round",
  proceed: "Continue: go on to review",
  decline: "Decline a finding, with a reason",
  baseline: "Accept it as known red at the base, for the whole objective",
  carry:
    "Carry on with it red, this phase only (unverified until final acceptance passes)",
  commit: "Commit anyway (the deliverable becomes unverified)",
  block: "Block: open a decision and stop the loop",
  agree: "Decline it: the repair is right, and your decline settles it",
  fix: "Fix it: send it back to repair with your reason",
} as const;
/**
 * The failing checks a ruling may accept: all of them for the phase, and
 * for the whole objective those the last repair said fail the same way
 * without the phase's change, with what it said is red in each.
 */
export interface CheckOffer {
  failing: string[];
  atBase: Array<{ check: string; description: string }>;
}
const NO_CHECKS: CheckOffer = { failing: [], atBase: [] };
const KINDS: Record<StopPoint["kind"], string> = {
  amendment: "the fix belongs in the plan",
  dispute: "a disputed finding",
  check: "a check fails again",
  limit: "repair rounds spent",
  stall: "the review rounds stalled",
  commit: "the commit was refused again",
  empty: "the phase changed nothing",
  decline: "the repair declined a blocking finding",
};
/**
 * What "continue" means at `stop`: past the planner's blockers, a commit
 * whose tree was not the reviewed one, or the blockers of an implementer or
 * repair in an attempt begun before those stages answered with a status
 * (`legacyChangeSchema`), or one more repair round.
 */
function continueLabel(stop: StopPoint): string {
  if (stop.id === "plan") return "Continue: implement anyway";
  return stop.id === "implement" ||
    stop.id.startsWith("repair-") ||
    stop.id.startsWith("hook-repair-") ||
    stop.id.startsWith("commit-")
    ? RULE.proceed
    : RULE.continue;
}
/**
 * What a ruling at `stop` may choose: continue, decline one of its
 * findings, accept its failing checks (as known red at the objective's
 * base when the repair said they are, or for this phase only), commit the
 * tree as it stands (not before anything is built, not over a refused
 * commit, since a hook is never bypassed, not where the phase changed
 * nothing, since a phase's commit is never its base, and not where only a
 * check fails again: carrying on with it red commits the same tree,
 * restorably), or block. Where the repair declined a critical or high
 * finding the choices are that dispute's alone: decline it, which settles
 * it, send it back to be fixed, or block.
 */
export function rulingChoices(
  stop: StopPoint,
  offer: CheckOffer = NO_CHECKS,
): PickChoice[] {
  if (stop.kind === "decline")
    return [{ label: RULE.agree }, { label: RULE.fix }, { label: RULE.block }];
  return [
    { label: continueLabel(stop) },
    ...(stop.findings.length ? [{ label: RULE.decline }] : []),
    ...(offer.atBase.length
      ? [
          {
            label: RULE.baseline,
            description: offer.atBase
              .map((b) => `${b.check}: ${b.description}`)
              .join("; "),
          },
        ]
      : []),
    ...(offer.failing.length
      ? [{ label: RULE.carry, description: offer.failing.join(", ") }]
      : []),
    ...(stop.id === "plan" ||
    stop.kind === "commit" ||
    stop.kind === "empty" ||
    stop.kind === "check"
      ? []
      : [{ label: RULE.commit }]),
    { label: RULE.block },
  ];
}

const rulingAnswerSchema = Type.Union([
  Type.Object({ kind: Type.Literal("continue"), decision: text }),
  Type.Object({
    kind: Type.Literal("decline"),
    declines: Type.Array(declineSchema),
    decision: text,
  }),
  Type.Object({
    kind: Type.Literal("accept"),
    accepted: Type.Array(acceptedCheckSchema),
    decision: text,
  }),
  Type.Object({
    kind: Type.Literal("fix"),
    fixes: Type.Array(declineSchema),
    decision: text,
  }),
  Type.Object({ kind: Type.Literal("commit"), decision: text }),
  Type.Object({ kind: Type.Literal("block"), decision: text }),
]);
type RulingChoice = Ruling | { kind: "block" };

/** Puts `stop` to the user in pick mode; throws when they put it off. */
async function askRuling(
  ctx: ExtensionContext,
  signal: AbortSignal,
  phase: Phase,
  stop: StopPoint,
  offer: CheckOffer = NO_CHECKS,
): Promise<RulingChoice> {
  const choices = rulingChoices(stop, offer);
  const reasoned = async (title: string, placeholder: string) => {
    const reason = (await ctx.ui.input(title, placeholder, { signal }))?.trim();
    signal.throwIfAborted();
    return reason;
  };
  for (;;) {
    const choice = await pick(ctx, {
      title: `${phase.id} ${phase.title} · round ${stop.round}: ${KINDS[stop.kind]}`,
      message: offer.atBase.length
        ? `${stop.reason}\nThe repair says it is red at the base too: ${offer.atBase.map((b) => `${b.check} — ${b.description}`).join("; ")}`
        : stop.reason,
      choices,
      signal,
    });
    signal.throwIfAborted();
    if (choice === undefined)
      throw new Error(
        `The ruling on ${phase.id} was put off; /obj loop asks again`,
      );
    if (choice === continueLabel(stop)) return { kind: "continue" };
    if (choice === RULE.commit) return { kind: "commit" };
    if (choice === RULE.block) return { kind: "block" };
    if (choice === RULE.agree || choice === RULE.fix) {
      const [disputed] = stop.findings;
      if (choice === RULE.fix) {
        const reason = await reasoned(
          `Why must ${disputed.id} be fixed? Your reason goes to the repair`,
          disputed.rationale,
        );
        if (!reason) continue;
        return { kind: "fix", fixes: [{ finding: disputed.id, reason }] };
      }
      // Just agreeing leaves the repair's reason as the decline's.
      const theirs = stop.declined?.reason ?? "The repair's decline stands";
      const reason = await reasoned(
        `Why decline ${disputed.id}? Your decline settles it; leave it empty to keep the repair's reason`,
        theirs,
      );
      if (reason === undefined) continue;
      return {
        kind: "decline",
        declines: [{ finding: disputed.id, reason: reason || theirs }],
      };
    }
    if (choice === RULE.baseline) {
      const reason = await reasoned(
        `Why accept ${offer.atBase.map((b) => b.check).join(", ")} as red at the base? Every later phase passes over it`,
        "It fails the same way without this objective's changes",
      );
      if (!reason) continue;
      return {
        kind: "accept",
        accepted: offer.atBase.map((b) => ({
          check: b.check,
          scope: "objective" as const,
          description: b.description,
          reason,
        })),
      };
    }
    if (choice === RULE.carry) {
      const reason = await reasoned(
        `Why carry on with ${offer.failing.join(", ")} red in ${phase.id}?`,
        "Not this phase's to fix",
      );
      if (!reason) continue;
      return {
        kind: "accept",
        accepted: offer.failing.map((check) => ({
          check,
          scope: "phase" as const,
          reason,
        })),
      };
    }
    const label = (f: Finding) => `${f.id} (${f.severity}) ${f.location}`;
    const which =
      stop.findings.length === 1
        ? label(stop.findings[0])
        : await pick(ctx, {
            title: `Decline which finding of ${phase.id}?`,
            choices: stop.findings.map((f) => ({
              label: label(f),
              description: f.rationale,
            })),
            signal,
          });
    const finding = stop.findings.find((f) => label(f) === which);
    if (!finding) continue;
    const reason = (
      await ctx.ui.input(
        `Why decline ${finding.id}? Your decline settles it`,
        finding.rationale,
        { signal },
      )
    )?.trim();
    signal.throwIfAborted();
    if (!reason) continue;
    return { kind: "decline", declines: [{ finding: finding.id, reason }] };
  }
}

const clip = (value: string, limit = 400) =>
  value.length > limit ? `${value.slice(0, limit - 1)}…` : value;

const ASK = {
  answer: "Answer it: your answer goes back to the stage",
  later: "Decide later: open a decision and stop the loop",
} as const;
/** What asking a question may choose: answer it, or leave it open. */
export const questionChoices: PickChoice[] = [
  { label: ASK.answer },
  { label: ASK.later },
];
/** Who asks, as the user reads it. */
const asker = (stage: StageQuestion["stage"]) =>
  stage === "implement" ? "implementer" : "repair";
/**
 * Puts a stage's questions to the user one by one, in pick mode: each is
 * answered in a line, or left for later, which ends the asking there.
 * Throws when the user puts one off.
 */
async function askQuestions(
  ctx: ExtensionContext,
  signal: AbortSignal,
  phase: Phase,
  at: StageQuestion,
  questions: readonly string[],
): Promise<{ answers: StageAnswer[]; later?: string }> {
  const who = asker(at.stage);
  const answers: StageAnswer[] = [];
  for (const [index, question] of questions.entries())
    for (;;) {
      const choice = await pick(ctx, {
        title: `${phase.id} ${phase.title} · round ${at.round}: the ${who} asks${questions.length > 1 ? ` (${index + 1} of ${questions.length})` : ""}`,
        message: question,
        choices: questionChoices,
        signal,
      });
      signal.throwIfAborted();
      if (choice === undefined)
        throw new Error(
          `The ${who}'s ${questions.length === 1 ? "question" : "questions"} on ${phase.id} ${questions.length === 1 ? "was" : "were"} put off; /obj loop asks again`,
        );
      if (choice === ASK.later) return { answers, later: question };
      const answer = (
        await ctx.ui.input(question, `Your answer goes to the ${who}`, {
          signal,
        })
      )?.trim();
      signal.throwIfAborted();
      if (!answer) continue;
      answers.push({ question, answer });
      break;
    }
  return { answers };
}
const settledSchema = Type.Union([
  Type.Object({
    answers: Type.Array(
      Type.Object({ question: text, answer: text, decision: text }),
    ),
  }),
  Type.Object({ blocked: text }),
]);
/** Saves a decision a stage's status raised, once: a restarted step finds it. */
function raise(
  repo: Repository,
  key: string,
  fields: Parameters<typeof saveDecision>[2],
): Decision {
  return (
    loadDecisions(repo, key).find(
      (d) =>
        d.source === fields.source &&
        d.question === fields.question &&
        d.state === fields.state &&
        d.decision === fields.decision,
    ) ?? saveDecision(repo, key, fields)
  );
}
/**
 * Records a ruling as a decision: a decided one with its source (`P3 round 2
 * (stall)`), or, for a block, the open decision the phase now waits on.
 */
export function recordRuling(
  repo: Repository,
  key: string,
  phase: string,
  stop: StopPoint,
  choice: RulingChoice,
  offer: CheckOffer = NO_CHECKS,
): Decision {
  const source = rulingSource(phase, stop);
  if (choice.kind === "block")
    return saveDecision(repo, key, {
      question: clip(
        `${phase} is blocked: ${stop.reason} How should it go on?`,
      ),
      state: "open",
      source,
      options: [],
    });
  const decision =
    choice.kind === "continue"
      ? continueLabel(stop)
      : choice.kind === "commit"
        ? "Commit anyway; the deliverable is unverified"
        : choice.kind === "accept"
          ? choice.accepted.map(acceptance).join("; ")
          : choice.kind === "fix"
            ? choice.fixes
                .map((d) => `Fix ${d.finding}: ${d.reason}`)
                .join("; ")
            : choice.declines
                .map((d) => `Decline ${d.finding}: ${d.reason}`)
                .join("; ");
  return saveDecision(repo, key, {
    question: clip(`${phase} round ${stop.round}: ${stop.reason}`),
    state: "decided",
    source,
    options: rulingChoices(stop, offer).map((c) => c.label),
    decision: clip(decision),
    why: clip(
      choice.kind === "decline"
        ? choice.declines.map((d) => d.reason).join("; ")
        : choice.kind === "fix"
          ? choice.fixes.map((d) => d.reason).join("; ")
          : choice.kind === "accept"
            ? (choice.accepted[0]?.reason ?? "Accepted by the user")
            : "Ruled by the user at the stop point",
    ),
  });
}
/** An accepted check as its decision reads. */
function acceptance(a: AcceptedCheck): string {
  return a.scope === "objective"
    ? `Accept check ${a.check} as known red at the base${a.entry ? ` (${a.entry})` : ""}: ${a.description ?? a.reason}`
    : `Carry on with check ${a.check} red, this phase only`;
}
/** The objective's baseline as the review loop reads it: accepted checks. */
function baselineChecks(entries: readonly BaselineEntry[]): AcceptedCheck[] {
  return entries.map((b) => ({
    check: b.check,
    scope: "objective" as const,
    entry: b.id,
    description: b.description,
    reason: b.reason,
  }));
}
/**
 * What the repair before round `round`'s checks said is red at the base
 * too, read off its saved answer: a resumed ruling offers what the first did.
 */
function saidAtBase(
  directory: string,
  phase: string,
  round: number,
): Map<string, string> {
  // The turn that ran last, where the repair stopped to ask the user.
  const name = `${phase}-repair-round-${round}`;
  const turn = (file: string) =>
    Number(/-answer-([0-9]+)\.json$/.exec(file)?.[1] ?? 0);
  try {
    const plans = path.join(directory, "plans");
    const file = fs
      .readdirSync(plans)
      .filter((f) => f === `${name}.json` || f.startsWith(`${name}-answer-`))
      .sort((a, b) => turn(a) - turn(b))
      .at(-1);
    if (!file) return new Map();
    const summary = (
      JSON.parse(fs.readFileSync(path.join(plans, file), "utf8")) as {
        summary?: unknown;
      }
    ).summary;
    return redAtBase(typeof summary === "string" ? summary : "");
  } catch {
    return new Map();
  }
}

/** Records behavior-changing readings as decided decisions, each once. */
export function recordReadings(
  repo: Repository,
  key: string,
  phase: string,
  readings: readonly Reading[],
): void {
  const source = readingSource(phase);
  for (const reading of readings) {
    const question = clip(reading.question);
    if (
      loadDecisions(repo, key).some(
        (d) => d.source === source && d.question === question,
      )
    )
      continue;
    saveDecision(repo, key, {
      question,
      state: "decided",
      source,
      options: [],
      decision: clip(reading.reading),
      ...(reading.why ? { why: clip(reading.why) } : {}),
    });
  }
}

/** `<objective>/loop/`: the loop's checkpoints and its executor lock. */
export function loopDir(repo: Repository, key: string): string {
  return path.join(objectiveDir(repo, key), "loop");
}
export { executorLock };

function attemptsOf(repo: Repository, key: string, phase: string): number[] {
  const directory = path.join(loopDir(repo, key), phase);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => /^[1-9][0-9]*$/.test(name))
    .map(Number)
    .sort((a, b) => a - b);
}
/** The latest attempt's directory of `phase`, or undefined before the first. */
export function latestAttempt(
  repo: Repository,
  key: string,
  phase: string,
): string | undefined {
  const last = attemptsOf(repo, key, phase).at(-1);
  return last === undefined
    ? undefined
    : path.join(loopDir(repo, key), phase, String(last));
}

/** The run options a loop attempt freezes: the repository's checks and the session's models. */
export function loopOptions(
  ctx: ExtensionContext,
  repo: Repository,
  slug: string,
  base: string,
  checks: readonly RepoCheck[],
): RunOptions {
  const resolved = resolveModels(ctx, repo).models;
  const models = Object.fromEntries(
    stages.map((stage) => {
      const { model, thinking } = resolved[stage];
      if (model === null || thinking === null)
        throw new Error(
          `No ${stage} model or thinking level: choose one with /orca config`,
        );
      return [stage, { model, thinking }];
    }),
  ) as RunOptions["models"];
  return {
    baseRef: base,
    slug,
    models,
    concurrency: 1,
    ...LOOP_LIMITS,
    publicationAttempts: 1,
    checks: checks.filter((c) => c.gate === "phase").map(toCommand),
    finalChecks: checks.filter((c) => c.gate === "final").map(toCommand),
    setup: [],
    cleanup: [],
    environmentPolicy:
      "The objective worktree as provisioned; checks keep it clean",
  };
}

/**
 * Writes the manifest one attempt (or the final acceptance) runs under: a
 * run manifest whose brief is the objective's, with the options frozen when
 * it starts, so a resumed attempt replays against the same identity.
 */
function createAttempt(
  records: ObjectiveRecords,
  repo: Repository,
  directory: string,
  options: RunOptions,
  baseCommit: string,
): Manifest {
  const { objective } = records;
  const brief = objectiveBrief(objective);
  const id = `loop-${objective.slug}-${path.basename(path.dirname(directory))}-${path.basename(directory)}`;
  const manifest: Manifest = validate(
    manifestSchema,
    {
      version: VERSION,
      promptVersion: VERSION,
      id: id.slice(0, 100),
      repository: repo.commonDir,
      root: repo.root,
      directory,
      createdAt: new Date().toISOString(),
      brief,
      briefDigest: briefDigest(brief),
      options,
      baseCommit,
      targetRef: `refs/heads/${objective.branch}`,
      launchDigest: digest({ brief: briefDigest(brief), options, baseCommit }),
    } satisfies Manifest,
    "loop manifest",
  );
  writeJson(path.join(directory, "manifest.json"), manifest);
  return manifest;
}
function readManifest(directory: string): Manifest | undefined {
  const file = path.join(directory, "manifest.json");
  return fs.existsSync(file) ? readJson(file, manifestSchema) : undefined;
}

const nullArgs = Type.Null();
/** Runs `definition` under `manifest`'s directory, resuming its last journal. */
function runAttempt(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  manifest: Manifest,
  definition: WorkflowDefinition<typeof nullArgs, TSchema, OrcaHost>,
): WorkflowHandle<unknown> {
  const directory = manifest.directory;
  const prior = events(directory).findLast((e) => e.type === "workflow")
    ?.data as { journalFile: string } | undefined;
  const previousJournal =
    prior &&
    fs.existsSync(prior.journalFile) &&
    readJournal(prior.journalFile).some((e) => e.type === "run_start")
      ? prior.journalFile
      : undefined;
  return runWorkflow({ cwd: ctx.cwd, host: { pi, ctx } }, definition, null, {
    cwd: manifest.repository,
    storageRoot: path.join(directory, "workflow"),
    previousJournal,
    onAllocated: (paths) => event(directory, "workflow", paths),
    onLineage: (lineage) => event(directory, "workflow-lineage", lineage),
  });
}

const phaseResultSchema = Type.Union([
  Type.Object({ status: Type.Literal("done"), commit: Type.String() }),
  Type.Object({ status: Type.Literal("blocked"), decision: Type.String() }),
]);
type PhaseResult = Static<typeof phaseResultSchema>;

/** The paths git says are changed or untracked in `cwd`, as it prints them. */
async function changes(exec: Exec, cwd: string): Promise<string[]> {
  const result = await exec.exec(
    "git",
    ["status", "--porcelain", "--untracked-files=all"],
    { cwd },
  );
  if (result.code !== 0)
    throw new Error(`Cannot read the objective worktree's status at ${cwd}`);
  return result.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.slice(3));
}
async function dirty(exec: Exec, cwd: string): Promise<boolean> {
  return (await changes(exec, cwd)).length > 0;
}

interface PhaseRun {
  repo: Repository;
  key: string;
  phase: string;
  manifest: Manifest;
  agent: StageRunner;
  checks: readonly RepoCheck[];
  /** Says when a ruling waits on the user. */
  asking(waiting: boolean): void;
}
/**
 * One attempt of one phase as a checkpointed workflow: the item planner
 * (not for an ad-hoc phase), the implementer — or, when an interrupted
 * implementation left the tree dirty, revalidation of the tree as it is —
 * then the run's review loop, its stop points ruled by the user. An
 * implementer or repair that needs the user's decision is run again with
 * the answers, and one that judges the phase unbuildable blocks it.
 */
function phaseWorkflow(run: PhaseRun) {
  return defineWorkflow({
    name: "loop-phase-v1",
    description: "One objective phase, built by the loop",
    args: nullArgs,
    result: phaseResultSchema,
    phases: [],
    async run(wf: WorkflowContext<OrcaHost>): Promise<PhaseResult> {
      const { repo, key, manifest } = run;
      const runtime = new Runtime(wf, manifest, run.agent);
      const records = loadRecords(repo, key);
      const plan = records.plan;
      const phase = plan?.phases.find((p) => p.id === run.phase);
      if (!plan || !phase) throw new Error(`No phase ${run.phase} to build`);
      const id = phase.id;
      const cwd = records.objective.worktree;
      const parent = manifest.baseCommit;
      // The contract this attempt started with: a resume replays its steps
      // against exactly the inputs they were journaled with.
      const { spec, item, asks, stall } = attemptContract(
        records,
        phase,
        run.checks,
        manifest,
      );
      const rule = async (
        stop: StopPoint,
        failing: readonly CheckResult[] = [],
      ): Promise<Ruling> => {
        const answer = await wf.step(
          {
            id: `${id}/ruling/${stop.id}`,
            version: VERSION,
            input: Type.Unknown(),
            output: rulingAnswerSchema,
            maxAttempts: Number.MAX_SAFE_INTEGER,
            recovery: {
              kind: "reconcile",
              reconcile: async (_p, _i, previous) =>
                previous.status === "completed"
                  ? {
                      action: "completed",
                      value: validate(
                        rulingAnswerSchema,
                        previous.output,
                        "ruling",
                      ),
                    }
                  : { action: "restart" },
            },
          },
          { phase: id, stop },
          async () => {
            run.asking(true);
            try {
              const said = saidAtBase(manifest.directory, id, stop.round);
              const offer: CheckOffer = {
                failing: failing.map((c) => c.id),
                atBase: failing.flatMap((c) =>
                  said.has(c.id)
                    ? [{ check: c.id, description: said.get(c.id) as string }]
                    : [],
                ),
              };
              const asked = await askRuling(
                wf.host.ctx,
                wf.signal,
                phase,
                stop,
                offer,
              );
              // A check accepted for the whole objective is a baseline
              // entry, written before the ruling is journaled.
              const choice: RulingChoice =
                asked.kind === "accept"
                  ? {
                      kind: "accept",
                      accepted: asked.accepted.map((a) =>
                        a.scope === "objective"
                          ? {
                              ...a,
                              entry: addBaseline(repo, key, {
                                check: a.check,
                                description: clip(a.description ?? a.reason),
                                reason: clip(a.reason),
                                source: rulingSource(id, stop),
                              }).id,
                            }
                          : a,
                      ),
                    }
                  : asked;
              const decision = recordRuling(repo, key, id, stop, choice, offer);
              return { ...choice, decision: decision.id };
            } finally {
              run.asking(false);
            }
          },
        );
        if (answer.kind === "block") throw new PhaseBlocked(answer.decision);
        const { decision: _decision, ...ruling } = answer;
        return ruling;
      };
      /**
       * Settles a stage's answer that is not `done`. Its questions go to
       * the user, each answer a decided decision, and come back for the
       * stage's next turn; one left for later is the open decision the
       * phase blocks on. A phase judged unbuildable blocks unasked, on an
       * open decision that says why.
       */
      const settle: ReviewPolicy["settle"] = async (at, output) => {
        const status = output.status ?? "done";
        if (status === "done") return undefined;
        // A stage that needs input and asks nothing is asked what it said.
        const questions =
          status === "infeasible"
            ? []
            : output.questions?.length
              ? output.questions
              : [output.summary];
        const settled = await wf.step(
          {
            id: `${id}/${status === "infeasible" ? "infeasible" : "questions"}/${at.site}`,
            version: VERSION,
            input: Type.Unknown(),
            output: settledSchema,
            maxAttempts: Number.MAX_SAFE_INTEGER,
            recovery: {
              kind: "reconcile",
              reconcile: async (_p, _i, previous) =>
                previous.status === "completed"
                  ? {
                      action: "completed",
                      value: validate(
                        settledSchema,
                        previous.output,
                        "stage answers",
                      ),
                    }
                  : { action: "restart" },
            },
          },
          { phase: id, at, status, questions, summary: output.summary },
          async () => {
            if (status === "infeasible")
              return {
                blocked: raise(repo, key, {
                  question: clip(
                    `${id} cannot be built as planned: ${output.summary} How should it go on?`,
                  ),
                  state: "open",
                  source: infeasibleSource(id),
                  options: [],
                }).id,
              };
            run.asking(true);
            try {
              const asked = await askQuestions(
                wf.host.ctx,
                wf.signal,
                phase,
                at,
                questions,
              );
              const source = questionSource(id, at.stage);
              const answers = asked.answers.map((a) => ({
                ...a,
                decision: raise(repo, key, {
                  question: clip(a.question),
                  state: "decided",
                  source,
                  options: [],
                  decision: clip(a.answer),
                  why: `Answered by the user for the ${asker(at.stage)}`,
                }).id,
              }));
              return asked.later === undefined
                ? { answers }
                : {
                    blocked: raise(repo, key, {
                      question: clip(asked.later),
                      state: "open",
                      source,
                      options: [],
                    }).id,
                  };
            } finally {
              run.asking(false);
            }
          },
        );
        if ("blocked" in settled) throw new PhaseBlocked(settled.blocked);
        return settled.answers.map(({ question, answer }) => ({
          question,
          answer,
        }));
      };
      const policy: ReviewPolicy = {
        rule,
        accepted: () => baselineChecks(loadBaseline(repo, key)),
        unowned: true,
        stall,
        repairSchema: asks ? loopRepairSchema : legacyRepairSchema,
        repaired: (output) =>
          recordReadings(
            repo,
            key,
            id,
            (output as { readings?: Reading[] }).readings ?? [],
          ),
        ...(asks ? { settle } : {}),
      };
      try {
        const itemPlan =
          phase.source !== "plan"
            ? {
                steps: [phase.goal],
                interfaces: [],
                checks: phase.acceptance.map((c) => c.id),
                blockers: [],
              }
            : await runtime.stage(
                "plan",
                `${id}/plan`,
                cwd,
                { spec, item, tip: parent, feedback: null },
                planSchema,
                { brief: false },
              );
        if (itemPlan.blockers.length)
          await rule({
            id: "plan",
            round: 0,
            kind: "amendment",
            reason: `The planner reported blockers: ${itemPlan.blockers.join("; ")}`,
            findings: [],
          });
        let change: LoopChange;
        if (
          !runtime.stageFinished(`${id}/implement`) &&
          (await dirty(wf.exec, cwd))
        ) {
          // An interrupted implementation left work behind: check and
          // review the tree as it is rather than implement over it.
          if (
            !events(manifest.directory).some(
              (e) =>
                e.type === "revalidated" &&
                (e.data as { key: string }).key === id,
            )
          )
            event(manifest.directory, "revalidated", { key: id });
          change = {
            message: `feat: ${phase.title}`,
            summary: "Revalidated the tree an interrupted attempt left",
            readings: [],
          };
        } else {
          const context = {
            spec,
            item,
            plan: itemPlan,
            tip: parent,
            ...(asks
              ? { smallerScope: SMALLER_SCOPE, asking: stageStatus }
              : { smallerScope: LEGACY_SMALLER_SCOPE }),
          };
          const implement = async (
            step: string,
            asked: object = {},
          ): Promise<LoopChange> => {
            const output: LoopChange = await runtime.stage(
              "implement",
              step,
              cwd,
              { ...context, ...asked },
              asks ? loopChangeSchema : legacyChangeSchema,
              { compose: phaseImplementPrompt, mutating: true },
            );
            recordReadings(repo, key, id, output.readings);
            return output;
          };
          // Each turn that stops to ask runs again with the answers, over
          // the tree as the turn before left it.
          change = await settleStage(
            policy,
            manifest.directory,
            id,
            { site: "implement", round: 0, stage: "implement" },
            await implement(`${id}/implement`),
            (turn, asked) => implement(`${id}/implement/answer-${turn}`, asked),
          );
        }
        const commit = await reviewAndCommit(
          runtime,
          id,
          cwd,
          parent,
          spec,
          item,
          itemPlan,
          change,
          policy,
        );
        return { status: "done", commit };
      } catch (error) {
        if (error instanceof PhaseBlocked)
          return { status: "blocked", decision: error.decision };
        throw error;
      }
    },
  });
}
const contractSchema = Type.Object({
  spec: Type.Unknown(),
  item: Type.Unknown(),
  /**
   * The attempt's implement and repair stages answer with a status
   * (`loopChangeSchema`). Absent on an attempt begun before they did: its
   * journaled steps replay under the answers they were asked for.
   */
  asks: Type.Optional(Type.Boolean()),
  /**
   * The attempt's rounds are braked by the stall rule and end on a minor
   * pass no review follows (`ReviewPolicy.stall`). Absent on an attempt
   * begun under the repair-round limit: its journaled rulings replay as the
   * stops they were asked at.
   */
  stall: Type.Optional(Type.Boolean()),
});
/**
 * The spec and item of `phase` as its attempt froze them in `contract.json`,
 * written on the attempt's first run from the records as they stood.
 */
function attemptContract(
  records: ObjectiveRecords,
  phase: Phase,
  checks: readonly RepoCheck[],
  manifest: Manifest,
): {
  spec: Spec;
  item: ReturnType<typeof phaseItem>;
  asks: boolean;
  stall: boolean;
} {
  const file = path.join(manifest.directory, "contract.json");
  if (fs.existsSync(file)) {
    const saved = readJson(file, contractSchema);
    return {
      spec: saved.spec as Spec,
      item: saved.item as ReturnType<typeof phaseItem>,
      asks: saved.asks === true,
      stall: saved.stall === true,
    };
  }
  const contract = {
    asks: true,
    stall: true,
    spec: objectiveSpec(
      records.objective,
      records.decisions.filter((d) => !isRulingSource(d.source)),
      records.plan as InstalledPlan,
      checks,
    ),
    item: phaseItem(phase, checks),
  };
  writeJson(file, contract);
  return contract;
}
/** The spec final acceptance judges against, frozen on its first run. */
function finalSpec(directory: string, build: () => Spec): Spec {
  const file = path.join(directory, "contract.json");
  if (fs.existsSync(file)) return readJson(file, contractSchema).spec as Spec;
  const spec = build();
  writeJson(file, { spec, item: null });
  return spec;
}
/**
 * Whether a decision's source is a loop ruling's (`P3 round 2 (stall)`):
 * how a stop point of one phase was passed, which is no direction for
 * another. The user's answers to a stage's questions are not rulings: later
 * phases are built under them.
 */
function isRulingSource(source: string): boolean {
  return /^P[0-9]+ round [0-9]+ \(/.test(source);
}

const checkResultsSchema = Type.Array(
  Type.Object({ id: Type.String(), ok: Type.Boolean(), detail: Type.String() }),
);
/**
 * The red checks final acceptance passes over, by check id, with why: the
 * objective's baseline, and those a phase's ruling accepted for that phase,
 * as its report line recorded.
 */
function acceptedFinally(
  records: Pick<ObjectiveRecords, "baseline" | "report">,
): Map<string, string> {
  const accepted = new Map<string, string>();
  for (const p of records.report.phases)
    for (const c of p.checks)
      if (c.accepted) accepted.set(c.id, `accepted by the user during ${p.id}`);
  for (const b of records.baseline)
    accepted.set(
      b.check,
      `known red at the objective's base (${b.id}): ${b.description}`,
    );
  return accepted;
}

/**
 * What final acceptance runs on the committed tip: every phase and final
 * check, the plan's final acceptance, and every done phase's own acceptance,
 * since a later phase may have broken what an earlier one delivered. A fix
 * phase's acceptance repeats the commands it restores, so only those of its
 * commands nothing else runs are added.
 */
export function finalCommands(
  options: Pick<RunOptions, "checks" | "finalChecks">,
  plan: InstalledPlan,
): Command[] {
  const ids = new Set<string>();
  const lines = new Set<string>();
  const commands: Command[] = [];
  const add = (command: Command, copy = false) => {
    const line = commandLine(command);
    if (ids.has(command.id) || (copy && lines.has(line))) return;
    ids.add(command.id);
    lines.add(line);
    commands.push(command);
  };
  for (const c of options.checks) add(c);
  for (const c of options.finalChecks) add(c);
  const done = plan.phases.filter((p) => p.state === "done");
  for (const p of done)
    if (p.source !== "verify") for (const c of p.acceptance) add(c);
  for (const c of plan.finalAcceptance) add(c);
  for (const p of done)
    if (p.source === "verify") for (const c of p.acceptance) add(c, true);
  return commands;
}

/** What a failed final acceptance found. Empty lists: it passed. */
export interface VerifyFailure {
  /**
   * The commands red at the tip that nothing accepted: what a done phase,
   * the plan or the repository's checks promised. A fix phase restores them.
   */
  regressions: string[];
  /**
   * What the verifier found short of the objective that no command covers:
   * unmet requirements and its blockers. Only the user decides on these.
   */
  gaps: string[];
}
export function verifyFailure(
  results: readonly CheckResult[],
  assessment: Static<typeof verificationSchema>,
  accepted: ReadonlyMap<string, string>,
  requirements: readonly { id: string }[],
): VerifyFailure {
  return {
    regressions: results
      .filter((c) => !c.ok && !accepted.has(c.id))
      .map((c) => c.id),
    gaps: [
      ...requirements
        .filter(
          (r) => !assessment.coverage.some((c) => c.briefId === r.id && c.met),
        )
        .map((r) => `${r.id} unmet`),
      ...assessment.blockers,
    ],
  };
}
/** A failure in a line: `check A1; R2 unmet`. Empty when it passed. */
export function failureLine(failure: VerifyFailure): string {
  return [
    ...failure.regressions.map((id) => `check ${id}`),
    ...failure.gaps,
  ].join("; ");
}

/**
 * The phase final acceptance comes after: the last one done, as the journal
 * has it, else the plan's last.
 */
function lastDone(
  plan: InstalledPlan,
  history: readonly { type: string; data: unknown }[],
): Phase {
  const id = (
    history.findLast(
      (e) => e.type === "phase" && (e.data as { to: string }).to === "done",
    )?.data as { id: string } | undefined
  )?.id;
  return (plan.phases.find((p) => p.id === id) ?? plan.phases.at(-1)) as Phase;
}
/**
 * The one fix phase a failed final acceptance adds: it restores the
 * regressions, no more. Its acceptance is the failing commands under the
 * new phase's ids, and it realizes what the phases that own them did. Gaps
 * never go in it.
 */
export function fixPhase(
  plan: InstalledPlan,
  after: string,
  failing: readonly CheckResult[],
  commands: readonly Command[],
  guidance: readonly string[] = [],
): AdHocPhase {
  const id = nextPhaseId(plan);
  const ids = failing.map((c) => c.id);
  const owners = plan.phases.filter((p) =>
    p.acceptance.some((c) => ids.includes(c.id)),
  );
  const flat = (value: string) => value.trim().replace(/\s+/g, " ");
  return {
    title: clip(`Restore ${ids.join(", ")} after ${after}`, 120),
    goal: clip(
      [
        `Final acceptance on the tip after ${after} found regressions: ${ids.join(", ")} failed, which done phases, the plan or the repository's checks promise.`,
        "Restore each of them without undoing any done phase's own acceptance.",
        ...failing.map(
          (c) =>
            `${c.id}: ${clip(flat(c.detail) || "failed without output", 300)}`,
        ),
        ...(guidance.length
          ? [`The verifier said: ${flat(guidance.join("; "))}`]
          : []),
      ].join(" "),
      2000,
    ),
    acceptance: commands
      .filter((c) => ids.includes(c.id))
      .map((c) => ({ ...c, id: `${id}-${c.id}`.slice(0, 100) })),
    requirements: [...new Set(owners.flatMap((p) => p.requirements))],
    decisions: [...new Set(owners.flatMap((p) => p.decisions))],
  };
}

const VERIFY = {
  fix: "Fix it: add a fix phase and run it",
  discuss: "Discuss: open a decision and stop the loop",
  failed: "Accept it as it is (the deliverable becomes unverified)",
  delivered: "Accept: the outcome is delivered as it stands",
  stop: "Stop: record nothing; the next /obj loop runs final acceptance again",
} as const;
/**
 * What a ruling on a failed final acceptance may choose: a fix phase when
 * something regressed, a decision to discuss, accepting it (unverified
 * with regressions; delivered when only gaps remain), or stopping.
 */
export function verifyChoices(failure: VerifyFailure): PickChoice[] {
  return [
    ...(failure.regressions.length
      ? [{ label: VERIFY.fix, description: failure.regressions.join(", ") }]
      : []),
    { label: VERIFY.discuss },
    { label: failure.regressions.length ? VERIFY.failed : VERIFY.delivered },
    { label: VERIFY.stop },
  ];
}
const verifyRulingSchema = Type.Object({
  kind: Type.Union([
    Type.Literal("fix"),
    Type.Literal("discuss"),
    Type.Literal("accept"),
    Type.Literal("stop"),
  ]),
  /** The decision that records it; none for a stop. */
  decision: Type.Optional(text),
});
type VerifyRuling = Static<typeof verifyRulingSchema>;
/** A decision's `source` when a ruling on final acceptance after `phase` recorded it. */
export function verifySource(phase: string): string {
  return `final acceptance after ${phase}`;
}
/** Puts a failed final acceptance to the user; throws when they put it off. */
async function askVerifyRuling(
  ctx: ExtensionContext,
  signal: AbortSignal,
  after: Phase,
  failure: VerifyFailure,
): Promise<VerifyRuling["kind"]> {
  const choice = await pick(ctx, {
    title: `Final acceptance after ${after.id} failed${after.source === "verify" ? " again" : ""}`,
    message: failureLine(failure),
    choices: verifyChoices(failure),
    signal,
  });
  signal.throwIfAborted();
  if (choice === VERIFY.fix) return "fix";
  if (choice === VERIFY.discuss) return "discuss";
  if (choice === VERIFY.failed || choice === VERIFY.delivered) return "accept";
  if (choice === VERIFY.stop) return "stop";
  throw new Error(
    "The ruling on final acceptance was put off; /obj loop asks again",
  );
}
/**
 * Records a ruling on a failed final acceptance as a decision: a decided
 * one, or, to discuss it, the open decision the objective now waits on.
 * A stop records nothing.
 */
export function recordVerifyRuling(
  repo: Repository,
  key: string,
  after: string,
  failure: VerifyFailure,
  kind: VerifyRuling["kind"],
): Decision | undefined {
  if (kind === "stop") return undefined;
  const source = verifySource(after);
  const failed = `Final acceptance after ${after} failed: ${failureLine(failure)}`;
  if (kind === "discuss")
    return saveDecision(repo, key, {
      question: clip(`${failed}. How should the objective go on?`),
      state: "open",
      source,
      options: [],
    });
  return saveDecision(repo, key, {
    question: clip(failed),
    state: "decided",
    source,
    options: verifyChoices(failure).map((c) => c.label),
    decision:
      kind === "fix"
        ? VERIFY.fix
        : failure.regressions.length
          ? VERIFY.failed
          : VERIFY.delivered,
    why: "Ruled by the user at final acceptance",
  });
}

const finalResultSchema = Type.Object({
  checks: checkResultsSchema,
  assessment: verificationSchema,
  ruling: Type.Optional(verifyRulingSchema),
});
interface FinalRun {
  repo: Repository;
  key: string;
  manifest: Manifest;
  agent: StageRunner;
  checks: readonly RepoCheck[];
  /** The phase it comes after. */
  after: string;
  /** Says when a ruling waits on the user. */
  asking(waiting: boolean): void;
}
/**
 * The loop's final acceptance once the last phase is done, on the objective
 * worktree's committed tip: `finalCommands`, then the `verify` agent against
 * the objective and its decisions. A red check the user accepted
 * (`acceptedFinally`) is handed to the agent as accepted. A failure is the
 * user's to rule on, except regressions found the first time: those become
 * a fix phase unasked, so the ruling waits for the acceptance after it.
 */
function finalWorkflow(run: FinalRun) {
  return defineWorkflow({
    name: "loop-final-v2",
    description: "An objective's final acceptance, after its last phase",
    args: nullArgs,
    result: finalResultSchema,
    phases: [],
    async run(wf: WorkflowContext<OrcaHost>) {
      const { repo, key, manifest } = run;
      const runtime = new Runtime(wf, manifest, run.agent);
      const records = loadRecords(repo, key);
      const plan = records.plan;
      const after = plan?.phases.find((p) => p.id === run.after);
      if (!plan || !after) throw new Error("No plan installed");
      const cwd = records.objective.worktree;
      const commands = finalCommands(manifest.options, plan);
      const results = await wf.step(
        {
          id: "final/checks",
          version: VERSION,
          input: Type.Unknown(),
          output: checkResultsSchema,
          maxAttempts: 2,
          recovery: {
            kind: "reconcile",
            reconcile: async (_p, _i, previous) =>
              previous.status === "completed"
                ? {
                    action: "completed",
                    value: validate(
                      checkResultsSchema,
                      previous.output,
                      "final checks",
                    ),
                  }
                : { action: "restart" },
          },
        },
        { manifest: runtime.identity, cwd, commands },
        () => runtime.commands(wf.exec, cwd, commands, "final"),
      );
      const accepted = acceptedFinally(records);
      const waived = results.flatMap((c) =>
        !c.ok && accepted.has(c.id)
          ? [{ check: c.id, why: accepted.get(c.id) as string }]
          : [],
      );
      const assessment = await runtime.stage(
        "verify",
        "final/assessment",
        cwd,
        {
          spec: finalSpec(manifest.directory, () =>
            objectiveSpec(
              records.objective,
              records.decisions.filter((d) => !isRulingSource(d.source)),
              plan,
              run.checks,
            ),
          ),
          checks: results,
          commit: manifest.baseCommit,
          // Only when a red check is an accepted one.
          ...(waived.length ? { accepted: waived } : {}),
        },
        verificationSchema,
        { brief: true },
      );
      const failure = verifyFailure(
        results,
        assessment,
        accepted,
        records.objective.requirements,
      );
      if (
        !failureLine(failure) ||
        (failure.regressions.length && after.source !== "verify")
      )
        return { checks: results, assessment };
      const ruling = await wf.step(
        {
          id: "final/ruling",
          version: VERSION,
          input: Type.Unknown(),
          output: verifyRulingSchema,
          maxAttempts: Number.MAX_SAFE_INTEGER,
          recovery: {
            kind: "reconcile",
            reconcile: async (_p, _i, previous) =>
              previous.status === "completed"
                ? {
                    action: "completed",
                    value: validate(
                      verifyRulingSchema,
                      previous.output,
                      "ruling",
                    ),
                  }
                : { action: "restart" },
          },
        },
        { after: after.id, failure },
        async () => {
          run.asking(true);
          try {
            const kind = await askVerifyRuling(
              wf.host.ctx,
              wf.signal,
              after,
              failure,
            );
            const decision = recordVerifyRuling(
              repo,
              key,
              after.id,
              failure,
              kind,
            );
            return { kind, ...(decision ? { decision: decision.id } : {}) };
          } finally {
            run.asking(false);
          }
        },
      );
      return { checks: results, assessment, ruling };
    },
  });
}
/**
 * The directory the final acceptance on `tip` runs under: the latest
 * attempt on it while that one is not concluded (interrupted, or its ruling
 * put off), else a new one, so a stopped acceptance runs all of it again.
 */
function finalAttempt(repo: Repository, key: string, tip: string): string {
  const root = path.join(loopDir(repo, key), "final");
  const prefix = `${tip.slice(0, 12)}-`;
  const attempt = (n: number) => path.join(root, `${prefix}${n}`);
  const last = (fs.existsSync(root) ? fs.readdirSync(root) : [])
    .filter(
      (name) =>
        name.startsWith(prefix) &&
        /^[1-9][0-9]*$/.test(name.slice(prefix.length)),
    )
    .map((name) => Number(name.slice(prefix.length)))
    .sort((a, b) => a - b)
    .at(-1);
  if (last === undefined) return attempt(1);
  return events(attempt(last)).some((e) => e.type === "final-concluded")
    ? attempt(last + 1)
    : attempt(last);
}

/**
 * The report line of `phase` after an attempt: rounds, repairs, declines
 * (the repair's and the user's), the last review's unresolved findings (none
 * the user settled) and checks (a red one marked with the `baseline` entry
 * or the phase ruling that accepted it), the decisions it realizes and those its rulings and readings
 * recorded, and the attempt's usage. A run's journal holds every phase's
 * events, keyed by phase id: it passes its executor and which of its
 * agents worked on the phase.
 */
export function phaseReport(
  phase: Phase,
  decisions: readonly Decision[],
  directory: string,
  executor: Executor = LOOP,
  agents: (agent: AgentMetadata) => boolean = () => true,
  baseline: readonly BaselineEntry[] = [],
): ReportPhase {
  const history = events(directory);
  const reviews = history
    .filter(
      (e) =>
        e.type === "review" && (e.data as { key: string }).key === phase.id,
    )
    .map(
      (e) =>
        e.data as {
          findings: Finding[];
          checks: Array<{ id: string; ok: boolean }>;
          declines?: Decline[];
          unreviewed?: boolean;
        },
    );
  // A round after the minor pass ran the checks and asked no reviewer: the
  // last review's findings are what the report lists, fixed there or not.
  const reviewed = reviews.filter((r) => !r.unreviewed);
  const declines = new Map<string, Decline>();
  for (const review of reviews)
    for (const d of review.declines ?? []) declines.set(d.finding, d);
  // What the user declined is settled, whatever the last review says of it.
  const settled = new Set<string>();
  // The checks a ruling accepted red for this phase only.
  const carried = new Set<string>();
  for (const e of history)
    if (e.type === "ruling" && (e.data as { key: string }).key === phase.id) {
      const data = e.data as {
        declines?: Decline[];
        accepted?: AcceptedCheck[];
      };
      for (const d of data.declines ?? []) {
        declines.set(d.finding, d);
        settled.add(d.finding);
      }
      for (const a of data.accepted ?? [])
        if (a.scope === "phase") carried.add(a.check);
    }
  const mark = (c: { id: string; ok: boolean }) => {
    const known = c.ok
      ? undefined
      : baseline.findLast((b) => b.check === c.id)?.id;
    return {
      id: c.id,
      passed: c.ok,
      ...(known ? { known } : {}),
      ...(!c.ok && !known && carried.has(c.id) ? { accepted: true } : {}),
    };
  };
  const last = reviews.at(-1);
  const prefix = `${phase.id} `;
  const own = decisions
    .filter((d) => d.source.startsWith(prefix))
    .map((d) => d.id);
  const usage = sumUsage(
    listAgents(path.join(directory, "agents")).filter(agents),
  ).total;
  return {
    id: phase.id,
    executor,
    ...(phase.commit ? { commit: phase.commit } : {}),
    decisions: [...new Set([...phase.decisions, ...own])],
    rounds: reviewed.length,
    repairs: history.filter(
      (e) =>
        e.type === "stage-completed" &&
        (e.data as { key: string }).key.startsWith(`${phase.id}/repair/`),
    ).length,
    declines: [...declines.values()],
    unresolved: (reviewed.at(-1)?.findings ?? []).filter(
      (f) => f.disposition !== "fixed" && !settled.has(f.id),
    ),
    checks: (last?.checks ?? []).map(mark),
    usage,
  };
}
/** Whether the attempt's commit came from a "commit anyway" ruling, and its stop. */
function committedAnyway(
  directory: string,
  phase: string,
): { stop: string; round: number; kind: string } | undefined {
  return events(directory).findLast(
    (e) =>
      e.type === "ruling" &&
      (e.data as { key: string; ruling: string }).key === phase &&
      (e.data as { ruling: string }).ruling === "commit",
  )?.data as { stop: string; round: number; kind: string } | undefined;
}

export type StopMode = "now" | "after";
export interface LoopStartOptions {
  /** Stop once this phase is done. */
  until?: string;
  /** Add this ad-hoc phase first and run it without the planner. */
  adHoc?: AdHocPhase;
}
export interface LoopOutcome {
  reason: string;
  /** The phases this loop finished, in order. */
  done: string[];
  level: NoticeLevel;
}
/** A loop running in this session. */
export interface ActiveLoop {
  key: string;
  title: string;
  /** The phases it means to run, in order (the active one first). */
  phases: string[];
  /** The ad-hoc phase it added, if any. */
  adHoc?: Phase;
  /** The phase it works on now. */
  current(): string | undefined;
  stopping(): StopMode | undefined;
  /** Whether a ruling waits on the user. */
  waiting(): boolean;
  /** Now: stop at the next checkpoint. After: let the current phase commit. */
  stop(mode: StopMode, until?: string): void;
  done: Promise<LoopOutcome>;
}
export interface LoopDeps {
  agent?: StageRunner;
  preflight?: (
    ctx: ExtensionContext,
    manifest: Pick<Manifest, "options">,
  ) => Promise<void>;
  /** Told when a loop ends, after its notice. */
  onEnd?: (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    outcome: LoopOutcome,
  ) => void;
}

/**
 * Starts and stops objective loops in this session. A loop holds the
 * objective's executor lock (heartbeat included) while it runs, so another
 * session's loop, or a run, cannot start beside it.
 */
export class LoopExecutor {
  readonly active = new Map<string, ActiveLoop>();
  constructor(
    readonly pi: ExtensionAPI,
    readonly deps: LoopDeps = {},
  ) {}

  /**
   * Starts the loop on objective `key`, refusing when it cannot run: see
   * `loopRefusal`, plus a missing or invalid `.orca/checks.json`, an
   * unusable objective worktree, another executor, or an ad-hoc phase that
   * does not validate. Resolves once it runs; `done` settles when it stops.
   */
  async start(
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    options: LoopStartOptions = {},
  ): Promise<ActiveLoop> {
    const { pi } = this;
    if (this.active.has(key))
      throw new Error("A loop is already running for this objective here");
    let records = loadRecords(repo, key);
    const finalPending = () => records.verification.pending;
    // `until` may name the ad-hoc phase about to be added.
    const adHocId =
      options.adHoc && records.plan ? nextPhaseId(records.plan) : undefined;
    const refuse = () => {
      const refusal = loopRefusal(records, {
        ...(options.until && options.until !== adHocId
          ? { until: options.until }
          : {}),
        adHoc: options.adHoc !== undefined,
        finalPending: finalPending(),
      });
      if (refusal) throw new Error(refusal);
    };
    refuse();
    const read = readChecks(repo.root);
    if (read.state === "absent")
      throw new Error(
        "No .orca/checks.json: the loop has no checks to gate phases on. Run /orca doctor to derive them.",
      );
    if (read.state === "invalid")
      throw new Error(
        `.orca/checks.json is invalid (${read.reason}). Run /orca doctor.`,
      );
    const checks = read.file.checks;
    if (!checks.some((c) => c.gate === "phase"))
      throw new Error(
        ".orca/checks.json has no phase check to gate phases on. Run /orca doctor.",
      );
    const { objective } = records;
    const cwd = objective.worktree;
    if (!fs.existsSync(cwd))
      throw new Error(
        `The objective worktree ${cwd} is missing; /obj open re-adds it`,
      );
    const branch = await pi.exec("git", ["symbolic-ref", "-q", "HEAD"], {
      cwd,
    });
    if (
      branch.code !== 0 ||
      branch.stdout.trim() !== `refs/heads/${objective.branch}`
    )
      throw new Error(
        `The objective worktree ${cwd} is not on ${objective.branch}`,
      );
    const isDirty = await dirty(pi, cwd);
    if (options.adHoc) {
      const residue = new Set(
        isDirty
          ? (records.plan?.phases ?? [])
              .filter((p) => p.state !== "done" && p.executor?.kind === "loop")
              .map((p) => p.id)
          : [],
      );
      const refusal = adHocRefusal(records, options.adHoc, residue);
      if (refusal)
        throw new Error(`The ad-hoc phase does not validate:\n${refusal}`);
    }
    const runOptions = loopOptions(
      ctx,
      repo,
      objective.slug,
      objective.branch,
      checks,
    );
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
    let adHoc: Phase | undefined;
    try {
      records = loadRecords(repo, key);
      refuse();
      await (this.deps.preflight ?? validateModels)(ctx, {
        options: runOptions,
      });
      const next = records.plan ? nextPhase(records.plan) : undefined;
      if (
        !options.adHoc &&
        next?.state === "pending" &&
        next.executor?.kind !== "loop" &&
        isDirty
      )
        throw new Error(
          `The objective worktree has uncommitted changes; commit or discard them before ${next.id} starts`,
        );
      if (options.adHoc) {
        if (isDirty && !records.plan?.phases.some((p) => p.state === "active"))
          throw new Error(
            "The objective worktree has uncommitted changes; commit or discard them before the ad-hoc phase starts",
          );
        adHoc = addAdHocPhase(repo, key, options.adHoc);
        records = loadRecords(repo, key);
      }
    } catch (error) {
      lock.release();
      throw error;
    }
    const plan = records.plan as InstalledPlan;
    const order = plan.phases.filter(
      (p) => p.state === "active" || p.state === "pending",
    );
    const cut = options.until
      ? order.findIndex((p) => p.id === options.until)
      : -1;
    const phases = (cut < 0 ? order : order.slice(0, cut + 1)).map((p) => p.id);
    journal(repo, key, "executor-started", { executor: LOOP, phases });

    let until = options.until;
    let stopping: StopMode | undefined;
    let current: string | undefined;
    let handle: WorkflowHandle<unknown> | undefined;
    let asking = false;
    let frame = 0;
    const status = (value: string | undefined) => {
      try {
        ctx.ui.setStatus("orca", value);
      } catch {
        /* observer only */
      }
    };
    const indicator = setInterval(() => {
      const latest = current ? latestAttempt(repo, key, current) : undefined;
      let stage: string | undefined;
      try {
        stage = latest
          ? (
              events(latest).findLast((e) => e.type === "stage")?.data as
                | { stage: string }
                | undefined
            )?.stage
          : undefined;
      } catch {
        /* observer only */
      }
      status(
        executorIndicator(
          {
            kind: "loop",
            waiting: asking,
            stopping: stopping !== undefined,
            ...(current ? { phase: current } : {}),
            total: plan.phases.length,
            ...(stage ? { stage } : {}),
          },
          frame++,
        ),
      );
    }, 250);
    indicator.unref?.();
    const agent = this.deps.agent ?? stageRunner(ctx);
    const done: string[] = [];

    /**
     * Runs final acceptance on the committed tip and settles what it finds:
     * a pass, or a failure the user accepted, is recorded; regressions
     * become a fix phase (`added`) for this loop to run before it verifies
     * again; anything else records nothing, so the next loop runs it again.
     */
    const finalAcceptance = async (): Promise<{
      reason: string;
      level?: NoticeLevel;
      added?: Phase;
    }> => {
      current = undefined;
      const changed = await changes(pi, cwd);
      if (changed.length)
        return {
          reason: `The objective worktree has uncommitted changes (${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ", …" : ""}): final acceptance checks only the committed tip and did not run. Commit or discard them, then /obj loop runs it`,
          level: "warning",
        };
      const latest = loadRecords(repo, key);
      const plan = latest.plan as InstalledPlan;
      const tip = (
        await pi.exec("git", ["rev-parse", "HEAD"], { cwd })
      ).stdout.trim();
      const after = lastDone(plan, journalEvents(repo, key));
      const directory = finalAttempt(repo, key, tip);
      const manifest =
        readManifest(directory) ??
        createAttempt(latest, repo, directory, runOptions, tip);
      handle = runAttempt(
        pi,
        ctx,
        manifest,
        finalWorkflow({
          repo,
          key,
          manifest,
          agent,
          checks,
          after: after.id,
          asking: (value) => {
            asking = value;
          },
        }),
      );
      const result = (await handle.wait()) as WorkflowResult<
        Static<typeof finalResultSchema>
      >;
      await handle.drain();
      handle = undefined;
      if (result.status === "aborted")
        return {
          reason:
            "Stopped during final acceptance; the next /obj loop runs it again",
        };
      if (result.status !== "completed")
        return {
          reason: `Final acceptance stopped: ${result.error}. Nothing is recorded; the next /obj loop resumes it`,
          level: "error",
        };
      // Concluded last: an attempt interrupted before this is settled again.
      const conclude = (outcome: string) =>
        event(directory, "final-concluded", { outcome });
      const { checks: results, assessment, ruling } = result.value;
      const failure = verifyFailure(
        results,
        assessment,
        acceptedFinally(latest),
        latest.objective.requirements,
      );
      const why = failureLine(failure);
      const passed = (reason: string) => {
        settleFinalAcceptance(repo, key, tip, true);
        // Passing restores a deliverable lowered only by what it re-checks.
        const state = restoreDeliverable(repo, key, tip).deliverable.state;
        conclude("passed");
        objNotice(
          pi,
          `Final acceptance passed · ${objective.branch} is ${state}`,
          "success",
        );
        return { reason };
      };
      if (!why)
        return passed("Every phase is done and final acceptance passed");
      const kind = ruling?.kind ?? "fix";
      if (kind === "fix") {
        const fields = fixPhase(
          plan,
          after.id,
          results.filter((c) => failure.regressions.includes(c.id)),
          finalCommands(manifest.options, plan),
          assessment.blockers,
        );
        const refusal = adHocRefusal(
          loadRecords(repo, key),
          fields,
          new Set(),
          "verify",
        );
        if (refusal) {
          conclude("refused");
          return {
            reason: `Final acceptance failed: ${why}. Its fix phase does not validate, and nothing is recorded:\n${refusal}`,
            level: "warning",
          };
        }
        const added = addAdHocPhase(repo, key, fields, "verify");
        conclude("fix");
        objNotice(
          pi,
          `Final acceptance failed · ${objective.branch}\n${why}\nFix phase ${added.id} added: ${added.title}`,
          "warning",
        );
        return {
          added,
          reason: `Final acceptance failed: ${why}. Fix phase ${added.id} is pending; /obj loop runs it, then final acceptance again`,
          level: "warning",
        };
      }
      if (kind === "discuss") {
        conclude("discuss");
        return {
          reason: `Final acceptance failed: ${why}. ${ruling?.decision} is open: discuss it, then /obj plan what it asks for; /obj loop runs final acceptance again`,
          level: "warning",
        };
      }
      if (kind === "stop") {
        conclude("stopped");
        return {
          reason: `Final acceptance failed: ${why}. Nothing is recorded; the next /obj loop runs it again`,
          level: "warning",
        };
      }
      // Accepted with only gaps left, the user judges the outcome delivered.
      if (!failure.regressions.length)
        return passed(
          `Every phase is done; final acceptance was accepted as delivered with ${why}`,
        );
      const report = loadReport(repo, key);
      saveReport(repo, key, {
        ...report,
        deliverable: degrade(report.deliverable, {
          state: "unverified",
          phase: after.id,
          commit: tip,
          why: `final acceptance failed: ${why}`,
          // A later final acceptance checks all of it again.
          restorable: true,
        }),
      });
      settleFinalAcceptance(repo, key, tip, false);
      conclude("accepted");
      objNotice(
        pi,
        `Final acceptance failed · ${objective.branch}\n${why}\nAccepted as it is: the deliverable is unverified`,
        "warning",
      );
      return {
        reason: `Every phase is done; final acceptance failed and was accepted as it is: ${why}`,
      };
    };

    const body = async (): Promise<LoopOutcome> => {
      let reason = "Stopped";
      let level: NoticeLevel = "info";
      try {
        for (;;) {
          if (stopping) {
            reason = `Stopped${current ? ` after ${current}` : ""}`;
            break;
          }
          records = loadRecords(repo, key);
          const plan = records.plan as InstalledPlan;
          const phase = nextPhase(plan);
          if (!phase) {
            if (!records.verification.pending) {
              reason =
                blockedStop(plan, records.decisions) ?? "Every phase is done";
              break;
            }
            const final = await finalAcceptance();
            // Its fix phase runs in this pass, and acceptance again after it.
            if (final.added && !stopping) {
              phases.push(final.added.id);
              continue;
            }
            reason = final.reason;
            level = final.level ?? "info";
            break;
          }
          current = phase.id;
          if (phase.state === "pending") {
            if (phase.executor?.kind !== "loop" && (await dirty(pi, cwd))) {
              reason = `The objective worktree has uncommitted changes; ${phase.id} did not start`;
              level = "warning";
              break;
            }
            updatePhase(repo, key, phase.id, {
              state: "active",
              executor: LOOP,
            });
          }
          const latest = latestAttempt(repo, key, phase.id);
          const manifest =
            phase.state === "active" && latest && readManifest(latest)
              ? (readManifest(latest) as Manifest)
              : createAttempt(
                  records,
                  repo,
                  path.join(
                    loopDir(repo, key),
                    phase.id,
                    String((attemptsOf(repo, key, phase.id).at(-1) ?? 0) + 1),
                  ),
                  runOptions,
                  (
                    await pi.exec("git", ["rev-parse", "HEAD"], { cwd })
                  ).stdout.trim(),
                );
          handle = runAttempt(
            pi,
            ctx,
            manifest,
            phaseWorkflow({
              repo,
              key,
              phase: phase.id,
              manifest,
              agent,
              checks,
              asking: (value) => {
                asking = value;
              },
            }),
          );
          const result = (await handle.wait()) as WorkflowResult<PhaseResult>;
          await handle.drain();
          handle = undefined;
          if (result.status === "aborted") {
            reason = `Stopped now; ${phase.id} stays active and the next /obj loop resumes it`;
            break;
          }
          if (result.status === "failed") {
            reason = `${phase.id} stopped: ${result.error}. It stays active; /obj loop resumes it`;
            level = "error";
            break;
          }
          const value = result.value;
          if (value.status === "blocked") {
            const after = updatePhase(repo, key, phase.id, {
              state: "blocked",
              blockedOn: value.decision,
            });
            this.report(repo, key, after, manifest.directory);
            const question = loadDecisions(repo, key).find(
              (d) => d.id === value.decision,
            )?.question;
            reason = `${phase.id} is blocked on ${value.decision}; discuss it, then /obj plan and /obj loop`;
            level = "warning";
            objNotice(
              pi,
              objectiveLines.phaseBlocked(phase, value.decision, question),
              "warning",
            );
            break;
          }
          const after = updatePhase(repo, key, phase.id, {
            state: "done",
            commit: value.commit,
          });
          this.report(repo, key, after, manifest.directory);
          done.push(phase.id);
          objNotice(
            pi,
            objectiveLines.phaseDone(phase, value.commit),
            "success",
          );
          if (until === phase.id || stopping === "after") {
            const stopped = `Stopped after ${phase.id}${until === phase.id ? " (--until)" : ""}`;
            if (loadRecords(repo, key).verification.pending) {
              const final = await finalAcceptance();
              reason = final.added
                ? `${stopped}. ${final.reason}`
                : final.reason;
              level = final.level ?? "info";
            } else reason = stopped;
            break;
          }
        }
      } catch (error) {
        reason = errorMessage(error);
        level = "error";
      } finally {
        clearInterval(indicator);
        status(undefined);
        try {
          journal(repo, key, "executor-stopped", {
            executor: LOOP,
            reason: clip(reason || "Stopped"),
          });
        } finally {
          lock.release();
          this.active.delete(key);
        }
      }
      const outcome = { reason, done, level };
      try {
        objNotice(pi, `Loop stopped · ${objective.title}\n${reason}`, level);
        this.deps.onEnd?.(ctx, repo, key, outcome);
      } catch {
        /* observer only */
      }
      return outcome;
    };
    const active: ActiveLoop = {
      key,
      title: objective.title,
      phases,
      ...(adHoc ? { adHoc } : {}),
      current: () => current,
      stopping: () => stopping,
      waiting: () => asking,
      stop: (mode, phase) => {
        if (mode === "after" && phase !== undefined && phase !== current) {
          until = phase;
          return;
        }
        stopping = mode === "now" ? "now" : (stopping ?? "after");
        if (mode === "now") handle?.kill();
      },
      done: Promise.resolve().then(body),
    };
    this.active.set(key, active);
    return active;
  }

  /**
   * Writes `phase`'s report line, and lowers the deliverable when it was
   * committed anyway, or, until a final acceptance passes, with a check the
   * user accepted red for the phase.
   */
  private report(
    repo: Repository,
    key: string,
    phase: Phase,
    directory: string,
  ): void {
    const report = loadReport(repo, key);
    const entry = phaseReport(
      phase,
      loadDecisions(repo, key),
      directory,
      LOOP,
      undefined,
      loadBaseline(repo, key),
    );
    const anyway = phase.commit
      ? committedAnyway(directory, phase.id)
      : undefined;
    const carried = phase.commit
      ? entry.checks.filter((c) => c.accepted).map((c) => c.id)
      : [];
    const lowered = {
      state: "unverified" as const,
      phase: phase.id,
      ...(phase.commit ? { commit: phase.commit } : {}),
    };
    saveReport(repo, key, {
      ...recordPhase(report, entry),
      deliverable: anyway
        ? degrade(report.deliverable, {
            ...lowered,
            why: `committed anyway at round ${anyway.round} (${anyway.kind})`,
          })
        : carried.length
          ? degrade(report.deliverable, {
              ...lowered,
              why: `committed with ${carried.map((id) => `check ${id}`).join(", ")} red, accepted for the phase`,
              restorable: true,
            })
          : report.deliverable,
    });
  }

  /** Stops every loop now and waits for them: the session is ending. */
  async stopAll(): Promise<void> {
    const loops = [...this.active.values()];
    for (const loop of loops) loop.stop("now");
    await Promise.all(loops.map((loop) => loop.done.catch(() => undefined)));
  }
}

/** Asks how to stop `loop`: after its current phase commits, or now. */
export async function askStopMode(
  ctx: ExtensionContext,
  loop: Pick<ActiveLoop, "current">,
): Promise<StopMode | undefined> {
  const phase = loop.current() ?? "the current phase";
  const after = `After ${phase}`;
  const now = "Now";
  const choice = await pick(ctx, {
    title: "Stop the loop?",
    choices: [
      { label: after, description: `${phase} commits, then the loop stops` },
      {
        label: now,
        description: `stops at the next checkpoint; ${phase} stays active and the next /obj loop resumes it`,
      },
    ],
  });
  return choice === after ? "after" : choice === now ? "now" : undefined;
}

/** What `/obj stop` says when no loop runs here for the objective. */
export function notRunning(plan: InstalledPlan | undefined): string {
  const active = plan?.phases.find((p) => p.state === "active");
  if (active?.executor?.kind === "loop")
    return `No loop runs in this session; ${active.id} was interrupted and the next /obj loop resumes it.`;
  if (active) return `${active.id} is active under another executor.`;
  return "No loop is running for this objective.";
}
