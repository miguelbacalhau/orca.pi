import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { implementAgent } from "../../agents/implement.ts";
import {
  acquireOwnership,
  type CheckEvidence,
  type Exec,
  ManualRecovery,
  type Ownership,
  OwnershipUnavailable,
  probeOwnership,
  shellWord,
} from "../../core/execution/api.ts";
import { errorMessage, type NoticeLevel } from "../../core/notice/api.ts";
import { checkInputs } from "../../core/provision/api.ts";
import { sumUsage } from "../../core/subagents/api.ts";
import {
  defineWorkflow,
  readJournal,
  runWorkflow,
  type WorkflowContext,
  type WorkflowDefinition,
  type WorkflowHandle,
  type WorkflowResult,
} from "../../core/workflow/api.ts";
import {
  integrationGit,
  moveWork,
  type SavedWork,
  saveWork,
  stagedRef,
} from "../../core/worktree/api.ts";
import { logRoot } from "../../session/agents/api.ts";
import { type Awake, awake, restful } from "./awake.ts";
import { checksAwaited } from "./check-slot.ts";
import { type RepoCheck, readChecks, toCommand } from "./checks.ts";
import { concreteChoice, resolveModels, type StageChoices } from "./config.ts";
import {
  type AcceptedCheck,
  acceptedCheckSchema,
  assertVersion,
  type Command,
  changeSchema,
  type Decline,
  declineSchema,
  type Finding,
  IncompatibleRecord,
  optionsSchema,
  type RunOptions,
  repairSchema,
  type Spec,
  type Stage,
  stages,
  VERSION,
  validate,
  verificationSchema,
} from "./contracts.ts";
import {
  type Choice,
  type DecisionOption,
  Decisions,
  type Made,
} from "./decisions.ts";
import {
  commandIdentity,
  commandLine,
  commandRun,
  droppedBy,
} from "./documents.ts";
import {
  type BuilderReport,
  type InspectionContext,
  inspectionFiles,
  inspectionPrompt,
  type OpenFinding,
} from "./inspection.ts";
import { objectiveLines, objNotice, objNoticed, objShown } from "./notice.ts";
import {
  type AdHocPhase,
  addPhase,
  atTip,
  type BaselineEntry,
  citedSpikes,
  copyId,
  countedAcceptance,
  type Decision,
  type DesignPoint,
  degrade,
  droppedOrigin,
  type Ended,
  type EndedCheck,
  type Executor,
  type FinalFindings,
  holdsNow,
  type InstalledPlan,
  inForce,
  intentDigest,
  intermittentLine,
  isEnded,
  isPhaseRuling,
  isVerifyRuling,
  keptPhases,
  nextPhaseId,
  notRunLine,
  type OpenKind,
  type Phase,
  type ReportPhase,
  type Run,
  ranOf,
  recordPhase,
  retiredOf,
  runOf,
  type SpikeReference,
  settlesNothing,
  staleDesign,
  staleDesignLine,
  transitionPhase,
} from "./objective.ts";
import { assertHeld, executorRefusal, passRefusal } from "./objective-owner.ts";
import { type Base, currentBase, readAtTip } from "./objective-session.ts";
import {
  objectiveBrief,
  objectiveSpec,
  phaseItem,
  verificationSpec,
} from "./objective-spec.ts";
import {
  addAdHocPhase,
  addBaseline,
  executorLock,
  journal,
  journalEvents,
  loadBaseline,
  loadDecisions,
  loadPlan,
  loadRecords,
  loadReport,
  type ObjectiveRecords,
  objectiveDir,
  planningLock,
  planSeen,
  readableRecords,
  recordFinalFailure,
  recordWhere,
  renderDocuments,
  restoreDeliverable,
  saveDecision,
  saveReport,
  settleFinalAcceptance,
  updatePhase,
  withRecords,
} from "./objective-store.ts";
import {
  DOUBTFUL_WAITS,
  OUTAGE_WAITS,
  type Outage,
  outageOf,
  outagePause,
  type Pause,
  pause,
} from "./outage.ts";
import {
  type BuildEnd,
  clip,
  decidedLine,
  decidedNow,
  endClosed,
  endMessage,
  endOf,
  leftLine,
  outdatedLine,
  passedOver,
  phaseOf,
} from "./outcome.ts";
import {
  type ReviewPolicy,
  type Ruling,
  reviewAndCommit,
  STALL_CAP,
  type StageQuestion,
  type StopPoint,
  settleStage,
} from "./pipeline.ts";
import { sayRefusals, validatePlan } from "./plan-validation.ts";
import {
  agentCheck,
  type CheckResult,
  decidedSection,
  phaseImplementPrompt,
  redAtBase,
  type SpikeFakes,
  type StageAnswer,
  stageStatus,
} from "./prompts.ts";
import {
  type Candidate,
  InspectorChanged,
  type OrcaHost,
  partialChanged,
  Runtime,
  validateModels,
} from "./runtime.ts";
import { attemptSessions, recordedAgents } from "./sessions.ts";
import {
  type Aside,
  asideOf,
  ignoredBefore,
  returnedTo,
  setAside,
  takeUp,
  workSoFar,
} from "./set-aside.ts";
import { AgentOutage, type StageRunner, stageRunner } from "./stage-runner.ts";
import { type Build, executorIndicator, phaseActivity } from "./status.ts";
import {
  atomicText,
  briefDigest,
  digest,
  event,
  events,
  lockPresent,
  type Manifest,
  manifestSchema,
  type Repository,
  readJson,
  writeJson,
} from "./store.ts";

/**
 * The loop executor: an objective's pending phases, one after another in
 * file order, inside the objective worktree, one commit per phase on
 * `feature/<slug>`. The phase starts directly at implementation
 * and advances through checks, review, repair and commit,
 * with its stop points decided (`decisions.ts`), and each attempt is a checkpointed
 * workflow under `loop/P<n>/<attempt>/`, so an interrupted phase resumes from
 * its last completed step.
 */

/** The loop's executor record on a phase. */
export const LOOP: Executor = { kind: "loop" };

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
      "`done`: the work asked for is in the tree. `needs_input`: a decision that you cannot make stands in the way; `questions` holds it. `infeasible`: the phase cannot be built as planned; the summary says exactly why.",
  },
);
const questionsSchema = Type.Array(text, {
  description:
    "What has to be decided before you can go on, each answerable on its own; empty unless the status is `needs_input`.",
});
const { blockers: _blockers, ...changeFields } = changeSchema.properties;
/**
 * What a phase's implementer answers, every turn: a change, a status in
 * place of blockers (questions to be decided, or a phase that cannot be
 * built), behavior-changing readings, and the findings the turn declined.
 * It is the one schema of the implementer's session, which a harness may
 * fix when the session starts: the implement turn and its answer turns are
 * handed no finding and return no decline.
 */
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
type Reading = Static<typeof readingsSchema>[number];
type LoopChange = Omit<
  Static<typeof loopRepairSchema>,
  "status" | "questions" | "declines"
> &
  Partial<Pick<Static<typeof loopRepairSchema>, "status" | "questions">>;
const SMALLER_SCOPE =
  "Ambiguity the code does not settle resolves to the narrower reading that still meets every requirement; never drop a requirement. List in `readings` each such reading that changes behavior a user could notice: it is recorded as a decision the user can overturn.";
/** Thrown inside a phase when a ruling blocked it on open decision `decision`. */
export class PhaseBlocked extends Error {
  constructor(readonly decision: string) {
    super(`Blocked on ${decision}`);
    this.name = "PhaseBlocked";
  }
}

/** `/obj start [--until P<n>] [instructions]`'s words. */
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
 * else the first pending phase in file order whose dependencies are done,
 * whatever else is blocked, and none past `until`.
 */
export function nextPhase(
  plan: Pick<InstalledPlan, "phases">,
  until?: string,
): Phase | undefined {
  const active = plan.phases.find(
    (p) => p.state === "active" && p.executor?.kind === "loop",
  );
  if (active) return active;
  const done = new Set(
    plan.phases.filter((p) => p.state === "done").map((p) => p.id),
  );
  const last = plan.phases.findIndex((p) => p.id === until);
  return plan.phases
    .slice(0, last < 0 ? undefined : last + 1)
    .find(
      (p) =>
        p.state === "pending" && p.dependencies.every((id) => done.has(id)),
    );
}
/** The phases of `plan` as a build comes to them: the one in progress first, whatever is before it. */
const inOrder = ({ phases }: Pick<InstalledPlan, "phases">): Phase[] => [
  ...phases.filter((p) => p.state === "active"),
  ...phases.filter((p) => p.state !== "active"),
];
/**
 * Which of `limits` a build of `plan` comes to first, after which it stops: one
 * that is no phase of it, and is refused, only where they name no other.
 */
export function firstLimit(
  plan: Pick<InstalledPlan, "phases"> | undefined,
  limits: readonly string[],
): string | undefined {
  const first = plan && inOrder(plan).find((p) => limits.includes(p.id));
  return first?.id ?? limits[0];
}
/** The phases a build of `plan` is to run, in order, up to `until`: none that waits for a blocked one. */
function covered(plan: InstalledPlan, until: string | undefined): string[] {
  const order = inOrder(plan).filter(
    (p) => p.state === "active" || p.state === "pending",
  );
  const cut = until ? order.findIndex((p) => p.id === until) : -1;
  const waiting = new Set(
    plan.phases.flatMap((p) =>
      p.state === "blocked" ? waitingFor(plan, p.id) : [],
    ),
  );
  return (cut < 0 ? order : order.slice(0, cut + 1))
    .map((p) => p.id)
    .filter((id) => !waiting.has(id));
}
/** The pending phases that wait for phase `id`, directly or through others. */
export function waitingFor(
  plan: Pick<InstalledPlan, "phases">,
  id: string,
): string[] {
  const held = new Set([id]);
  const waiting: string[] = [];
  // A dependency is always on an earlier phase.
  for (const p of plan.phases)
    if (p.state === "pending" && p.dependencies.some((d) => held.has(d))) {
      held.add(p.id);
      waiting.push(p.id);
    }
  return waiting;
}

/**
 * Why a build goes on only by a new plan. `/obj start`, which the message
 * names, makes one then.
 */
export class NeedsPlan extends Error {
  constructor(readonly why: string) {
    super(`${why}. /obj start plans it again`);
    this.name = "NeedsPlan";
  }
}

/** The blocked phases of `plan`: those whose decision is settled, or the others. */
const blockedOn = (
  plan: Pick<InstalledPlan, "phases">,
  decisions: readonly Decision[],
  settled: boolean,
): Phase[] =>
  plan.phases.filter(
    (p) =>
      p.state === "blocked" &&
      decisions.some((d) => d.id === p.blockedOn && d.state === "decided") ===
        settled,
  );
/**
 * What is said of the phases that were set aside, or undefined when none is:
 * the decision each waits on, which says why, the phases that wait for it, and
 * what goes on with it.
 */
export function blockedStop(
  plan: Pick<InstalledPlan, "phases">,
  decisions: readonly Decision[],
  /** The plan is not installed: once that is decided, it is made anew. */
  proposed = false,
): string | undefined {
  const blocked = plan.phases.filter((p) => p.state === "blocked");
  if (!blocked.length) return undefined;
  const open = blockedOn(plan, decisions, false).map((p) => p.blockedOn);
  const goesOn = proposed
    ? "/obj start plans again"
    : `/obj start goes on with ${blocked.map((p) => p.id).join(", ")}`;
  return [
    ...blocked.map((p) => {
      const waiting = waitingFor(plan, p.id);
      const why = decisions.find((d) => d.id === p.blockedOn)?.question;
      return `${p.id} is blocked on ${p.blockedOn}${waiting.length ? `, and ${waiting.join(", ")} ${waiting.length === 1 ? "waits" : "wait"} for it` : ""}${why ? `: ${why}` : ""}`;
    }),
    open.length
      ? `Decide ${[...new Set(open)].join(", ")} in the discussion, then ${goesOn}`
      : `What was open is settled: ${goesOn}`,
  ].join("\n");
}

const APPROVAL_CHANGED =
  "The objective changed after the build was approved, so nothing was built. Check /obj status, then /obj start";
const RETRY_CHANGED =
  "The blocked phase's contract changed or cannot be proven";
export const NO_PLAN =
  "No plan is installed: /obj start alone plans the objective first";
/** Why a build goes no further than the phase in progress, or is not begun. */
export const WANTED =
  "The change that was wanted in the plan is not planned yet";
const NO_OUTCOME =
  "The objective has no outcome: write it in the discussion before building";
/**
 * Why the next phase does not start, or undefined: it is pending and a
 * design point it cites changed or was removed since it was planned. It was
 * written, reviewed and approved for the design as it read then; replanning
 * rewrites it for the spec as it is.
 */
export function staleStop(
  plan: InstalledPlan,
  design: readonly DesignPoint[],
  until?: string,
): NeedsPlan | undefined {
  const next = nextPhase(plan, until);
  const stale = staleDesign(plan, design).find((s) => s.phase === next?.id);
  return stale
    ? new NeedsPlan(
        `${staleDesignLine(stale)}: the phase was planned for the design as it read then, so it does not start`,
      )
    : undefined;
}

/**
 * Why the next phase does not start, or undefined: it is pending and has a copy
 * of a command that only a dropped phase asks for now. The plan was good while
 * the repository had that check too (`droppedOrigin`). One that is in progress
 * goes on under the contract that its attempt froze.
 */
export function copyStop(
  plan: InstalledPlan,
  checks: readonly Command[],
  until?: string,
): NeedsPlan | undefined {
  const next = nextPhase(plan, until);
  if (next?.state !== "pending") return undefined;
  for (const c of next.acceptance) {
    const from = droppedOrigin(plan, next, c, checks);
    if (from)
      return new NeedsPlan(
        `${next.id} still has to pass ${c.id}, its copy of a check of ${from.id}, which was ${droppedBy(from)}, and .orca/checks.json does not have that check any more`,
      );
  }
  return undefined;
}

/**
 * Why the loop cannot start on these records, or undefined: an archived
 * objective, no installed plan, a phase another executor holds, an open
 * decision no phase was blocked on, a blocked phase whose decision is settled
 * and that is not retried as it is, nothing left but phases that are blocked or
 * wait for one (`blockedStop`), a next phase whose design changed since it was
 * planned (`staleStop`), an `until` that names no phase still to build, or
 * nothing to run. It is a `NeedsPlan` where only a new plan helps. `adHoc`:
 * an ad-hoc phase is about to be added, so there is something to run.
 */
export function loopRefusal(
  records: Pick<ObjectiveRecords, "objective" | "decisions" | "plan">,
  options: { until?: string; adHoc?: boolean; finalPending?: boolean } = {},
): Error | undefined {
  const { objective, decisions, plan } = records;
  if (objective.archive)
    return new Error(`Objective ${objective.title} is archived`);
  if (!plan) return new Error(NO_PLAN);
  // Every stage is held to the outcome; nothing stands in for one.
  if (!objective.outcome.trim()) return new Error(NO_OUTCOME);
  const held = new Set(
    plan.phases.flatMap((p) =>
      p.state === "blocked" && p.blockedOn ? [p.blockedOn] : [],
    ),
  );
  // One that was cut off as it was set aside is active still, and is to go on
  // to where it waits.
  const active = plan.phases.find((p) => p.state === "active");
  const open = decisions.filter((d) => {
    if (d.state !== "open" || held.has(d.id)) return false;
    if (
      active &&
      d.source.startsWith(`${active.id} `) &&
      (isRuling(d) || d.source === infeasibleSource(active.id))
    )
      return false;
    const scope = /^P[0-9]+(?= |$)/.exec(d.source)?.[0];
    return (
      !scope ||
      !plan.phases.some((p) => p.id === scope && p.state === "done") ||
      plan.phases.some((p) => p.state !== "done" && p.decisions.includes(d.id))
    );
  });
  if (open.length)
    return new Error(
      `${open.length === 1 ? "Decision" : "Decisions"} ${open.map((d) => d.id).join(", ")} ${open.length === 1 ? "is" : "are"} open: decide or defer ${open.length === 1 ? "it" : "them"} before building`,
    );
  const next = nextPhase(plan, options.until);
  if (!options.adHoc && next?.state !== "active") {
    const settled = blockedOn(plan, decisions, true);
    if (settled.length)
      return new NeedsPlan(
        `${settled.map((p) => `${p.id} is blocked on ${p.blockedOn}`).join(", ")}, which is decided`,
      );
    const stop = heldUp(plan, decisions, options.until);
    if (stop) return stop;
  }
  // A loop resumes an active phase before anything else, so an ad-hoc
  // phase would not be built alone, nor first.
  if (options.adHoc && active)
    return new Error(
      `${active.id} is being built: resume it with /obj start and let it finish before an ad-hoc phase`,
    );
  // An ad-hoc phase goes first, planned now; the stale one stops the loop
  // when its turn comes.
  const stale = options.adHoc
    ? undefined
    : staleStop(plan, objective.design, options.until);
  if (stale) return stale;
  const target = targetRefusal(plan.phases, options.until);
  if (target) return target;
  if (options.adHoc || next || options.finalPending) return undefined;
  return new Error("Every phase is done; nothing to run");
}

/** Why nothing of `plan` up to `until` can be built now, when all that is left there is blocked or waits for what is. */
function heldUp(
  plan: Pick<InstalledPlan, "phases">,
  decisions: readonly Decision[],
  until: string | undefined,
  proposed = false,
): Error | undefined {
  const stop = nextPhase(plan, until)
    ? undefined
    : blockedStop(plan, decisions, proposed);
  return stop === undefined ? undefined : new Error(stop);
}

/**
 * Why no build of `plan` can begin, or go up to `until`, or undefined: by the
 * rules a loop starts by (`loopRefusal`), for a plan that is not installed
 * yet, before anything is recorded for it.
 */
export function untilRefusal(
  plan: Pick<InstalledPlan, "phases">,
  decisions: readonly Decision[],
  until: string | undefined,
): Error | undefined {
  // In the loop's own order.
  return (
    heldUp(plan, decisions, until, true) ?? targetRefusal(plan.phases, until)
  );
}

/**
 * Why no build of `phases` can stop after `until`, or undefined: it names no
 * phase of them, or one that is not still to build.
 */
function targetRefusal(
  phases: readonly Pick<Phase, "id" | "state" | "blockedOn" | "dropped">[],
  until: string | undefined,
): Error | undefined {
  if (until === undefined) return undefined;
  const target = phases.find((p) => p.id === until);
  if (!target) return new Error(`No phase ${until} in the plan`);
  if (target.dropped)
    return new Error(`${target.id} was dropped by ${target.dropped}`);
  if (target.state === "done") return new Error(`${target.id} is already done`);
  if (target.state === "blocked")
    return new Error(`${target.id} is blocked on ${target.blockedOn}`);
  // What is in progress goes on before anything else.
  const active = phases.find((p) => p.state === "active");
  if (active && phases.indexOf(active) > phases.indexOf(target))
    return new Error(
      `${active.id} is in progress and comes after ${target.id}: /obj start --until ${active.id}, or without --until, goes on with it first`,
    );
  return undefined;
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
  /** The repository's, which a fix phase may have copies of. */
  checks: readonly Command[],
  source: "loop" | "verify" = "loop",
): string | undefined {
  const { plan: current } = records;
  if (!current) return "No plan is installed";
  let next: InstalledPlan;
  let id: string;
  try {
    const added = addPhase(current, fields, source, records.objective.design);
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
    designDigests: _d,
    ...draft
  } = next;
  const verdict = validatePlan(draft, {
    objective: records.objective,
    decisions: records.decisions,
    previous: current,
    residue,
    adHoc: id,
    checks,
  });
  return verdict.ok ? undefined : sayRefusals(verdict.refusals);
}

/** A decision's `source` when a ruling at `stop` of `phase` recorded it. */
export function rulingSource(phase: string, stop: StopPoint): string {
  return `${phase} round ${stop.round} (${stop.kind})`;
}
/** A behavior-changing reading's `source`. */
export function readingSource(phase: string): string {
  return `${phase} (smaller scope)`;
}
/** The `source` of the decision that answers a question of `stage`. */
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

/**
 * The failing checks a ruling may accept: all of them for the phase, and for the
 * whole objective those `atBase`, which the last repair said fail the same way
 * without the phase's change and the comparison with the base proved, with what
 * it said is red in each. `own` are those of the phase's acceptance that are no
 * check of the project's.
 */
export interface CheckOffer {
  failing: string[];
  atBase: Array<{ check: string; description: string }>;
  own?: string[];
}
const NO_CHECKS: CheckOffer = { failing: [], atBase: [] };
/** The round no repair follows: the review of its result would be one too many. */
const LAST_ROUND = STALL_CAP - 1;
const KINDS: Record<StopPoint["kind"], string> = {
  amendment: "the fix belongs in the plan",
  check: "a check fails again",
  stall: "the review rounds stalled",
  commit: "the commit was refused",
  empty: "the phase changed nothing",
  decline: "the repair declined a blocking finding",
};
/**
 * What can be ruled at `stop`: only what can be carried out from there. No
 * option passes over a commit hook, and a phase that changed nothing has
 * nothing to accept or commit. At the last round nothing is offered that leaves
 * something to repair, and where a repair changed no file over the same red
 * checks, nothing that sends one of them to repair again. Where only a check fails, carrying on commits the same
 * tree as committing anyway would, restorably. Where the repair declined a
 * critical or high finding, the options are that dispute's alone.
 */
export function rulingOptions(
  stop: StopPoint,
  { failing, atBase }: CheckOffer = NO_CHECKS,
): DecisionOption[] {
  const last = stop.round >= LAST_ROUND;
  const aside = {
    id: "aside",
    label: "Set the phase aside: it waits on an open decision",
  };
  if (stop.kind === "decline")
    return [
      {
        id: "fix",
        label: "Fix it: back to repair with your reason, and no more declined",
      },
      { id: "agree", label: "Agree with the repair: the finding is settled" },
      aside,
    ];
  const repair =
    last || stop.stuck
      ? []
      : [
          {
            id: "repair",
            label: stop.id.startsWith("commit-")
              ? "Go on: check and review the tree again"
              : "Repair: one more round",
          },
        ];
  if (stop.kind === "commit" || stop.kind === "empty")
    return [...repair, aside];
  const findings = stop.findings.map((f) => f.id);
  // Whether what is accepted leaves nothing that blocks, or a round to fix it.
  const passes = (checks: number) =>
    checks === failing.length
      ? !last || findings.length === 0
      : !last && !stop.stuck;
  return [
    ...repair,
    ...(findings.length && !last && !stop.stuck
      ? [
          {
            id: "decline",
            label: "Decline a finding: it is settled",
            needs: findings,
          },
        ]
      : []),
    ...(atBase.length && passes(atBase.length)
      ? [
          {
            id: "baseline",
            label: `Accept as red at the base, for the whole objective: ${atBase.map((b) => `${b.check} — ${b.description}`).join("; ")}`,
          },
        ]
      : []),
    ...(failing.length && passes(failing.length)
      ? [
          {
            id: "carry",
            label: `Carry on with ${failing.join(", ")} red, this phase only: unverified until final acceptance passes`,
          },
        ]
      : []),
    ...(stop.kind === "check"
      ? []
      : [
          {
            id: "commit",
            label:
              "Commit anyway, with what is open: the deliverable becomes unverified",
          },
        ]),
    aside,
  ];
}
/**
 * What is ruled at `stop` when the conversation does not. A project check that
 * went red with the phase is passed over by nobody: it may not even build. The
 * phase's own acceptance is red at the base by nature, so it is never taken for
 * a failure of the base's here.
 */
export function rulingFallback(
  stop: StopPoint,
  { failing, atBase, own = [] }: CheckOffer = NO_CHECKS,
): Choice {
  const offered = rulingOptions(stop, { failing, atBase });
  const [first] = offered;
  const choice = (option: string, reason: string): Choice => ({
    option,
    reason,
    behavior: false,
  });
  if (stop.kind === "decline")
    return stop.round >= LAST_ROUND
      ? choice(
          "agree",
          `no round is left to fix it, so it stays open. The repair's reason: ${stop.declined?.reason ?? "none"}`,
        )
      : choice("fix", "a disputed finding is fixed while there is a round");
  if (first.id === "repair")
    return choice("repair", "there is a round left to fix it");
  const known = new Set(atBase.map((b) => b.check));
  const has = (id: string) => offered.some((o) => o.id === id);
  if (failing.every((id) => known.has(id) || own.includes(id))) {
    if (has("commit"))
      return choice(
        "commit",
        "another round would not resolve what is open, or there is none",
      );
    if (has("baseline") && failing.every((id) => !own.includes(id)))
      return choice("baseline", "the base has the same failure");
    if (has("carry"))
      return choice(
        "carry",
        "no other check of the project went red with the phase",
      );
  }
  return choice("aside", "no other way on is safe without somebody's look");
}

const rulingAnswerSchema = Type.Union([
  Type.Object({ kind: Type.Literal("continue"), decision: text }),
  Type.Object({
    kind: Type.Literal("decline"),
    declines: Type.Array(declineSchema),
    open: Type.Optional(Type.Boolean()),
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
  Type.Object({ kind: Type.Literal("aside"), decision: text }),
]);
type RulingChoice = Ruling | { kind: "aside" };

/** What `made`, one of `rulingOptions`, rules at `stop`. */
export function rulingOf(
  stop: StopPoint,
  offer: CheckOffer,
  { option, finding, reason, by }: Omit<Made, "id">,
): RulingChoice {
  const [first] = stop.findings;
  switch (option) {
    case "repair":
      return { kind: "continue" };
    case "decline":
      return {
        kind: "decline",
        declines: [{ finding: finding ?? first.id, reason }],
      };
    case "agree":
      return {
        kind: "decline",
        declines: [{ finding: first.id, reason }],
        // Nobody judged the dispute.
        ...(by === "default" ? { open: true } : {}),
      };
    case "fix":
      return { kind: "fix", fixes: [{ finding: first.id, reason }] };
    case "baseline":
      return {
        kind: "accept",
        accepted: offer.atBase.map(({ check, description }) => ({
          check,
          scope: "objective" as const,
          description,
          reason,
        })),
      };
    case "carry":
      return {
        kind: "accept",
        accepted: offer.failing.map((check) => ({
          check,
          scope: "phase" as const,
          reason,
        })),
      };
    case "commit":
      return { kind: "commit" };
    default:
      return { kind: "aside" };
  }
}

/** The tree a build asks about, and the worktree that must still hold it. */
interface About {
  cwd: string;
  candidate: Candidate;
}
/** Throws once the build may not go on, or not on what it asks `about`. */
async function assertStands(
  runtime: Runtime,
  { holds }: Pick<PhaseRun, "holds">,
  said: string,
  about?: About,
): Promise<void> {
  if (about) await runtime.assertCandidate(about.cwd, about.candidate, said);
  runtime.wf.signal.throwIfAborted();
  holds();
}

/** Who asks. */
const asker = (stage: StageQuestion["stage"]) =>
  stage === "implement" ? "implementer" : "repair";
/** What a stage's question is answered with when the conversation does not. */
const NARROWER: Choice = {
  answer:
    "Take the narrower reading that still meets every requirement, and list it in `readings`.",
  reason: "it is the smaller scope",
  behavior: false,
};
const settledSchema = Type.Union([
  Type.Object({
    answers: Type.Array(
      Type.Object({ question: text, answer: text, decision: text }),
    ),
  }),
  Type.Object({ blocked: text }),
]);
/**
 * Saves a decision that a step raised, once: a restarted step finds it. One that
 * records an answer is known by that, whatever became of it since.
 */
function raise(
  repo: Repository,
  key: string,
  fields: Parameters<typeof saveDecision>[2],
): Decision {
  return (
    loadDecisions(repo, key).find((d) =>
      fields.answer !== undefined
        ? d.answer === fields.answer
        : d.source === fields.source &&
          d.question === fields.question &&
          d.state === fields.state &&
          d.decision === fields.decision,
    ) ?? saveDecision(repo, key, fields)
  );
}
/** The findings `ids` of a stop, as whoever reads it long after has to have them. */
const findingsOf = (stop: StopPoint, ids: readonly string[]): string =>
  ids
    .map((id) => {
      const found = stop.findings.find((f) => f.id === id);
      return found
        ? `${id} (${found.location}: ${clip(found.rationale, 120)})`
        : id;
    })
    .join(", ");
/** What a stop is about, for the user: its `reason` is for whoever decides. */
function askedAt(stop: StopPoint, failing: readonly string[]): string {
  const found = findingsOf(
    stop,
    stop.findings.map((f) => f.id),
  );
  const { round } = stop;
  const red = failing.length
    ? `${failing.length === 1 ? "The check" : "The checks"} ${failing.join(", ")} ${failing.length === 1 ? "is" : "are"} red${round ? ` after ${round} repair${round === 1 ? "" : "s"}` : ""}`
    : undefined;
  if (stop.kind === "check" && red) return red;
  if (stop.kind === "stall" && (found || red))
    return [found && `The review still found: ${found}`, red]
      .filter(Boolean)
      .join(". ");
  if (stop.kind === "decline" && stop.declined)
    return `The agent that builds it disputes ${found}: ${stop.declined.reason}`;
  return stop.reason.replace(/\.$/, "");
}
/**
 * Records what was `made` at a stop as a decision of Orca's own: a decided one
 * with its source (`P3 round 2 (stall)`), or, for a phase set aside, the open
 * decision it now waits on. One that is recorded already is returned as it is.
 */
export function recordRuling(
  repo: Repository,
  key: string,
  phase: string,
  stop: StopPoint,
  choice: RulingChoice,
  offer: CheckOffer,
  made: Made,
): Decision {
  const { id: answer, option, by, behavior, reason } = made;
  const options = rulingOptions(stop, offer);
  const asked = clip(askedAt(stop, offer.failing), 320);
  const about = {
    aside: "aside",
    repair: "round",
    baseline: "check",
    carry: "check",
    commit: offer.failing.length ? "check" : "finding",
  } as const;
  const fields = {
    source: rulingSource(phase, stop),
    options: options.map((o) => o.label),
    answer,
    why: clip(reason),
    own: {
      by,
      behavior,
      instead: options.filter((o) => o.id !== option).map((o) => o.label),
      about: about[option as keyof typeof about] ?? ("finding" as const),
    },
  };
  const named = (ids: readonly string[]) => findingsOf(stop, ids);
  if (choice.kind === "aside")
    return raise(repo, key, {
      ...fields,
      // The user is as free as with any open decision.
      options: [],
      question: `${phase} is blocked: ${asked}. How should it go on?`,
      state: "open",
    });
  const decision =
    choice.kind === "continue"
      ? options[0].label
      : choice.kind === "commit"
        ? `Commit anyway${stop.findings.length ? ` with ${named(stop.findings.map((f) => f.id))} open` : ""}; the deliverable is unverified`
        : choice.kind === "accept"
          ? choice.accepted.map(acceptance).join("; ")
          : choice.kind === "fix"
            ? `Fix ${named(choice.fixes.map((d) => d.finding))}`
            : `Decline ${named(choice.declines.map((d) => d.finding))}${choice.open ? ", which stays listed as open" : ""}`;
  return raise(repo, key, {
    ...fields,
    question: asked,
    state: "decided",
    decision,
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
  // The turn that ran last: the repair, the one after a rejected dispute, or
  // either's after it stopped to ask.
  const step = `${phase}/repair/round-${round}`;
  const last = events(directory)
    .filter((e) => e.type === "stage-completed")
    .map((e) => (e.data as { key: string }).key)
    .findLast((key) =>
      [step, `${step}-fix`].includes(key.replace(/\/answer-[0-9]+$/, "")),
    );
  if (!last) return new Map();
  try {
    const { summary } = JSON.parse(
      fs.readFileSync(
        path.join(directory, "plans", `${last.replaceAll("/", "-")}.json`),
        "utf8",
      ),
    ) as { summary?: unknown };
    return redAtBase(typeof summary === "string" ? summary : "");
  } catch {
    return new Map();
  }
}

/** How a turn names a decision of its own in place of a question: `D28`, `same as D28`, `replaces D28`. */
const NAMED = /^(same as |replaces )?(D[1-9][0-9]*)[.:]?$/i;
/** Whether `decision` is how the implementer of `phase` read the spec, and nobody changed it since. */
const readBy = (phase: string, { source, state, own }: Decision): boolean =>
  own?.by === "agent" &&
  own.replaced === undefined &&
  state === "decided" &&
  source === readingSource(phase);
/**
 * What `plan` cites. A decision among it binds other phases too, so the turn
 * that read the spec that way may not replace it.
 */
const citedBy = ({
  direction,
  constraints,
  phases,
}: InstalledPlan): string[] => [
  ...[...direction, ...constraints].flatMap((e) => e.cites),
  ...phases.flatMap((p) => p.decisions),
];
/**
 * Records behavior-changing readings as decided decisions, each once, and
 * returns the one that holds for each. A reading that names an earlier one of
 * the phase as its question takes the place of that, unless the user made it
 * theirs meanwhile, or the plan or the phase's own spec rests on it
 * (`bound`): then both are there, and both told. A step that is
 * replayed finds what it made by the decision it named (`own.replaced`).
 */
export function recordReadings(
  repo: Repository,
  key: string,
  phase: string,
  readings: readonly Reading[],
  bound: readonly string[] = [],
): { decision: Decision; replaces?: string }[] {
  const source = readingSource(phase);
  const record = (reading: Reading) => {
    const decisions = loadDecisions(repo, key);
    const told = (made: Decision, was?: Decision) => {
      const decision = holdsNow(decisions, made);
      const old = was ?? (decision === made ? undefined : made);
      return [{ decision, ...(old ? { replaces: old.id } : {}) }];
    };
    const asked = clip(reading.question);
    const decision = clip(reading.reading);
    const known = decisions.find(
      (d) => d.source === source && d.question === asked,
    );
    if (known) return told(known);
    const [, how, id] = NAMED.exec(reading.question.trim()) ?? [];
    let old = decisions.find((d) => d.id === id?.toUpperCase());
    if (old && (/same/i.test(how ?? "") || old.decision === decision))
      return [];
    while (old?.own?.replaced) {
      const next = decisions.find((d) => d.id === old?.own?.replaced);
      if (!next) break;
      if (!next.own || next.decision === decision) return told(next, old);
      old = next;
    }
    const question = old?.question ?? asked;
    const beside =
      old &&
      decisions
        .slice(decisions.indexOf(old) + 1)
        .find(
          (d) =>
            d.source === source &&
            d.question === question &&
            d.decision === decision,
        );
    const made =
      beside ??
      saveDecision(repo, key, {
        question,
        state: "decided",
        source,
        options: [],
        decision,
        ...(reading.why ? { why: clip(reading.why) } : {}),
        own: { by: "agent", behavior: true, instead: [] },
      });
    if (!old?.own || !readBy(phase, old) || bound.includes(old.id))
      return told(made);
    // A crash before this leaves both, and the step that is replayed ends it.
    saveDecision(repo, key, { ...old, own: { ...old.own, replaced: made.id } });
    return [{ decision: made, replaces: old.id }];
  };
  return withRecords(repo, key, () => readings.flatMap(record));
}
/**
 * The id of the notice that tells `decision`: that of what was made in the
 * attempt (`answer`), or for a reading, which nothing asked, one of its own.
 */
export const toldAs = (key: string, decision: Decision): string =>
  decision.answer ?? digest({ objective: key, told: decision.id });
/**
 * Says in the chat what a build decided, once (`objNoticed`), whole: a row
 * shows of it only that something was decided, until it is opened
 * (`phase-rows.ts`). A step that was cut off may have said it, or only saved
 * it, and a chat that never had its line gets it when the step is replayed.
 */
function tellDecision(
  { pi, ctx }: Pick<OrcaHost, "pi" | "ctx">,
  key: string,
  decision: Decision,
  level: NoticeLevel = "info",
  replaces?: string,
): void {
  const id = toldAs(key, decision);
  // One that the user changed since is theirs, and no news of the build's.
  if (!decision.own || objNoticed(ctx, id)) return;
  objNotice(pi, decidedLine(decision, Number.POSITIVE_INFINITY), level, id, {
    decision: decision.id,
    ...(replaces ? { replaces } : {}),
  });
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
/**
 * What the last attempt of `phase` left as it was set aside, or the last one
 * before attempt `before`. None from before `ASIDE_SINCE` did; one of a later
 * generation than that is read whatever this build's is, since it is over
 * and its `set-aside` event is all that is asked of it: the work on that ref
 * is the user's. One that Orca crashed on before the phase was active says
 * nothing: none of it ever ran.
 */
const ASIDE_SINCE = 7;
function lastAside(
  repo: Repository,
  key: string,
  phase: string,
  before = Number.POSITIVE_INFINITY,
): Aside | undefined {
  for (const n of attemptsOf(repo, key, phase).reverse()) {
    if (n >= before) continue;
    const directory = path.join(loopDir(repo, key), phase, String(n));
    if (!fs.existsSync(path.join(directory, "manifest.json"))) continue;
    if ((generationOf(directory) ?? 0) < ASIDE_SINCE) return undefined;
    const aside = asideOf(directory);
    if (aside || events(directory).length) return aside;
  }
  return undefined;
}
/**
 * The summaries of the turns the implementer of each done phase of `plan`
 * completed, the phases in the order they were finished and the turns in
 * theirs, from the phase's attempts on disk, whoever ran them: of an ad-hoc or a fix phase, of one that changed nothing, of one
 * repaired over several rounds. Every turn, since a later one, or a session
 * that took the phase over, need not repeat what an earlier one saw in the
 * running product. Of the last attempt that has any: an earlier one was set
 * aside. A phase whose attempts say nothing that reads has none.
 */
export function builderReports(
  repo: Repository,
  key: string,
  plan: InstalledPlan,
): BuilderReport[] {
  const said = (phase: string) => {
    for (const n of attemptsOf(repo, key, phase).reverse()) {
      const directory = path.join(loopDir(repo, key), phase, String(n));
      // By file: a turn that was cut off as it completed is journaled twice.
      const turns = new Map<
        string,
        { turn: string; summary: string; at: string }
      >();
      try {
        for (const e of events(directory)) {
          if (e.type !== "stage-completed") continue;
          const step = (e.data as { key: string }).key;
          // Only an implementer's turn is kept under `plans`.
          const file = path.join(
            directory,
            "plans",
            `${step.replaceAll("/", "-")}.json`,
          );
          if (!fs.existsSync(file)) continue;
          const { summary } = JSON.parse(fs.readFileSync(file, "utf8"));
          turns.delete(file);
          if (typeof summary === "string" && summary.trim())
            turns.set(file, {
              turn: step.startsWith(`${phase}/`)
                ? step.slice(phase.length + 1)
                : step,
              summary: summary.trim(),
              at: e.at,
            });
        }
      } catch {
        // Records that do not read say nothing, and an earlier attempt's
        // word is not theirs: the inspector looks itself.
        return [];
      }
      // An attempt that only went on, with no turn of its own, has the
      // work of the one before it.
      if (turns.size) return [...turns.values()];
    }
    return [];
  };
  // In the order the phases were finished, by when the last turn of each
  // completed: what a later one changed, an earlier one's record no longer
  // shows. The attempt's own journal says it, written with the turn.
  const last = (turns: readonly { at: string }[]) =>
    Date.parse(turns.at(-1)?.at ?? "") || 0;
  return keptPhases(plan)
    .flatMap((phase) => {
      const turns = phase.state === "done" ? said(phase.id) : [];
      return turns.length ? [{ phase, turns }] : [];
    })
    .sort((a, b) => last(a.turns) - last(b.turns))
    .map(({ phase, turns }) => ({
      phase: phase.id,
      title: phase.title,
      turns: turns.map(({ turn, summary }) => ({ turn, reported: summary })),
    }));
}
/** What the blocked phases of `plan` left as they were set aside. */
const asidesOf = (
  repo: Repository,
  key: string,
  plan: InstalledPlan | undefined,
): (Aside & { phase: string })[] =>
  (plan?.phases ?? []).flatMap((p) => {
    const aside = p.state === "blocked" && lastAside(repo, key, p.id);
    return aside ? [{ ...aside, phase: p.id }] : [];
  });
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

/** The newest final-acceptance directory of the loop, if any. */
export function latestFinal(repo: Repository, key: string): string | undefined {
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

/** Whether the attempt with the journal `history` waits for a decision. */
const decides = (history: ReturnType<typeof events>): boolean =>
  history.findLast(({ type }) =>
    ["workflow", "decision-asked", "decision-made"].includes(type),
  )?.type === "decision-asked";

/**
 * The build that runs on objective `key`, whichever Pi runs it, to be shown:
 * its phase, the phases of the plan and the stage, read from the records and
 * nowhere else. For up to 15 seconds after its Pi died it still counts as one;
 * what must know asks `runningBuild`.
 */
export function buildOf(repo: Repository, key: string): Build | undefined {
  const { verdict, beating } = probeOwnership(executorLock(repo, key));
  if (verdict !== "held") return undefined;
  const silent = beating ? {} : { silent: true };
  let phases: Phase[] = [];
  try {
    const waitsFor = checksAwaited(repo, key);
    const now = { ...silent, ...(waitsFor === undefined ? {} : { waitsFor }) };
    // All of them: the number is read beside the id of one.
    phases = loadPlan(repo, key)?.phases ?? [];
    // An archive holds the lock too, for a moment, with nothing to build.
    if (phases.length === 0) return undefined;
    const phase = phases.find((p) => p.state === "active")?.id;
    const attempt =
      phase === undefined
        ? latestFinal(repo, key)
        : latestAttempt(repo, key, phase);
    const history = attempt ? events(attempt) : [];
    const outage = outageOf(history);
    return {
      ...(phase === undefined ? {} : { phase }),
      total: phases.length,
      ...(attempt && phase !== undefined ? phaseActivity(history, phase) : {}),
      ...now,
      ...(outage ? { outage } : {}),
      ...(decides(history) ? { decides: true } : {}),
    };
  } catch {
    // What does not read is still being built.
    return { total: phases.length, ...silent };
  }
}

/**
 * The rows a phase's attempt can use: its implementer, whose session takes
 * the fix turns too, and its reviewer.
 */
export const PHASE_ROWS: readonly Stage[] = ["implement", "code-review"];
/** The rows final acceptance can use: its verifier, and the reviewer of its baseline comparisons. */
export const FINAL_ROWS: readonly Stage[] = ["verify", "code-review"];

/**
 * The run options one attempt freezes: the repository's checks and, for
 * each of `rows`, the harness, model and thinking level `/orca config`
 * resolves to now, made concrete. Only those rows are frozen: an attempt
 * holds no choice for a stage it never runs, so a row it does not need can
 * neither stop it nor stand in for another.
 */
export function loopOptions(
  ctx: ExtensionContext,
  repo: Repository,
  slug: string,
  base: string,
  checks: readonly RepoCheck[],
  rows: readonly Stage[],
): RunOptions {
  // With no row to freeze the settings are not read at all: the checks an
  // attempt would freeze never depend on a settings file being readable.
  const resolved = rows.length ? resolveModels(ctx, repo).models : undefined;
  const models = Object.fromEntries(
    stages
      .filter((stage) => rows.includes(stage))
      .map((stage) => [
        stage,
        concreteChoice(stage, (resolved as StageChoices)[stage]),
      ]),
  ) as RunOptions["models"];
  return {
    baseRef: base,
    slug,
    models,
    agentAttempts: 2,
    checks: checks.filter((c) => c.gate === "phase").map(toCommand),
    finalChecks: checks.filter((c) => c.gate === "final").map(toCommand),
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
  contract: Contract,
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
  // The contract is durable before the manifest it speaks for, and both are
  // of the one `records`: no attempt runs a brief of one spec under the
  // contract of another, and none exists without what it was started for.
  writeJson(path.join(directory, "contract.json"), {
    generation: GENERATION,
    ...contract,
  });
  writeJson(path.join(directory, "manifest.json"), manifest);
  return manifest;
}
/**
 * The manifest of an attempt that has ended, whose rows are neither run on
 * again nor compared: an earlier generation may have named them otherwise.
 */
const endedManifestSchema = Type.Object(
  {
    ...manifestSchema.properties,
    options: Type.Object(
      { ...optionsSchema.properties, models: Type.Unknown() },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
/**
 * The manifest saved in `directory`, for an attempt that must have frozen
 * exactly `rows`: a manifest holding other rows is refused here, before a
 * preflight that would skip the missing one and before any step runs.
 */
/**
 * An attempt's manifest, read with its journal against this build's
 * schemas: whoever resumes the attempt or compares against it reads both
 * here first, so one that cannot be read is refused before anything is
 * written.
 */
function readAttempt<T extends TSchema>(
  directory: string,
  schema: T,
): Static<T> {
  const file = path.join(directory, "manifest.json");
  // The brief inside carries a version of its own: named first, so it is
  // refused as another version and not as a corrupt manifest.
  try {
    assertVersion(JSON.parse(fs.readFileSync(file, "utf8")).brief, file);
  } catch (error) {
    if (error instanceof IncompatibleRecord) throw error;
  }
  const manifest = readJson(file, schema);
  events(directory);
  return manifest;
}
/** The generation of the attempt at `directory`, unless it began before there were any. */
function generationOf(directory: string): number | undefined {
  const contract = path.join(directory, "contract.json");
  return fs.existsSync(contract)
    ? JSON.parse(fs.readFileSync(contract, "utf8")).generation
    : undefined;
}
function readManifest(
  directory: string,
  rows: readonly Stage[],
): Manifest | undefined {
  const file = path.join(directory, "manifest.json");
  if (!fs.existsSync(file)) return;
  const generation = generationOf(directory);
  // Refused before the manifest meets this build's schema: an older one
  // would only read as corrupt.
  if (generation !== GENERATION)
    throw new Error(
      generation !== undefined && generation > GENERATION
        ? "This phase was started by a newer Orca, whose records this version cannot continue. Finish it with that version: update Orca, then run /obj start."
        : `This phase was started by an older Orca, whose records this version cannot continue. Finish it with the last version that can (commit ${LAST_BUILD[generation ?? 0] ?? LAST_BUILD[0]}), then come back to this one.`,
    );
  const manifest = readAttempt(directory, manifestSchema);
  const saved = stages.filter((stage) => manifest.options.models[stage]);
  const expected = stages.filter((stage) => rows.includes(stage));
  if (saved.join() !== expected.join())
    throw new Error(
      `Corrupt attempt ${manifest.id}: it froze the rows ${saved.join(", ") || "(none)"}, not ${expected.join(", ")}. Inspect ${file}.`,
    );
  return manifest;
}

const nullArgs = Type.Null();
/** Runs `definition` under `manifest`'s directory, resuming its last journal. */
function runAttempt(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  manifest: Manifest,
  resume: boolean,
  definition: WorkflowDefinition<typeof nullArgs, TSchema, OrcaHost>,
): WorkflowHandle<unknown> {
  const directory = manifest.directory;
  const previousJournal = events(directory)
    .filter((e) => e.type === "workflow")
    .map((e) => (e.data as { journalFile: string }).journalFile)
    .findLast(
      (file) =>
        fs.existsSync(file) &&
        readJournal(file).some((e) => e.type === "run_start"),
    );
  return runWorkflow(
    { cwd: ctx.cwd, host: { pi, ctx, resume } },
    definition,
    null,
    {
      cwd: manifest.repository,
      storageRoot: path.join(directory, "workflow"),
      previousJournal,
      onAllocated: (paths) => event(directory, "workflow", paths),
      onLineage: (lineage) => event(directory, "workflow-lineage", lineage),
    },
  );
}

const phaseResultSchema = Type.Union([
  Type.Object({ status: Type.Literal("done"), commit: Type.String() }),
  Type.Object({ status: Type.Literal("blocked"), decision: Type.String() }),
]);
type PhaseResult = Static<typeof phaseResultSchema>;

/** The base the attempt in `directory` froze, once it did. */
const frozenBase = (directory: string): Base | undefined =>
  events(directory).find((e) => e.type === "base")?.data as Base | undefined;
/** What a failure adds when there is no `base` to compare it with. */
const uncompared = (base: Base | undefined): string | undefined =>
  base && "none" in base
    ? `no baseline could be compared: ${base.none}`
    : undefined;
/** The base the attempt of `manifest` proves baselines against, asked of git once (`currentBase`). */
async function attemptBase(
  wf: WorkflowContext<OrcaHost>,
  repo: Repository,
  records: ObjectiveRecords,
  manifest: Manifest,
): Promise<Base> {
  const { directory, baseCommit: tip } = manifest;
  const frozen = frozenBase(directory);
  if (frozen) return frozen;
  const base = await currentBase(wf.exec, repo, records, tip);
  // A git that was stopped has not answered.
  wf.signal.throwIfAborted();
  event(directory, "base", base);
  return base;
}

/** The paths git says are changed or, unless left out, untracked in `cwd`, as it prints them. */
async function changes(
  exec: Exec,
  cwd: string,
  untracked = true,
): Promise<string[]> {
  const result = await exec.exec(
    "git",
    ["status", "--porcelain", `--untracked-files=${untracked ? "all" : "no"}`],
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
const named = (paths: readonly string[]): string =>
  `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", …" : ""}`;

/**
 * The commit the phase attempt `saved` left the branch at, when it cannot go
 * on from where it is now; undefined when it can, by what `reviewAndCommit`
 * recovers. It leaves the branch at the phase's own commit once that was made:
 * when that is not journaled yet, one of the reviewed tree right on the commit
 * it began at, unless that tree was refused. A commit that was taken back is
 * made again only while all of it is staged.
 */
async function movedFrom(
  exec: Exec,
  cwd: string,
  { directory, baseCommit }: Manifest,
): Promise<string | undefined> {
  const git = (...args: string[]) => exec.exec("git", args, { cwd });
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const last = events(directory).findLast(({ type }) =>
    ["review-accepted", "commit-refused", "committed"].includes(type),
  );
  if (last?.type === "committed") {
    const { commit, tree } = last.data as { commit: string; tree: string };
    const staged = async () =>
      (await git("diff", "--cached", "--quiet", tree)).code === 0 &&
      (await git("diff", "--quiet")).code === 0;
    return head === commit || (head === baseCommit && (await staged()))
      ? undefined
      : commit;
  }
  if (head === baseCommit) return undefined;
  const made = await git("show", "-s", "--format=%T %P", head);
  return last?.type === "review-accepted" &&
    made.stdout.trim() ===
      `${(last.data as { tree: string }).tree} ${baseCommit}`
    ? undefined
    : baseCommit;
}

/** Why nothing is built in the objective's worktree: it is not on its branch. */
async function branchStop(
  exec: Exec,
  { branch, worktree: cwd }: ObjectiveRecords["objective"],
): Promise<string | undefined> {
  const ref = await exec.exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd });
  return ref.code === 0 && ref.stdout.trim() === `refs/heads/${branch}`
    ? undefined
    : `The objective worktree ${cwd} is not on ${branch}: finish a rebase that is under way there, or check it out`;
}

/**
 * Why the build cannot go on in the objective's worktree as it is, or
 * undefined: with the phase `next`, whose attempt to resume is `saved`, or
 * with final acceptance when no phase is left. A start is refused with it, and
 * the loop stops on it when the worktree changed since.
 */
async function worktreeStop(
  exec: Exec,
  objective: ObjectiveRecords["objective"],
  next?: Phase | "ad-hoc",
  saved?: Manifest,
  /** What an earlier attempt of it left as it was set aside. */
  aside?: Aside,
  /** What the phases that are blocked left. */
  asides: readonly (Aside & { phase: string })[] = [],
): Promise<string | undefined> {
  const { branch, worktree: cwd } = objective;
  // First: what follows is of this branch, and so is what it says to do.
  const elsewhere = await branchStop(exec, objective);
  if (elsewhere) return elsewhere;
  if (!next) {
    const changed = await changes(exec, cwd);
    return changed.length
      ? `The objective worktree has uncommitted changes (${named(changed)}): final acceptance checks only the committed tip and did not run. Commit or discard them, then /obj start runs it`
      : undefined;
  }
  // One the loop had begun may have left work of its own, unless it was set
  // aside. That one may have files there that only its own work has git ignore:
  // `takeUp` looks at those once the work is back.
  if (
    next === "ad-hoc" ||
    (next.state === "pending" && (aside || next.executor?.kind !== "loop"))
  ) {
    const changed = await changes(exec, cwd, !aside);
    return changed.length
      ? `The objective worktree has uncommitted changes (${named(changed)}): commit or discard them before ${next === "ad-hoc" ? "the ad-hoc phase" : next.id} starts${await ignoredBefore(exec, cwd, asides)}`
      : undefined;
  }
  if (!saved) return undefined;
  const left = await movedFrom(exec, cwd, saved);
  if (left) {
    const kept = await dirty(exec, cwd);
    // Each command names the worktree: who reads this may be in another checkout.
    const git = `git -C ${shellWord(cwd)}`;
    return [
      `${next.id} cannot resume: ${branch} is no longer on ${left.slice(0, 7)}, where ${next.id} left it. It was rebased, merged, reset or committed to since. Nothing was changed${kept ? `, and the uncommitted work is still in ${cwd}` : ""}.`,
      "To go on, put the branch back:",
      ...(kept ? [`  ${git} stash -u`] : []),
      `  ${git} reset --hard ${left}`,
      ...(kept ? [`  ${git} stash pop --index`] : []),
      `Then run /obj start. What was committed since stays in git reflog; rebase or merge once ${next.id} is done`,
    ].join("\n");
  }
  // The turn that comes next is that of the writer that was cut off.
  const last = events(saved.directory).findLast(({ type }) =>
    ["partial-work", "stage", "stage-completed"].includes(type),
  );
  return last?.type === "partial-work"
    ? partialChanged(
        integrationGit(exec, cwd),
        cwd,
        (last.data as { identity: string }).identity,
      )
    : undefined;
}

/** What comes after a phase that stopped where a start goes on from. */
const RESUMES = "It stays active; /obj start resumes it";

/**
 * What comes after `phase` stopped on a failure, or was stopped at once: the next start resumes it,
 * unless the worktree as its attempt left it is one a start refuses, as when
 * an agent moved the branch. Then it says how to go on, as that start would.
 * It knows more than a start does: the branch was where the phase began when
 * this build took it up, so commits right on top of that are most likely its
 * agents' and hold its work. It then names the reset that keeps their changes,
 * for the user to choose, since only they can tell whose commits they are, and
 * leaves the other way to the start. That comes first and stays short: who is
 * not in the objective reads the beginning of it only.
 */
async function afterFailure(
  exec: Exec,
  objective: ObjectiveRecords["objective"],
  phase: Phase,
  manifest: Manifest,
): Promise<string> {
  const { branch, worktree: cwd } = objective;
  const { id } = phase;
  const base = manifest.baseCommit;
  try {
    const refused = await worktreeStop(
      exec,
      objective,
      { ...phase, state: "active" },
      manifest,
    );
    if (!refused) return RESUMES;
    if (
      (await branchStop(exec, objective)) ||
      !(await movedFrom(exec, cwd, manifest))
    )
      return refused;
    // A writer that was cut off left work that is recorded with the commit
    // it was on (`workDigest`). When that is the worktree as it is now, no
    // reset gives a start both that and the commit the phase began at. When
    // it is not, nobody knows what a reset leads to: the start's words stand.
    const left = events(manifest.directory).findLast(({ type }) =>
      ["partial-work", "stage", "stage-completed"].includes(type),
    );
    if (left?.type === "partial-work")
      return (left.data as { identity: string }).identity ===
        (await integrationGit(exec, cwd).workDigest(cwd))
        ? `${branch} moved while a writer of ${id} was cut off, and the work it left is recorded with the branch as it is now. /obj start refuses the branch as it is, and once it is put back it refuses that work as changed: ${id} cannot go on from here. Nothing was changed`
        : refused;
    // Once a candidate was frozen, the tree it was checked as is what goes
    // on: commits since are not its work, and keeping them changes it.
    if (
      events(manifest.directory).some(({ type }) => type === "candidate") ||
      (await movedFrom(exec, cwd, manifest)) !== base
    )
      return refused;
    const git = (...args: string[]) => exec.exec("git", args, { cwd });
    const onTop = await git("rev-list", "--count", `${base}..HEAD`);
    const merges = await git("rev-list", "--merges", `${base}..HEAD`);
    const count = Number(onTop.stdout.trim());
    const short = base.slice(0, 7);
    return (await git("merge-base", "--is-ancestor", base, "HEAD")).code ===
      0 &&
      onTop.code === 0 &&
      merges.code === 0 &&
      !merges.stdout.trim() &&
      count > 0
      ? // With its worktree: who reads this may be in another checkout.
        `${branch} is ${count === 1 ? "1 commit" : `${count} commits`} past ${short}, where ${id} began. If ${count === 1 ? "it is" : "they are"} an agent's work on ${id}, keep it: git -C ${shellWord(cwd)} reset --soft ${base}, then /obj start. If not, /obj start says how to put the branch back`
      : refused;
  } catch {
    return RESUMES;
  }
}

interface PhaseRun {
  repo: Repository;
  key: string;
  phase: string;
  manifest: Manifest;
  agent: StageRunner;
  pause?: Pause;
  checks: readonly RepoCheck[];
  decisions: Decisions;
  /** Throws once the executor's lock is not this build's, or the objective not this session's. */
  holds(): void;
}
/**
 * Build one phase under a checkpointed attempt. Preserve the staged candidate
 * across checks, review, decisions and commit recovery.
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
      const runtime = new Runtime(wf, manifest, run.agent, key, run.pause);
      const records = loadRecords(repo, key);
      const plan = records.plan;
      const phase = plan?.phases.find((p) => p.id === run.phase);
      if (!plan || !phase) throw new Error(`No phase ${run.phase} to build`);
      const id = phase.id;
      const cwd = records.objective.worktree;
      const parent = manifest.baseCommit;
      // The contract this attempt started with: a resume replays its steps
      // against exactly the inputs they were journaled with.
      const { spec, item, spikes } = attemptContract(manifest.directory);
      if (!item) throw new Error(`${id}'s attempt froze no item`);
      const base = await attemptBase(wf, repo, records, manifest);
      const proven = async (command: Command, result: CheckResult) =>
        "commit" in base &&
        runtime.matchesBase(
          repo,
          key,
          base.commit,
          command,
          result as import("../../core/execution/api.ts").CheckEvidence,
          id,
        );
      if (!runtime.stageFinished(`${id}/implement`))
        await runtime.provision(id, cwd, "reused");
      const tell = (decision: Decision) => tellDecision(wf.host, key, decision);
      // What a plan made since cites, or an attempt that an older Orca began was
      // given, binds others too: it is not the turn's to replace.
      const bound = [
        ...[...spec.direction, ...spec.constraints].flatMap((e) => e.briefIds),
        ...citedBy(plan),
      ];
      const read = (readings: readonly Reading[]) => {
        for (const { decision, replaces } of recordReadings(
          repo,
          key,
          id,
          readings,
          bound,
        ))
          tellDecision(wf.host, key, decision, "info", replaces);
      };
      const decided = () =>
        decidedSection(
          loadDecisions(repo, key)
            .filter((d) => readBy(id, d) && !bound.includes(d.id))
            .map((d) => `${d.id}: ${d.question} → ${d.decision}`),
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
            // First, so that nothing is offered, asked or taken from the
            // record about another tree: what the round checked and reviewed,
            // or what the repair or the refused commit after it left.
            const step = `${id}/ruling/${stop.id}`;
            const checked = `${id}/checks/round-${stop.round}`;
            const candidate = await runtime.candidate(
              ["commit", "decline"].includes(stop.kind) ? step : checked,
              cwd,
              parent,
            );
            const said = saidAtBase(manifest.directory, id, stop.round);
            const { checks, finalChecks } = manifest.options;
            const commandOf = (c: CheckResult) =>
              [...item.acceptance, ...checks].find((cmd) => cmd.id === c.id);
            // By what they run: a fix phase repeats a check under another id.
            const project = new Set(
              [...checks, ...finalChecks].map(commandRun),
            );
            for (const c of failing) {
              const command = commandOf(c);
              if (said.has(c.id) && (!command || !(await proven(command, c))))
                said.delete(c.id);
            }
            const offer: CheckOffer = {
              failing: failing.map((c) => c.id),
              atBase: failing.flatMap((c) =>
                said.has(c.id)
                  ? [{ check: c.id, description: said.get(c.id) as string }]
                  : [],
              ),
              own: failing.flatMap((c) => {
                const command = commandOf(c);
                return command && !project.has(commandRun(command))
                  ? [c.id]
                  : [];
              }),
            };
            const why = failing.length ? uncompared(base) : undefined;
            const made = await run.decisions.decide(
              {
                objective: key,
                phase: id,
                step,
                title: `${id} ${phase.title} · round ${stop.round}: ${KINDS[stop.kind]}`,
                evidence: {
                  reason: [
                    why ? `${stop.reason}; ${why}` : stop.reason,
                    ...(stop.stuck
                      ? [
                          "The last repair changed no file and the same checks are still red, so another repair round is not offered.",
                        ]
                      : []),
                  ].join("\n"),
                  checks: failing,
                  findings: stop.findings,
                },
                options: rulingOptions(stop, offer),
                tree: candidate.tree,
                fallback: rulingFallback(stop, offer),
              },
              {
                directory: manifest.directory,
                signal: wf.signal,
                stands: () =>
                  assertStands(runtime, run, "Decision", { cwd, candidate }),
              },
            );
            const ruled = rulingOf(stop, offer, made);
            // A check accepted for the whole objective is a baseline
            // entry, written before the ruling is journaled. It names the
            // decision: a ruling that was cut off finds what it wrote already.
            const choice: RulingChoice =
              ruled.kind === "accept"
                ? {
                    kind: "accept",
                    accepted: ruled.accepted.map((a) =>
                      a.scope === "objective"
                        ? {
                            ...a,
                            entry: addBaseline(repo, key, {
                              check: a.check,
                              description: clip(a.description ?? a.reason),
                              reason: clip(a.reason),
                              source: rulingSource(id, stop),
                              answer: made.id,
                            }).id,
                          }
                        : a,
                    ),
                  }
                : ruled;
            const decision = recordRuling(
              repo,
              key,
              id,
              stop,
              choice,
              offer,
              made,
            );
            tell(decision);
            return { ...choice, decision: decision.id };
          },
        );
        if (answer.kind === "aside") throw new PhaseBlocked(answer.decision);
        const { decision: _decision, ...ruling } = answer;
        return ruling;
      };
      /**
       * Settles a stage's answer that is not `done`. Its questions are
       * decided, each answer a decision of Orca's own, and come back for the
       * stage's next turn. A phase judged unbuildable blocks, on an open
       * decision that says why.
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
                  why: "The agent that builds it says that it cannot be built as planned",
                  own: {
                    by: "agent",
                    behavior: false,
                    instead: [],
                    about: "aside",
                  },
                }).id,
              };
            // One by one: each is on record before the next is asked.
            const source = questionSource(id, at.stage);
            const answers: (StageAnswer & { decision: string })[] = [];
            for (const [i, question] of questions.entries()) {
              const made = await run.decisions.decide(
                {
                  objective: key,
                  phase: id,
                  step: `${id}/questions/${at.site}/${i + 1}`,
                  title: `${id} · the ${asker(at.stage)} asks${questions.length > 1 ? ` (${i + 1} of ${questions.length})` : ""}: ${clip(question.trim(), 160)}`,
                  evidence: { reason: question },
                  fallback: NARROWER,
                },
                {
                  directory: manifest.directory,
                  signal: wf.signal,
                  // About no tree: the stage goes on from whatever it left.
                  stands: () => assertStands(runtime, run, "Decision"),
                },
              );
              const answer = made.answer as string;
              const decision = raise(repo, key, {
                question: clip(question),
                source,
                options: [],
                answer: made.id,
                state: "decided",
                decision: answer,
                why: clip(made.reason),
                own: { by: made.by, behavior: made.behavior, instead: [] },
              });
              tell(decision);
              answers.push({ question, answer, decision: decision.id });
            }
            return { answers };
          },
        );
        if ("blocked" in settled) throw new PhaseBlocked(settled.blocked);
        return settled.answers.map(({ question, answer }) => ({
          question,
          answer,
        }));
      };
      const policy: ReviewPolicy = {
        // Not by its commit, which a rebase replaces and a merge covers.
        // Nor by one that was dropped, which the branch need not have.
        deliveredBefore: keptPhases(plan).some((p) => p.state === "done"),
        proven,
        ...("commit" in base ? { base: base.commit } : {}),
        rule,
        restored: (step) => {
          if (restoredOf(manifest.directory)?.step !== step) return false;
          // Here, so that an attempt cut off before it was said says it.
          tellRestored(
            wf,
            repo,
            key,
            manifest.directory,
            `the review of ${id}`,
          );
          return true;
        },
        restore: async (step, candidate) =>
          candidate !== undefined &&
          !wf.signal.aborted &&
          !restoredOf(manifest.directory) &&
          (await restoreChecked(wf, key, manifest, cwd, candidate, step)),
        // Without what this attempt's own rulings accept: that counts from the
        // ruling on, as the journal says, and one may have been cut off.
        accepted: () => {
          const own = new Set(
            events(manifest.directory).flatMap((e) =>
              e.type === "decision-made" ? [(e.data as Made).id] : [],
            ),
          );
          return baselineChecks(
            loadBaseline(repo, key).filter(
              ({ answer }) => answer === undefined || !own.has(answer),
            ),
          );
        },
        repaired: (output) =>
          read((output as { readings?: Reading[] }).readings ?? []),
        decided,
        // One that chose to commit anyway stands no more, whatever comes next.
        refused: (site) => {
          const all = (type: string) =>
            events(manifest.directory)
              .filter((e) => e.type === type)
              .map((e) => e.data as Made & { step: string });
          const asked = all("decision-asked")
            .filter(({ step }) => step === `${id}/ruling/${site}`)
            .map((d) => d.id);
          const anyway = all("decision-made")
            .filter((d) => d.option === "commit" && asked.includes(d.id))
            .map((d) => d.id);
          recordWhere(
            repo,
            key,
            loadDecisions(repo, key)
              .filter((d) => anyway.includes(d.answer ?? "") && !d.own?.refused)
              .map((d) => d.id),
            { refused: true },
          );
        },
        settle,
      };
      // The phase's one implementer: its session opens with the first turn
      // there is to send and takes every turn after it.
      const implementer = runtime.implementer(id, cwd, loopRepairSchema);
      try {
        const itemPlan = {
          steps: [phase.goal],
          interfaces: spec.interfaces,
          checks: phase.acceptance.map((c) => c.id),
          blockers: [],
        };
        const retry = workSoFar(manifest.directory, phase.retryDecision);
        const context = {
          ...(retry ? { retry } : {}),
          spec,
          item,
          plan: itemPlan,
          tip: parent,
          smallerScope: SMALLER_SCOPE,
          asking: stageStatus,
          // Only where the phase rests on one: a step's input is as it was
          // for every attempt that has none.
          ...(spikes?.length ? { spikes } : {}),
        };
        const implement = async (
          step: string,
          asked: object = {},
        ): Promise<LoopChange> => {
          const output: LoopChange = await runtime.turn(
            implementer,
            "implement",
            step,
            cwd,
            { ...context, ...asked },
            loopRepairSchema,
            (context) =>
              [phaseImplementPrompt(context), decided()]
                .filter((part) => part !== undefined)
                .join("\n\n"),
          );
          read(output.readings);
          return output;
        };
        // Each turn that stops to ask runs again with the answers, over
        // the tree as the turn before left it.
        const change = await settleStage(
          policy,
          manifest.directory,
          id,
          { site: "implement", round: 0, stage: "implement" },
          await implement(`${id}/implement`),
          (turn, asked) => implement(`${id}/implement/answer-${turn}`, asked),
        );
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
          implementer,
          loopRepairSchema,
          fakedBy(spikes),
        );
        return { status: "done", commit };
      } catch (error) {
        if (error instanceof PhaseBlocked)
          return { status: "blocked", decision: error.decision };
        throw error;
      } finally {
        // The session ends with the phase, however the phase ended.
        await implementer.close();
      }
    },
  });
}
/**
 * 2: an attempt freezes a harness beside each row's model and thinking
 * level, and only the rows it can use.
 * 3: a phase's implementer answers every turn under one schema, in one
 * session that takes the fix turns too, and a phase freezes no `repair`
 * row. A generation 2 phase attempt journaled its implement turn under
 * another schema and its repairs on a row of their own, so none of its
 * steps would replay here.
 * 4: a phase's item carries the design points it cites, with their text,
 * and final acceptance judges every design point beside the requirements.
 * A generation 3 attempt froze an item without them, and a verification
 * that covered requirements alone.
 * 5: a final acceptance freezes the digest of the intent beside its spec,
 * and settles that intent alone. A generation 4 one froze none, so nothing
 * says which intent its spec is of.
 * 6: the reviewer's row is `code-review`. A generation 5 attempt froze it as
 * `review`.
 * 7: a round journals the red checks that gated it, may take over the review
 * of the round before, and a stop says when a repair changed nothing
 * (`stuck`). Resumed here, a generation 6 attempt could drop a review it had
 * paid for, or ask again what was ruled on.
 * 8: the line of a check that a step is handed is one a shell reads back as
 * the command and its arguments, and a final acceptance runs a red check
 * once more before it is judged. A generation 7 attempt journaled its steps
 * with the arguments joined by spaces, so none that had a quoted one would
 * replay, and its inspector was handed results of one run.
 * 9: the inspector of a final acceptance judges the constraints too, each
 * under its id, and what it left out is asked for once more. The answer of a
 * generation 8 one has no word on a constraint that it did not find broken,
 * which here would read as never judged. It also tells apart what only a
 * rewrite of the branch's commits puts right.
 */
const GENERATION = 9;
/**
 * The last commit whose build resumes an attempt of each retired
 * generation; an attempt written before generations has none and counts as
 * 0. `2d7f11c` is the last commit that writes and reads generation 1,
 * `19a1c33` the last for generation 2, `29488dc` the last for generation 3,
 * `e218a76` the last for generation 4, `2dc5b72` the last for generation 5,
 * `36c55cc` the last for generation 6, `b40a61f` the last for
 * generation 7, and `c09addc` the one named for generation 8.
 */
const LAST_BUILD: Readonly<Record<number, string>> = {
  0: "3f08e63",
  1: "2d7f11c",
  2: "19a1c33",
  3: "29488dc",
  4: "e218a76",
  5: "2dc5b72",
  6: "36c55cc",
  7: "b40a61f",
  8: "c09addc",
};
/**
 * What an attempt is held to, frozen in `contract.json` when the attempt is
 * created: a resume replays its steps against exactly these inputs, whatever
 * the records say since. `item` is a phase's; `intent` a final acceptance's,
 * the digest of the intent its spec was built from (`intentDigest`), which it
 * judges and settles alone.
 */
interface Contract {
  spec: Spec;
  item: ReturnType<typeof phaseItem> | null;
  intent?: string;
  /**
   * The spikes a phase's design points and decisions rest on, as they read
   * when the attempt was created: what its implementer reads beside the
   * spec, and its reviewer the `faked` of. Left out when it cites none, as
   * in every attempt from before spikes were handed on.
   */
  spikes?: SpikeReference[];
  /**
   * The paths each final check with `paths` reads, by its id, as
   * `checks.json` had them when a final acceptance was created: what
   * `unchangedChecks` goes by. Left out when no check has any, as in every
   * attempt from before there were paths, which so runs all of its checks.
   */
  paths?: Record<string, string[]>;
  /**
   * Of a final acceptance: the very same command runs once for all its ids
   * (`sharedRuns`). Left out in an attempt from before that, which goes on
   * with a result for each id.
   */
  once?: true;
  /**
   * Of a final acceptance: the decisions that the build made by itself, which
   * give way to each other. Left out when there is none.
   */
  own?: string[];
  /**
   * Of a final acceptance: what phases were committed with anyway, of which its
   * inspector says whether it is gone (`passedOver`). Left out when the
   * deliverable is not lowered for such a thing.
   */
  open?: OpenFinding[];
  /**
   * Of a final acceptance after a fix phase that changed nothing: the attempt
   * whose word it takes over but for what was open there (`secondLook`).
   */
  again?: string;
}
const openFindingSchema = Type.Object({
  id: Type.String(),
  about: Type.String(),
  what: Type.String(),
});
const contractSchema = Type.Object({
  generation: Type.Integer(),
  spec: Type.Optional(Type.Unknown()),
  item: Type.Optional(Type.Unknown()),
  intent: Type.Optional(Type.String()),
  spikes: Type.Optional(Type.Unknown()),
  paths: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String()))),
  once: Type.Optional(Type.Literal(true)),
  own: Type.Optional(Type.Array(Type.String())),
  open: Type.Optional(Type.Array(openFindingSchema)),
  again: Type.Optional(Type.String()),
});
/** The contract of an attempt on `phase`, from `records` as they stand. */
function phaseContract(
  records: ObjectiveRecords,
  phase: Phase,
  checks: readonly RepoCheck[],
): Contract {
  // By what the phase cites: a spike behind another phase's design is not
  // this one's to read.
  const spikes = citedSpikes(
    [
      ...records.objective.design.filter((g) => phase.design.includes(g.id)),
      // The decision a retry goes by directs the phase as those it cites.
      ...records.decisions.filter(
        (d) => phase.decisions.includes(d.id) || d.id === phase.retryDecision,
      ),
    ],
    records.spikes,
  );
  const plan = records.plan as InstalledPlan;
  const bound = citedBy(plan);
  return {
    spec: objectiveSpec(
      records.objective,
      // How this phase's implementer read the spec in an attempt before binds
      // it no more than in the first: it is told apart, and may replace it.
      // What the plan rests on binds it as any other.
      inForce(records.decisions).filter(
        (d) =>
          d.id === phase.retryDecision ||
          !(isRuling(d) || (readBy(phase.id, d) && !bound.includes(d.id))),
      ),
      plan,
      checks,
    ),
    item: phaseItem(phase, checks, records.objective.design),
    ...(spikes.length ? { spikes } : {}),
  };
}
/**
 * The contract of a final acceptance, from `records` as they stand. The
 * rulings on an earlier failed acceptance are no direction for this one:
 * they are how that one was settled. Nor is a ruling that was refused. The
 * intent leaves them out too.
 */
function finalContract(
  records: ObjectiveRecords,
  checks: readonly RepoCheck[],
  /** `checks.json` as it reads when the attempt is created. */
  now: ReturnType<typeof readChecks>,
): Contract {
  // `checks` are the build's, read as it started. A check goes by its paths
  // only while the file still has the very entry: one that was corrected
  // since, in whatever, or a file that no longer reads, has none, and so
  // it runs.
  const said = now.state === "valid" ? now.file.checks : [];
  const paths = checks.flatMap((check) =>
    check.gate === "final" &&
    check.paths &&
    said.some((c) => JSON.stringify(c) === JSON.stringify(check))
      ? [[check.id, [...check.paths]] as [string, string[]]]
      : [],
  );
  const { deliverable } = records.report;
  const own = records.decisions.flatMap((d) =>
    d.own && d.state === "decided" && !settlesNothing(d) ? [d.id] : [],
  );
  return {
    ...(own.length ? { own } : {}),
    ...(deliverable.state === "unverified" && !deliverable.restorable
      ? { open: passedOver(records) }
      : {}),
    spec: verificationSpec(
      records.objective,
      records.decisions.filter((d) => !settlesNothing(d)),
      records.plan as InstalledPlan,
      checks,
    ),
    item: null,
    intent: intentDigest(records.objective, records.decisions, records.plan),
    ...(paths.length ? { paths: Object.fromEntries(paths) } : {}),
    once: true,
  };
}
/** What each spike's code only fakes, for the review of what was built on it. */
const fakedBy = (spikes: readonly SpikeReference[] = []): SpikeFakes[] =>
  spikes.flatMap((spike) =>
    spike.faked.length ? [{ spike: spike.id, faked: spike.faked }] : [],
  );
/** The contract the attempt in `directory` froze. */
function attemptContract(directory: string): Contract {
  const saved = readJson(path.join(directory, "contract.json"), contractSchema);
  if (saved.spec === undefined)
    throw new Error(`The attempt in ${directory} froze no contract`);
  return saved as Contract;
}
/** The intent a final attempt froze its spec from; none where none exists. */
function finalIntent(directory: string): string | undefined {
  const file = path.join(directory, "contract.json");
  return fs.existsSync(file)
    ? readJson(file, contractSchema).intent
    : undefined;
}
/**
 * Whether a decision is a loop ruling: how a stop point was passed, which
 * is no direction for a phase. One is a phase's (`P3 round 2 (stall)`), or
 * the ruling on a failed final acceptance, whose question is the failure
 * itself, a conflict the verifier found included: a fix phase reading it as
 * direction would pick a side. The answers to a stage's questions
 * are not rulings, and neither is a decision of the user's on a final
 * acceptance: later phases are built under them.
 */
function isRuling(decision: Decision): boolean {
  return isPhaseRuling(decision) || isVerifyRuling(decision);
}

const checkResultsSchema = Type.Array(
  Type.Object({
    id: Type.String(),
    ok: Type.Boolean(),
    detail: Type.String(),
    ranAs: Type.Optional(Type.String()),
  }),
);
/** The final checks an acceptance did not run, each with why. Never among its results. */
const notRunSchema = Type.Array(
  Type.Object({
    id: Type.String(),
    also: Type.Optional(Type.Array(Type.String())),
    why: Type.String(),
  }),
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
 * commands nothing else runs are added. A final check in `notRun`
 * (`unchangedChecks`) is left out, and with it each acceptance command that is
 * the very same command. What a dropped phase promised is asked of nothing: neither its
 * own acceptance runs, nor a fix phase's copy of it. A copy has the very line of
 * what it copies: one that only comes to the same is the phase's own, and shares
 * the run (`sharedRuns`).
 */
export function finalCommands(
  options: Pick<RunOptions, "checks" | "finalChecks">,
  plan: InstalledPlan,
  notRun: FinalInputs["notRun"] = [],
): Command[] {
  const ids = new Set<string>();
  const commands: Command[] = [];
  const known = new Map<string, Command>();
  const out = new Set(notRun.flatMap(({ id, also = [] }) => [id, ...also]));
  const left = new Set(
    options.finalChecks.filter((c) => out.has(c.id)).map(commandLine),
  );
  const add = (command: Command, copy = false) => {
    const line = commandLine(command);
    if (out.has(command.id) || (copy && left.has(line))) return;
    const same = known.get(line);
    if (ids.has(command.id) || (copy && same)) {
      if (same) same.timeout = Math.max(same.timeout, command.timeout);
      return;
    }
    const own = { ...command };
    ids.add(command.id);
    if (!same) known.set(line, own);
    commands.push(own);
  };
  for (const c of options.checks) add(c);
  for (const c of options.finalChecks) add(c);
  const done = keptPhases(plan).filter((p) => p.state === "done");
  const counted = (p: Phase) =>
    countedAcceptance(plan, p, [...options.checks, ...options.finalChecks]);
  for (const p of done)
    if (p.source !== "verify") for (const c of counted(p)) add(c);
  for (const c of plan.finalAcceptance) add(c);
  for (const p of done)
    if (p.source === "verify") for (const c of counted(p)) add(c, true);
  return commands;
}

/** A command that runs once, under the first of the ids that asked for it. */
interface SharedRun {
  command: Command;
  ids: string[];
}
/**
 * `commands` as they run: the very same command (`commandIdentity`) once, in
 * the place of the first that asks for it and with the longest of their time
 * limits. What the commands between them leave behind makes no second run:
 * the tree is the same for all, what git ignores is there from the run a phase
 * had of its own command in this worktree, and one that is red for the want
 * of it is run again after all the others. Given up is one that passes on what
 * an earlier phase left, and would fail on what a later command makes of it. Each by itself in an attempt
 * that an older Orca began, whose results are each id's own (not `once`).
 */
export function sharedRuns(
  commands: readonly Command[],
  once = true,
): SharedRun[] {
  if (!once) return commands.map((command) => ({ command, ids: [command.id] }));
  const runs = new Map<string, SharedRun>();
  for (const command of commands) {
    const key = commandIdentity(command);
    const run = runs.get(key);
    if (!run) runs.set(key, { command: { ...command }, ids: [command.id] });
    else {
      run.ids.push(command.id);
      run.command.timeout = Math.max(run.command.timeout, command.timeout);
    }
  }
  return [...runs.values()];
}
/** The result of each id of `runs`, from `results`, which are the runs'. */
function sharedResults(
  runs: readonly SharedRun[],
  results: readonly CheckResult[],
): Map<string, CheckResult> {
  return new Map(
    runs.flatMap(({ ids }) => {
      const ran = results.find((r) => r.id === ids[0]);
      return ids.flatMap((id): Array<[string, CheckResult]> => {
        if (!ran) return [];
        return [[id, id === ran.id ? ran : { ...ran, id, ranAs: ran.id }]];
      });
    }),
  );
}
/** `ids` by their run, each with the others of them that share it (`ranAs`). */
function byRun(
  ids: readonly string[],
  ranAs: Readonly<Record<string, string>> = {},
): Array<{ id: string; also: string[] }> {
  const of = (id: string) => (Object.hasOwn(ranAs, id) ? ranAs[id] : id);
  return [...new Set(ids.map(of))].map((run) => {
    const asked = ids.filter((id) => of(id) === run);
    // Accepted under the run's own id, it is red under the others alone.
    const [id, ...also] = asked.includes(run)
      ? [run, ...asked.filter((a) => a !== run)]
      : asked;
    return { id, also };
  });
}

/** Where the delivery falls short of the spec, under the id of the entry. */
export interface Gap {
  id: string;
  /** In a few words: `R2 unmet`. */
  text: string;
  /** What the entry asks for, cut short. */
  asks?: string;
  /** What the verifier saw. */
  why?: string;
  /** The verifier found it by running the product, not by reading. */
  tried?: boolean;
  /** No new commit can put it right: open, and in no fix phase. */
  beyond?: true;
}
/** What a failed final acceptance found. Empty lists: it passed. */
export interface VerifyFailure {
  /**
   * The commands red at the tip that nothing accepted: what a done phase,
   * the plan or the repository's checks promised.
   */
  regressions: string[];
  /** Of those that share another's run, whose it is; absent when none does. */
  ranAs?: Record<string, string>;
  /** Why none of them could be compared with the base, when none could. */
  uncompared?: string;
  /**
   * What the verifier found short of the objective: requirements, design
   * points and anything else it judged that are not met, and whatever else
   * stands in the way.
   */
  gaps: Gap[];
  /** What only another spec resolves: the entries concerned, and why. */
  conflicts: Array<{ ids: string[]; why: string }>;
  /**
   * What is wrong in the branch's commits, which no new one puts right: the
   * entries concerned with what each asks for, the problem, and the commits.
   */
  history: Array<{
    ids: string[];
    entries: string;
    problem: string;
    commits: string[];
    /** Those of `regressions` that are red for it alone. */
    checks: string[];
  }>;
  /**
   * The entries that nobody judged: the verifier left them out or could not
   * read them any more, and again as it was asked for them alone. No gap, since nothing says that anything is
   * missing there, and no pass. No fix phase can do anything about it.
   */
  unjudged: Gap[];
  /**
   * The red checks that say nothing of the delivery, by their run: what the
   * machine did not let anybody check, and an acceptance command that a later
   * decision made obsolete. Open, and nothing that a fix phase could do.
   */
  excused: Array<
    Required<Run> & { cause: "machine" | "obsolete"; why: string }
  >;
  /**
   * What holds nothing back and is only told: faults in commit messages alone,
   * and decisions of the build's own that contradict each other.
   */
  noted: Pick<VerifyFailure, "history" | "conflicts">;
}
type Assessment = Static<typeof verificationSchema>;
type Conflict = Assessment["conflicts"][number];
/**
 * `assessment` without what it says of an entry whose text the inspector had
 * lost and could not read again (`unread`): that is no verdict, whatever it
 * says of `met`, and nothing it says beside it counts. The entry is then left
 * out as one it said nothing of, and asked for again.
 */
export function withoutUnread(assessment: Assessment): Assessment {
  const lost = new Set(
    assessment.coverage.flatMap((c) => (c.unread ? [c.briefId] : [])),
  );
  if (!lost.size) return assessment;
  const read = ({ briefId }: { briefId: string }) => !lost.has(briefId);
  return {
    coverage: assessment.coverage.filter(read),
    differences: assessment.differences.filter(read),
    conflicts: assessment.conflicts.filter(
      (c) => !c.ids.some((id) => lost.has(id)),
    ),
    // A fault of the commits stands for the entries it breaks that were read,
    // and for the checks that are red for it alone, which nobody is asked again.
    history: assessment.history.flatMap((fault) => {
      const ids = fault.ids.filter((id) => !lost.has(id));
      if (!ids.length && fault.checks?.length) ids.push("outcome");
      return ids.length ? [{ ...fault, ids }] : [];
    }),
    blockers: assessment.blockers.filter(read),
    ...(assessment.excused ? { excused: assessment.excused } : {}),
    ...(assessment.open ? { open: assessment.open } : {}),
  };
}
/** Whether two lists name the same, in whatever order. */
const sameNames = (a: readonly string[], b: readonly string[]) =>
  [...new Set(a)].sort().join() === [...new Set(b)].sort().join();
/** Those of `ids` that `assessment` has no verdict on, met or not. */
export const leftOut = (
  assessment: Assessment,
  ids: readonly string[],
): string[] =>
  ids.filter((id) => !assessment.coverage.some((c) => c.briefId === id));
/**
 * `first`, an inspection that left out `asked`, with what `rest`, the one that
 * was asked for those alone, says of them: their verdicts, and what else it
 * found about them. Whatever it says of any other entry is dropped, so no
 * verdict of the first one is ever another's.
 */
export function withRest(
  first: Assessment,
  rest: Assessment,
  asked: readonly string[],
): Assessment {
  const about = ({ briefId }: { briefId: string }) => asked.includes(briefId);
  const same = (a: Conflict, b: Conflict) =>
    a.why === b.why && sameNames(a.ids, b.ids);
  return {
    coverage: [...first.coverage, ...rest.coverage.filter(about)],
    differences: [...first.differences, ...rest.differences.filter(about)],
    conflicts: [
      ...first.conflicts,
      // One that the first found too is said once.
      ...rest.conflicts.filter(
        (c) =>
          c.ids.some((id) => asked.includes(id)) &&
          !first.conflicts.some((known) => same(known, c)),
      ),
    ],
    // A fault stands by itself for each entry it breaks, so one that the
    // first inspection judged is not broken by the word of the second. Nor does
    // the second excuse a red check: that is no entry it was asked for, and the
    // first had every check before it.
    history: [
      ...first.history,
      ...rest.history.flatMap((fault) => {
        const ids = fault.ids.filter((id) => asked.includes(id));
        const known = first.history.some(
          (h) =>
            h.problem === fault.problem &&
            sameNames(h.ids, ids) &&
            sameNames(h.commits, fault.commits),
        );
        const { checks: _, ...told } = fault;
        return ids.length && !known ? [{ ...told, ids }] : [];
      }),
    ],
    blockers: [...first.blockers, ...rest.blockers.filter(about)],
    ...(first.excused ? { excused: first.excused } : {}),
    ...(first.open ? { open: first.open } : {}),
  };
}
/**
 * What `assessment` left open that is no entry's own verdict, each under an id
 * by which the next inspection says whether it is gone: but for what no new
 * commit can put right, which stays as it is, where `gaps` has its entry as
 * beyond repair, or not at all since a commit message alone is at fault.
 */
export function openFindings(
  assessment: Assessment,
  entries: readonly string[],
  gaps: readonly Pick<Gap, "id" | "beyond">[] = [],
): OpenFinding[] {
  const stays = ({ briefId, remedy }: { briefId: string; remedy?: string }) => {
    const open = gaps.filter((g) => g.id === briefId);
    return remedy !== undefined && (!open.length || open.some((g) => g.beyond));
  };
  return [
    ...assessment.blockers
      .filter((b) => !stays(b))
      .map((b) => ({ about: b.briefId, what: b.problem })),
    ...assessment.coverage
      .filter((c) => !c.met && !entries.includes(c.briefId) && !stays(c))
      .map((c) => ({ about: c.briefId, what: c.evidence })),
    ...assessment.differences
      .filter((d) => !entries.includes(d.briefId))
      .map((d) => ({ about: d.briefId, what: d.difference })),
  ].map((finding, n) => ({ id: `O${n + 1}`, ...finding }));
}
/**
 * Those of `entries` that a second look judges anew: what is open about them,
 * but for one whose own verdict no new commit can change. Another finding on
 * that one is asked about by itself (`openFindings`).
 */
export const judgedAgain = (
  { gaps, unjudged }: Pick<VerifyFailure, "gaps" | "unjudged">,
  entries: readonly string[],
): string[] =>
  entries.filter((id) => {
    const open = gaps.filter((g) => g.id === id);
    return (
      unjudged.some((e) => e.id === id) ||
      (open.some((g) => !g.beyond) &&
        !open.some((g) => g.beyond && g.why !== undefined))
    );
  });
/** Whether `assessment` says that open finding `id` is gone, and nowhere that it is not. */
const saidGone = (assessment: Assessment, id: string): boolean => {
  const said = (assessment.open ?? []).filter((o) => o.id === id);
  return said.length > 0 && said.every((o) => o.gone);
};
/**
 * `before`, with what a second look at what it left open says: its verdicts on
 * the entries of `judge`, and whether each finding of `open` is gone. What it
 * says nothing of stays as it was, and so does what was said before of a finding
 * that it was not asked about.
 */
export function lookedAgain(
  before: Assessment,
  look: Assessment,
  judge: readonly string[],
  open: readonly OpenFinding[],
): Assessment {
  const gone = open.filter((o) => saidGone(look, o.id));
  // Each takes away one: two may read alike.
  const isGone = (about: string, what: string) => {
    const at = gone.findIndex((o) => o.about === about && o.what === what);
    if (at >= 0) gone.splice(at, 1);
    return at >= 0;
  };
  const about = ({ briefId }: { briefId: string }) =>
    judge.includes(briefId) || open.some((o) => o.about === briefId);
  const anew = judge.filter((id) =>
    look.coverage.some((c) => c.briefId === id),
  );
  // As of an inspection that was asked for what another left out.
  const asked = [...judge, ...open.map((o) => o.about)];
  const { conflicts } = withRest(before, look, asked);
  // Of any entry: a finding on a phase may be gone from the files and still be
  // in the commits, and the entry that this breaks is none it was asked for.
  const { history } = withRest(
    before,
    look,
    look.history.flatMap((h) => h.ids),
  );
  const answers = (look.open ?? []).filter((o) =>
    open.some(({ id }) => id === o.id),
  );
  const said = [
    ...(before.open ?? []).filter((o) => !answers.some((a) => a.id === o.id)),
    ...answers,
  ];
  return {
    ...before,
    ...(said.length ? { open: said } : {}),
    // Those checks ran again since, and may have failed for another reason.
    excused: look.excused ?? [],
    coverage: [
      ...before.coverage.filter(
        (c) => !anew.includes(c.briefId) && !isGone(c.briefId, c.evidence),
      ),
      ...look.coverage.filter((c) => judge.includes(c.briefId)),
    ],
    differences: [
      ...before.differences.filter(
        (d) => !anew.includes(d.briefId) && !isGone(d.briefId, d.difference),
      ),
      ...look.differences.filter((d) => judge.includes(d.briefId)),
    ],
    conflicts,
    history,
    blockers: [
      ...before.blockers.filter((b) => !isGone(b.briefId, b.problem)),
      ...look.blockers.filter(about),
    ],
  };
}
/** The checks that each failed final acceptance of the objective found to be out of date. */
const obsoleteChecks = (repo: Repository, key: string): EndedCheck[][] =>
  journalEvents(repo, key).flatMap((e) =>
    e.type === "final-assessment"
      ? [(e.data as { obsolete?: EndedCheck[] }).obsolete ?? []]
      : [],
  );
/** What else Orca knows of what an inspection may excuse. */
interface Excusing {
  /** The decided decisions, and those of them that the build made by itself. */
  decided?: readonly string[];
  own?: readonly string[];
  /** The ids of the repository's own checks. */
  project?: readonly string[];
  /** Whether a phase may have made the check obsolete that ran under these ids (`mayOutdate`). */
  outdates?: (phase: string, ids: readonly string[]) => boolean;
  /** Whether one of these red checks is to prove the entry (`provedRed`). */
  proves?: (
    entry: string,
    red: readonly string[],
    conflicts: VerifyFailure["conflicts"],
  ) => boolean;
}
/**
 * The commands that are to prove `entry`: those of the phases that realize it,
 * and of the plan's end for a requirement of which they have none left, as in
 * `objectiveSpec`.
 */
function proofOf(
  plan: Pick<InstalledPlan, "phases" | "finalAcceptance">,
  entry: string,
  checks: readonly Command[],
): Command[] {
  const own = keptPhases(plan)
    .filter((p) => realizes(p, new Set([entry])))
    .flatMap((p) => countedAcceptance(plan, p, checks));
  return own.length || !entry.startsWith("R") ? own : plan.finalAcceptance;
}
/**
 * Whether one of `red` is to prove `entry`, and no conflict disputes it: then
 * something about it can still be repaired, whatever the verifier says.
 */
export function provedRed(
  plan: Pick<InstalledPlan, "phases" | "finalAcceptance">,
  entry: string,
  red: readonly Command[],
  conflicts: VerifyFailure["conflicts"],
  /** The repository's. */
  checks: readonly Command[] = [],
): boolean {
  const disputed = disputedItems({ conflicts }, plan, checks);
  const lines = red
    .filter((c) => !disputed.has(checkItem(c.id)))
    .map(commandIdentity);
  return proofOf(plan, entry, checks).some((c) =>
    lines.includes(commandIdentity(c)),
  );
}
/**
 * Whether phase `by` may have made a check obsolete that ran as `asked`: one
 * that the user ordered, done and not dropped, and nothing that it,
 * a later phase or the plan's end asks for. A fix phase's copy asks for nothing by itself.
 */
export function mayOutdate(
  plan: Pick<InstalledPlan, "phases" | "finalAcceptance">,
  by: string,
  asked: readonly Command[],
  /** The repository's. */
  checks: readonly Command[] = [],
): boolean {
  const at = plan.phases.findIndex((p) => p.id === by);
  const phase = plan.phases[at];
  if (!phase || phase.source === "verify" || phase.state !== "done")
    return false;
  if (phase.dropped) return false;
  const later = plan.phases.slice(at).flatMap((p) =>
    countedAcceptance(plan, p, checks).filter(
      (c) =>
        p.source !== "verify" ||
        !isEnded(
          asked.map((a) => ({ check: copyId(p.id, a.id), ran: ranOf(a) })),
          c,
        ),
    ),
  );
  // By what runs: the same line may be another's under an id of its own.
  const lines = asked.map(commandIdentity);
  return ![...plan.finalAcceptance, ...later].some((c) =>
    lines.includes(commandIdentity(c)),
  );
}
export function verifyFailure(
  results: readonly CheckResult[],
  assessment: Assessment,
  accepted: ReadonlyMap<string, string>,
  {
    requirements,
    design,
    constraints,
  }: {
    requirements: readonly { id: string; text?: string }[];
    design: readonly { id: string; title: string }[];
    constraints: readonly { id: string; text?: string }[];
  },
  uncompared?: string,
  { decided = [], own = [], project = [], outdates, proves }: Excusing = {},
): VerifyFailure {
  const failing = results.filter((c) => !c.ok && !accepted.has(c.id));
  const runOfId = (id: string) => results.find((c) => c.id === id)?.ranAs ?? id;
  // Each red run with all its ids, an accepted one too: one run is one check.
  const all = [...new Set(failing.map((c) => runOfId(c.id)))].map((run) => {
    const ids = results.map((c) => c.id).filter((id) => runOfId(id) === run);
    const id = failing.find((c) => runOfId(c.id) === run)?.id ?? run;
    return { id, also: ids.filter((other) => other !== id) };
  });
  /** Those of `checks` that are red here, with all that share their run. */
  const redOf = (checks: readonly string[] = []) =>
    all
      .map(({ id, also }) => [id, ...also])
      .filter((ids) => ids.some((id) => checks.includes(id)))
      .flat();
  const excused = all.flatMap(({ id, also }) => {
    const ids = [id, ...also];
    const said = assessment.excused?.find(
      (e) =>
        ids.includes(e.check) &&
        (e.cause === "machine" ||
          (e.decision !== undefined &&
            ((decided.includes(e.decision) &&
              !ids.some((i) => project.includes(i))) ||
              outdates?.(e.decision, ids)))),
    );
    if (!said) return [];
    const why = said.evidence.trim().replace(/\.$/, "");
    return [
      {
        id,
        also,
        cause: said.cause,
        why: said.cause === "obsolete" ? `${said.decision}: ${why}` : why,
      },
    ];
  });
  // Red for a message alone, it is told with the message.
  const passed = new Set([
    ...excused.flatMap((e) => [e.id, ...e.also]),
    ...assessment.history.flatMap((h) =>
      h.messageOnly ? redOf(h.checks) : [],
    ),
  ]);
  const red = failing.filter((c) => !passed.has(c.id));
  const regressions = red.map((c) => c.id);
  const shared = red.flatMap((c) => (c.ranAs ? [[c.id, c.ranAs]] : []));
  const ranAs: Record<string, string> = Object.fromEntries(shared);
  const asking = (e: { text?: string }) =>
    e.text ? { asks: clip(e.text.replace(/\s+/g, " "), 80) } : {};
  // What is red for the commits alone is no more to be repaired than they are.
  const lost = redOf(assessment.history.flatMap((h) => h.checks ?? []));
  const repairing = regressions.filter((id) => !lost.includes(id));
  const settled = (c: Conflict) => c.ids.every((id) => own.includes(id));
  const conflicts = assessment.conflicts.filter((c) => !settled(c));
  const proven = (id: string) => proves?.(id, repairing, conflicts) ?? false;
  // By a message alone, which is told with the message and holds nothing back.
  const messaged = new Set(
    assessment.history.flatMap((h) => (h.messageOnly ? h.ids : [])),
  );
  // Met by every judgment of it: two that disagree is not met.
  const unmet = (id: string, text: string): Gap[] => {
    const short = assessment.coverage.filter(
      (c) =>
        c.briefId === id &&
        !c.met &&
        !(c.remedy === "message" && messaged.has(id) && !proven(id)),
    );
    if (!short.length) return [];
    return [
      {
        id,
        text,
        why: short.map((c) => c.evidence).join("; "),
        ...(short.some((c) => c.by === "trying") ? { tried: true } : {}),
        ...(short.every((c) => c.remedy) && !proven(id)
          ? { beyond: true }
          : {}),
      },
    ];
  };
  const entries = [...requirements, ...design, ...constraints].map((e) => e.id);
  const missing = new Set(leftOut(assessment, entries));
  const named: Gap[] = [
    ...requirements.map((r) => ({ id: r.id, text: r.id, ...asking(r) })),
    ...design.map((g) => ({ id: g.id, text: `${g.id} ${g.title}` })),
    ...constraints.map((c) => ({ id: c.id, text: c.id, ...asking(c) })),
  ];
  // Whatever else was judged and is not met: a decision.
  const others = new Set(
    assessment.coverage
      .filter((c) => !c.met && !entries.includes(c.briefId))
      .map((c) => c.briefId),
  );
  const faults = assessment.history.map(
    ({ ids, problem, commits, checks }) => ({
      ids,
      entries: ids
        .map((id) => named.find((e) => e.id === id) ?? { id, text: id })
        .map(gapLine)
        .join(", "),
      // Put into a sentence of ours.
      problem: problem.trim().replace(/\.$/, ""),
      commits: [...new Set(commits)],
      // One that is not red here, or that is accepted, is none of it.
      checks: redOf(checks),
    }),
  );
  const messages = (n: number) => assessment.history[n].messageOnly === true;
  return {
    regressions,
    ...(shared.length ? { ranAs } : {}),
    ...(uncompared && regressions.length ? { uncompared } : {}),
    gaps: [
      ...requirements.flatMap((r) =>
        unmet(r.id, `${r.id} unmet`).map((gap) => ({ ...gap, ...asking(r) })),
      ),
      ...design.flatMap((g) => unmet(g.id, `spec: ${g.id} ${g.title}`)),
      ...constraints.flatMap((c) =>
        unmet(c.id, `${c.id} unmet`).map((gap) => ({ ...gap, ...asking(c) })),
      ),
      ...[...others].flatMap((id) => unmet(id, `${id} unmet`)),
      ...assessment.blockers.map((b) => ({
        id: b.briefId,
        text: `${b.briefId}: ${b.problem}`,
        ...(b.by === "trying" ? { tried: true } : {}),
        ...(b.remedy && !proven(b.briefId) ? { beyond: true as const } : {}),
      })),
      // One that names no entry of the spec excuses nothing.
      ...assessment.differences
        .filter((d) => !entries.includes(d.briefId))
        .map((d) => ({
          id: d.briefId,
          text: `${d.briefId}: ${d.difference}`,
        })),
    ],
    conflicts,
    history: faults.filter((_, n) => !messages(n)),
    unjudged: named.filter((e) => missing.has(e.id)),
    excused,
    noted: {
      history: faults.filter((_, n) => messages(n)),
      conflicts: assessment.conflicts.filter(settled),
    },
  };
}
/**
 * The differences that cost nobody anything, for the report. One of an entry
 * that is a gap, in a conflict, broken by the history or not judged is none,
 * whatever is said to be lost.
 */
export function minorDifferences(
  assessment: Assessment,
  { gaps, conflicts, history, unjudged, noted }: VerifyFailure,
): FinalFindings["minor"] {
  const open = new Set([
    ...[...gaps, ...unjudged].map((g) => g.id),
    ...[...conflicts, ...history, ...noted.history].flatMap((c) => c.ids),
  ]);
  return assessment.differences
    .filter((d) => !open.has(d.briefId))
    .map((d) => ({
      id: d.briefId,
      difference: d.difference,
      why: d.nothingLost,
    }));
}
const conflictLine = ({ ids, why }: VerifyFailure["conflicts"][number]) =>
  `conflict: ${ids.join(", ")} — ${why}`;
/** A gap with what the entry asks for, since the user knows none by its id. */
const gapLine = ({ text, asks }: Gap): string =>
  asks ? `${text} (${asks})` : text;
/** A commit as it is shown: a whole hash is cut, whatever else is named is not. */
const shownCommit = (commit: string) =>
  /^[0-9a-f]{8,}$/.test(commit) ? commit.slice(0, 7) : commit;
/** A fault of the commits in a line; more than three commits are a count with an example. */
const historyLine = ({
  entries,
  problem,
  commits,
}: VerifyFailure["history"][number]): string => {
  const [first, ...more] = commits.map(shownCommit);
  const where =
    more.length > 2
      ? `commit ${first} and ${more.length} more`
      : `commit${more.length ? "s" : ""} ${[first, ...more].join(", ")}`;
  return `${entries}: ${problem} (in ${where})`;
};
/** The entries nobody judged, by id: more than three are a count with an example. */
const unjudgedLine = (unjudged: readonly Gap[]): string =>
  unjudged.length > 3
    ? `not judged: ${unjudged[0].id} and ${unjudged.length - 1} more`
    : `not judged: ${unjudged.map((g) => g.id).join(", ")}`;
const excusedLine = (check: VerifyFailure["excused"][number]): string =>
  check.cause === "machine"
    ? `check ${runOf(check)} could not run on this machine: ${check.why}`
    : `check ${runOf(check)} is out of date since ${check.why}`;
/** The fault of the commits that an entry beyond repair is told with, when it has one. */
const faultOf = ({ history }: VerifyFailure, g: Gap) =>
  g.beyond && g.why !== undefined
    ? history.find((h) => h.ids.includes(g.id))
    : undefined;
/** A failure in a line: `check A1; R2 unmet`. Empty when it passed. */
export function failureLine(failure: VerifyFailure): string {
  const { regressions, ranAs, uncompared, gaps, conflicts, history, unjudged } =
    failure;
  const { excused } = failure;
  return [
    ...byRun(regressions, ranAs).map((run) => `check ${runOf(run)}`),
    ...(uncompared ? [uncompared] : []),
    ...excused.map(excusedLine),
    ...gaps.filter((g) => !faultOf(failure, g)).map(gapLine),
    ...conflicts.map(conflictLine),
    ...history.map(historyLine),
    ...(unjudged.length ? [unjudgedLine(unjudged)] : []),
  ].join("; ");
}
/** The same for the report: every item, whole, with of what kind it is. */
const openItems = (failure: VerifyFailure): Array<[OpenKind, string]> => {
  const all = (kind: OpenKind, lines: readonly string[]) =>
    lines.map((line): [OpenKind, string] => [kind, line]);
  const gapSays = (g: Gap) =>
    `${g.why ? `${gapLine(g)}: ${g.why}` : gapLine(g)}${g.tried ? " (found by running it)" : ""}`;
  // An entry in a contradiction that is not met, which has a `why`, is told
  // with that. What is wrong besides is a defect, whatever entry it names.
  const disputedBy = (g: Gap) =>
    g.why === undefined
      ? undefined
      : failure.conflicts.find((c) => c.ids.includes(g.id));
  const alone = failure.gaps.filter((g) => !disputedBy(g));
  return [
    ...all("defect", alone.filter((g) => !g.beyond).map(gapSays)),
    ...all(
      "check",
      byRun(failure.regressions, failure.ranAs).map(({ id, also }) =>
        runOf({ id: `Check ${id} is red`, also }, undefined, true),
      ),
    ),
    ...all("unchecked", [
      ...(failure.uncompared ? [failure.uncompared] : []),
      ...failure.excused.map(excusedLine),
      ...failure.unjudged.map(
        (g) =>
          `${gapLine(g)} was not judged: the verifier gave no verdict on it, also when it was asked for it again, so nobody can say whether it is met`,
      ),
    ]),
    ...all(
      "conflict",
      failure.conflicts.map((c) =>
        [
          `${c.ids.join(", ")}: ${c.why} (only a changed spec resolves it)`,
          ...failure.gaps.filter((g) => disputedBy(g) === c).map(gapSays),
        ].join(". "),
      ),
    ),
    ...all(
      "history",
      failure.history.map(
        (h) =>
          `${h.entries}: ${h.problem}. No new commit puts this right, since it is in what is already committed (${h.commits.join(", ")}): it takes a rewrite of the branch's history, which is yours to decide${h.checks.length ? `. Red for this alone: ${h.checks.join(", ")}` : ""}${alone
            .filter((g) => faultOf(failure, g) === h)
            .map((g) => `. ${gapSays(g)}`)
            .join("")}`,
      ),
    ),
    ...all(
      "history",
      alone
        .filter((g) => g.beyond && !faultOf(failure, g))
        .map(
          (g) =>
            `${gapSays(g).replace(/\.$/, "")}. No new commit puts this right: what comes of it is yours to decide`,
        ),
    ),
  ];
};

/** What is only told, each in a line for the report. */
const notes = ({ noted }: VerifyFailure): string[] => [
  ...noted.history.map(
    (h) =>
      `${h.entries}: ${h.problem} (in the message of ${h.commits.map(shownCommit).join(", ")}). Only a rewrite of the branch's history changes a message${h.checks.length ? `. Red for this alone: ${h.checks.join(", ")}` : ""}`,
  ),
  ...noted.conflicts.map(
    (c) =>
      `${c.ids.join(", ")}: ${c.why} The build decided each by itself: the later one holds, unless your own words say what the earlier one does`,
  ),
];

/** The fix phases one build may add. */
const FIX_PHASES = 2;
/** The id of red check `id` among what is open, apart from the spec's entries. */
const checkItem = (id: string) => `check ${id}`;
/**
 * What the build that runs did so far about failed final acceptances, read off
 * the objective's journal: how many fix phases it added, and what those that it
 * built were for. A build begins with its `executor-started`, and only the user
 * starts one: a process that ends takes nothing of this with it, and nothing but
 * a start of theirs begins it anew.
 */
export function fixesSoFar(
  history: readonly { type: string; data: unknown }[],
): { added: number; tried: string[] } {
  const start = history.findLastIndex((e) => e.type === "executor-started");
  const isFix = (e: { type: string; data: unknown }) =>
    e.type === "phase-added" &&
    (e.data as { source: string }).source === "verify";
  const built = new Set(
    history.slice(start + 1).flatMap((e) => {
      const { id, to } = e.data as { id: string; to: string };
      return e.type === "phase" && to === "done" ? [id] : [];
    }),
  );
  return {
    added: history.slice(start + 1).filter(isFix).length,
    // One that an earlier build added and this one built counts here.
    tried: history
      .filter(isFix)
      .map((e) => e.data as { id: string; open?: string[] })
      .flatMap(({ id, open }) => (built.has(id) ? (open ?? []) : [])),
  };
}
/**
 * What the conflicts of a failure put in dispute, as `finalChoice` names what
 * is open: the entries they name, and every check that is to prove one,
 * which nobody could make pass without perhaps picking a side, by every id that
 * asks for the very same command.
 */
export function disputedItems(
  { conflicts }: Pick<VerifyFailure, "conflicts">,
  plan: Pick<InstalledPlan, "phases" | "finalAcceptance">,
  checks: readonly Command[],
): ReadonlySet<string> {
  const entries = new Set(conflicts.flatMap((c) => c.ids));
  const kept = keptPhases(plan);
  const counted = (p: Phase) => countedAcceptance(plan, p, checks);
  const torn = new Set(
    [...entries]
      .flatMap((entry) => proofOf(plan, entry, checks))
      .map(commandIdentity),
  );
  const all = [...checks, ...plan.finalAcceptance, ...kept.flatMap(counted)];
  return new Set([
    ...entries,
    ...all
      .filter((c) => torn.has(commandIdentity(c)))
      .map((c) => checkItem(c.id)),
  ]);
}
/**
 * What no new commit repairs, as `finalChoice` names what is open: what the
 * verifier found to be so and nothing else is open about, the entries that the
 * commits break, the checks that are red for that alone, and those that say
 * nothing of the delivery.
 */
export function beyondCommits({
  gaps,
  history,
  excused,
  noted,
}: VerifyFailure): ReadonlySet<string> {
  const faults = [...history, ...noted.history];
  const short = new Set(gaps.flatMap((g) => (g.beyond ? [] : [g.id])));
  return new Set([
    ...[...gaps.map((g) => g.id), ...faults.flatMap((h) => h.ids)].filter(
      (id) => !short.has(id),
    ),
    ...faults.flatMap((h) => h.checks.map(checkItem)),
    ...excused.flatMap((e) => [e.id, ...e.also].map(checkItem)),
  ]);
}
const realizes = (phase: Phase, entries: ReadonlySet<string>) =>
  [...phase.requirements, ...phase.design, ...phase.decisions].some((e) =>
    entries.has(e),
  );
/** Why no fix phase can do anything about a failure of which nothing is repairable. */
function beyondRepair(failure: VerifyFailure): string {
  const { gaps, conflicts, history, unjudged, excused } = failure;
  const why = [
    ...(history.length
      ? [
          "only a rewrite of the branch's history puts right what is wrong in its commits",
        ]
      : []),
    ...(gaps.some((g) => g.beyond && !faultOf(failure, g))
      ? ["no new commit can undo what is past or meet what cannot be met"]
      : []),
    ...(unjudged.length
      ? ["no fix phase can judge what the verifier left out"]
      : []),
    ...(excused.some((e) => e.cause === "machine")
      ? ["nothing in the code changes what this machine does not let run"]
      : []),
    ...(excused.some((e) => e.cause === "obsolete")
      ? [
          "only a changed plan replaces a command that a decision or a later phase outdated",
        ]
      : []),
  ];
  if (!why.length) return "only a changed spec resolves what is open";
  if (conflicts.length)
    why.unshift("only a changed spec resolves the conflict");
  const last = why.pop();
  return why.length ? `${why.join(", ")}, and ${last}` : String(last);
}
/** What the build does about a failed final acceptance, and why. */
export type FinalChoice = { reason: string } & (
  | { option: "fix"; open: string[] }
  | { option: "unverified" }
);
/**
 * How a build goes on from a failed final acceptance. It asks nobody: the user
 * approved the plan, and nothing here is a choice between two good ways. Either
 * a fix phase is added for what one can still repair, red checks and gaps alike,
 * or the build is finished as unverified, with all that is open in its report.
 *
 * Finished it is when all that is open:
 * - only another spec resolves: a fix phase would have to pick a side, so
 *   nothing in dispute (`disputedItems`) goes into one, and the rest does;
 * - no new commit can put right: what is in the commits that are there, past, or
 *   cannot be met. So what is wrong with nothing else goes into none
 *   (`beyondCommits`);
 * - says nothing of the delivery (`excused`): a machine that did not let a check
 *   run, and a command that a later decision made obsolete;
 * - nobody judged: there is nothing in it to repair, only to look at again;
 * - was handed to a fix phase that this build built, and is open still. That
 *   goes by the ids of the checks, requirements and design points, never by
 *   what the verifier wrote. What that phase was not for may have another;
 * and when the build added its `FIX_PHASES`, or the phase would not validate
 * (`refusal`). So no build adds more than those, whatever its acceptances find.
 */
export function finalChoice(
  failure: VerifyFailure,
  disputed: ReadonlySet<string>,
  { added, tried }: ReturnType<typeof fixesSoFar>,
  refusal: (open: string[]) => string | undefined,
): FinalChoice {
  const committed = beyondCommits(failure);
  const repairable = [
    ...new Set([
      ...failure.regressions.map(checkItem),
      ...failure.gaps.map((g) => g.id),
    ]),
  ].filter((item) => !disputed.has(item) && !committed.has(item));
  const finish = (reason: string): FinalChoice => ({
    option: "unverified",
    reason,
  });
  if (!repairable.length) return finish(beyondRepair(failure));
  const open = repairable.filter((id) => !tried.includes(id));
  if (!open.length)
    return finish(
      `a fix phase of this build was for ${repairable.join(", ")} already, and did not resolve it`,
    );
  if (added >= FIX_PHASES)
    return finish(`this build added its ${FIX_PHASES} fix phases already`);
  const refused = refusal(open);
  if (refused) return finish(`a fix phase does not validate: ${refused}`);
  return {
    option: "fix",
    open,
    reason: `fix phase ${added + 1} of at most ${FIX_PHASES}`,
  };
}

/**
 * The phase final acceptance comes after: the last one done that counts, as the
 * journal has it, else the last of the plan that does.
 */
function lastDone(
  plan: InstalledPlan,
  history: readonly { type: string; data: unknown }[],
): Phase {
  const kept = keptPhases(plan);
  const ended = history.flatMap((e) => {
    const { id, to } = e.data as { id: string; to: string };
    return e.type === "phase" && to === "done"
      ? (kept.find((p) => p.id === id) ?? [])
      : [];
  });
  return (ended.at(-1) ?? kept.at(-1) ?? plan.phases.at(-1)) as Phase;
}
/**
 * The fix phase for `open`, of what a final acceptance found: the red checks
 * (`failing`) and the gaps. Its acceptance is the red commands under the new
 * phase's ids, and for a gap, which no red command shows, those of the phases
 * that realize the entry and count, or else the plan's final ones: the review and the next
 * final acceptance judge the gap itself. It realizes the open entries, and what
 * the phases behind all of it did, bound by the design points they cite that
 * the spec still has: one that nobody judged binds there as one that is met
 * does, and asks for no repair. Of what is `disputed` it cites and proves nothing, and
 * it is told to leave that alone. Nor does it cite or prove what no new commit
 * puts right (`committed`), which nobody could repair or make pass in it.
 */
export function fixPhase(
  plan: InstalledPlan,
  after: string,
  { failing, gaps }: { failing: readonly CheckResult[]; gaps: readonly Gap[] },
  commands: readonly Command[],
  spec: {
    requirements: readonly { id: string }[];
    design: readonly { id: string }[];
  },
  disputed: ReadonlySet<string>,
  committed: ReadonlySet<string> = new Set(),
): AdHocPhase {
  const id = nextPhaseId(plan);
  const ids = failing.map((c) => c.id);
  // A run is told once, and once to be restored.
  const runs = byRun(
    ids,
    Object.fromEntries(
      failing.flatMap((c) => (c.ranAs ? [[c.id, c.ranAs]] : [])),
    ),
  );
  const told = runs.map((run) => run.id);
  const entries = [...new Set(gaps.map((g) => g.id))];
  const kept = keptPhases(plan);
  const realizing = kept.filter((p) => realizes(p, new Set(entries)));
  const counted = (p: Phase) => countedAcceptance(plan, p, commands);
  const owners = kept.filter(
    (p) => realizing.includes(p) || counted(p).some((c) => ids.includes(c.id)),
  );
  const proving = new Set([
    ...ids,
    ...realizing.flatMap(counted).map((c) => c.id),
  ]);
  const last = plan.finalAcceptance.map((c) => c.id);
  // None in dispute: nobody could make it pass without picking a side.
  const passable = commands.filter(
    ({ id }) => ![committed, disputed].some((s) => s.has(checkItem(id))),
  );
  // For want of a better one, whatever can pass: a phase has some check.
  const chosen =
    [
      passable.filter((c) => proving.has(c.id)),
      passable.filter((c) => last.includes(c.id)),
      passable,
    ].find((some) => some.length) ?? [];
  const torn = [...disputed].filter((item) => !item.startsWith(checkItem("")));
  const flat = (value: string) => value.trim().replace(/\s+/g, " ");
  const leaves = (e: string) => disputed.has(e) || committed.has(e);
  const cited = (known: readonly { id: string }[], more: string[]) =>
    [...new Set([...more, ...entries])].filter(
      (e) => known.some((k) => k.id === e) && !leaves(e),
    );
  // Every gap says what it is, whole, since nothing else tells the implementer,
  // and what is missing is often the end of what the verifier saw. What the
  // checks wrote takes the room left, and the goal says so where it is left
  // out: they are run again in the phase.
  const found = [
    ...(ids.length
      ? [
          `Final acceptance on the tip after ${after} found regressions: ${runs.map((run) => runOf(run)).join(", ")} failed, which done phases, the plan or the repository's checks promise.`,
          "Restore each of them without undoing any done phase's own acceptance.",
        ]
      : []),
    ...(entries.length
      ? [
          `Final acceptance on the tip after ${after} found the delivery short of the spec in ${entries.join(", ")}. Deliver what the spec says there, and no more, without undoing any done phase's own acceptance.`,
          ...gaps.map((g) => flat(g.why ? `${g.text}: ${g.why}` : g.text)),
        ]
      : []),
    // The spec that its stages read has these too.
    ...(torn.length
      ? [
          `Only the user can resolve what the spec says in ${torn.join(", ")}: leave what the code does there as it is.`,
        ]
      : []),
  ].join(" ");
  const output = failing
    .filter((c) => told.includes(c.id))
    .map(
      (c) => `${c.id}: ${clip(flat(c.detail) || "failed without output", 300)}`,
    )
    .join(" ");
  const room = 2000 - found.length - 1;
  return {
    title: clip(
      `${entries.length ? "Fix" : "Restore"} ${[...told, ...entries].join(", ")} after ${after}`,
      120,
    ),
    goal: !output
      ? found
      : room > 0
        ? `${found} ${clip(output, room)}`
        : `${found} What the checks wrote is left out here: run them.`,
    acceptance: sharedRuns(chosen).map(({ command }) => ({
      ...command,
      id: copyId(id, command.id),
    })),
    requirements: cited(
      spec.requirements,
      owners.flatMap((p) => p.requirements),
    ),
    decisions: [...new Set(owners.flatMap((p) => p.decisions))].filter(
      (e) => !leaves(e),
    ),
    design: cited(
      spec.design,
      owners.flatMap((p) => p.design),
    ),
  };
}

/** A decision's `source` when the final acceptance after `phase` raised it. */
export function verifySource(phase: string): string {
  return `final acceptance after ${phase}`;
}
/**
 * Records what was `made` of a failed final acceptance as a decision of Orca's
 * own. One that is recorded already is returned as it is.
 */
export function recordFinalChoice(
  repo: Repository,
  key: string,
  after: string,
  failure: VerifyFailure,
  { id, option, open = [], reason, behavior, by }: FinalMade,
): Decision {
  const fix = "Add a fix phase";
  // A run by one of its ids, though the phase is for all of them.
  const same = (item: string) =>
    Object.entries(failure.ranAs ?? {}).some(
      ([id, run]) => checkItem(id) === item && open.includes(checkItem(run)),
    );
  const what = open.filter((item) => !same(item)).join(", ");
  const finish = "Finish the build: the deliverable is unverified";
  return raise(repo, key, {
    question: clip(
      `Final acceptance after ${after} failed: ${failureLine(failure)}`,
    ),
    state: "decided",
    source: verifySource(after),
    options: [fix, finish],
    answer: id,
    decision: option === "fix" ? `${fix} for ${what}` : finish,
    why: clip(reason),
    own: {
      by,
      behavior,
      instead: [option === "fix" ? finish : fix],
      ...(option !== "fix" &&
      failure.regressions.length + failure.excused.length
        ? { about: "check" as const }
        : {}),
    },
  });
}
/** What was made of a failed final acceptance, as its attempt journals it. */
type FinalMade = Made & { open?: string[] };

/**
 * `judged.json` of a final attempt that led to a fix phase: what it came to, for
 * a second look at what was open there should the phase change nothing.
 */
const judgedSchema = Type.Object({
  result: Type.Unknown(),
  /** What it ran or left out (`commandsOf`). */
  commands: Type.Array(Type.String()),
  /** All that had been red by then (`SeenRed.key`), its own included. */
  red: Type.Array(Type.String()),
  /** The entries that were open, and what else was. */
  judge: Type.Array(Type.String()),
  open: Type.Array(openFindingSchema),
});
type Judged = Static<typeof judgedSchema> & {
  result: Static<typeof finalResultSchema>;
};
const judgedOf = (directory: string): Judged => {
  const file = path.join(directory, "judged.json");
  const judged = readJson(file, judgedSchema);
  validate(finalResultSchema, judged.result, file);
  return judged as Judged;
};
/** What an acceptance judges by commands, left out or not: each run with its ids and its time limit. */
const commandsOf = (
  options: Pick<RunOptions, "checks" | "finalChecks">,
  plan: InstalledPlan,
): Judged["commands"] =>
  sharedRuns(finalCommands(options, plan)).map(({ command, ids }) =>
    JSON.stringify([ids, commandIdentity(command), command.timeout]),
  );

const finalResultSchema = Type.Object({
  waived: Type.Array(Type.String()),
  checks: checkResultsSchema,
  // Absent when every check ran.
  notRun: Type.Optional(notRunSchema),
  // Absent when no check was red and then green.
  intermittent: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.String(),
        also: Type.Optional(Type.Array(Type.String())),
        first: Type.String(),
        output: Type.String(),
      }),
    ),
  ),
  assessment: verificationSchema,
});
/**
 * `final-inputs`, once per attempt and before its checks: the digest of
 * what each final check with paths reads at the tip, where git said, and
 * the checks that are not run for it. A resume takes the decision from
 * here, whatever the base or `checks.json` are by then.
 */
interface FinalInputs {
  inputs: Record<string, string>;
  notRun: Static<typeof notRunSchema>;
  /**
   * The failures there had been by then (`SeenRed.key`): what is green in this
   * attempt was so after them. No time says that, since clocks move. Absent in
   * an attempt from before this was kept, which cannot say.
   */
  red?: string[];
}
/** `final-green`: the checks with paths that exited 0 at `commit`, each with its line and what it read. */
interface FinalGreen {
  commit: string;
  checks: Array<{ id: string; line: string; inputs: string }>;
}
/** A command that was red where the delivery was judged (`seenRed`). */
interface SeenRed {
  /** Names this one failure, the same whenever it is read. */
  key: string;
  /** The id it ran under, and those of the same command. */
  ids: string[];
  /** What it runs (`commandRun`); absent where nobody can say, and then it may be any. */
  run?: string;
}
/** Whether `red` may have been `check` itself. */
const wasRed = (red: SeenRed, check: Command): boolean =>
  red.run === undefined ||
  red.ids.includes(check.id) ||
  red.run === commandRun(check);
/** The commands the attempt in `directory` ran, a phase's or a final one's, as it froze them. */
function frozenCommands(directory: string): Command[] {
  const { options } = readJson(
    path.join(directory, "manifest.json"),
    endedManifestSchema,
  );
  const { item, spec } = attemptContract(directory);
  return item
    ? // As a review round takes them (`reviewChecks`): of one id, the item's ran.
      [...item.acceptance, ...options.checks]
    : [
        ...options.checks,
        ...options.finalChecks,
        ...spec.items.flatMap((i) => i.acceptance),
        ...spec.finalAcceptance,
      ];
}
/**
 * What was red in a final acceptance of this objective, in either run, and what
 * a phase was committed with red, by whatever ruling. A record that does not
 * read, or an id whose command is nowhere, may mean any command.
 */
function seenRed(
  repo: Repository,
  key: string,
  report: ObjectiveRecords["report"],
): SeenRed[] {
  const root = loopDir(repo, key);
  const named = (directory: string, ids: readonly string[], prefix: string) => {
    let runs: Array<[string, string]> = [];
    try {
      if (ids.length)
        runs = frozenCommands(directory).map((c) => [c.id, commandRun(c)]);
    } catch {}
    return ids.map((id) => {
      // The first of an id is the one that ran.
      const run = runs.find(([known]) => known === id)?.[1];
      const same = runs.flatMap(([other, line]) =>
        run !== undefined && line === run ? [other] : [],
      );
      return { key: `${prefix}/${id}`, ids: [id, ...same], run };
    });
  };
  return [
    ...finalAttempts(repo, key).flatMap((attempt) => {
      const directory = path.join(root, "final", attempt);
      try {
        const ran = events(directory).flatMap((e) =>
          e.type === "final-ran"
            ? [e.data as { suite: string; result: CheckResult }]
            : [],
        );
        // An attempt from before `final-ran` has its results in this file alone.
        const file = path.join(directory, "verification", "final.json");
        if (!ran.length && fs.existsSync(file))
          for (const result of validate(
            checkResultsSchema,
            JSON.parse(fs.readFileSync(file, "utf8")),
            file,
          ))
            ran.push({ suite: "final", result });
        return ran.flatMap(({ suite, result: { id, ok } }) =>
          ok ? [] : named(directory, [id], `${attempt}/${suite}`),
        );
      } catch {
        return [{ key: attempt, ids: [] as string[] }];
      }
    }),
    ...report.phases.flatMap((phase) => {
      // One without a commit was set aside, and went on with nothing.
      const red = phase.commit
        ? phase.checks.flatMap((c) => (c.passed ? [] : [c.id]))
        : [];
      const last = attemptsOf(repo, key, phase.id).at(-1);
      return named(path.join(root, phase.id, String(last)), red, phase.id);
    }),
  ];
}
/** The final acceptance attempts of an objective, by the name of their directory. */
function finalAttempts(repo: Repository, key: string): string[] {
  const root = path.join(loopDir(repo, key), "final");
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
}
/**
 * The final checks an acceptance of `manifest` does not run, with why:
 * those with `paths` whose inputs at the tip (`checkInputs`) are the inputs
 * at the attempt's base, which the objective so never changed, or the
 * inputs at a commit where the same command line exited 0 in a final
 * acceptance of this objective. Decided once and journaled.
 *
 * An acceptance command that is the very same command (`commandIdentity`), a
 * fix phase's copy among them, is not run with it: all of that is asked of the
 * two alike, and they are left out together or run together.
 *
 * In every doubt the check runs: git that does not answer, a path the tip
 * lacks, no base. So does one that a phase check or a final check that runs is
 * too, by its id or line, or an acceptance command that only looks alike:
 * nothing would be saved. So does one that the baseline names, and one
 * that was red (`seenRed`), under its id or as what it runs, until a later
 * run of its line was green on the inputs it has now: this acceptance may
 * restore a deliverable that is unverified for it, and only a run says that it
 * is green. What else a deliverable is unverified for holds no check back.
 */
export async function unchangedChecks(
  wf: WorkflowContext<OrcaHost>,
  repo: Repository,
  key: string,
  manifest: Manifest,
  {
    plan,
    report,
    baseline,
  }: Pick<ObjectiveRecords, "report" | "baseline"> & {
    plan: InstalledPlan;
  },
  base: Base,
  paths: Record<string, string[]>,
  /** The attempt's (`Contract`): without it an acceptance command always runs. */
  once = true,
): Promise<FinalInputs["notRun"]> {
  const { directory, baseCommit: tip, options } = manifest;
  const decided = events(directory).find((e) => e.type === "final-inputs")
    ?.data as FinalInputs | undefined;
  if (decided) return decided.notRun;
  // A git that failed gives none, and none equals nothing. One that was
  // stopped has not answered at all.
  const inputsAt = async (rev: string, files: readonly string[]) => {
    const digest = await checkInputs(wf.exec, repo.root, rev, files).catch(
      () => undefined,
    );
    wf.signal.throwIfAborted();
    return digest;
  };
  const green = finalAttempts(repo, key).flatMap((attempt) => {
    // A journal that does not read, as of another version, has no pass.
    let history: ReturnType<typeof events> = [];
    try {
      history = events(path.join(loopDir(repo, key), "final", attempt));
    } catch {}
    const began = history.find((e) => e.type === "final-inputs")?.data as
      | FinalInputs
      | undefined;
    return history.flatMap((e) => {
      if (e.type !== "final-green") return [];
      const { commit, checks } = e.data as FinalGreen;
      return checks.map((c) => ({ ...c, commit, after: began?.red ?? [] }));
    });
  });
  const red = seenRed(repo, key, report);
  const acceptance = [
    ...plan.finalAcceptance,
    ...keptPhases(plan).flatMap((p) =>
      countedAcceptance(plan, p, [...options.checks, ...options.finalChecks]),
    ),
  ];
  const known = new Set(baseline.map((b) => b.check));
  // Pairs, and own properties only: an id may be `constructor`.
  const inputs: Array<[string, string]> = [];
  const unchanged: FinalInputs["notRun"] = [];
  for (const check of options.finalChecks) {
    const files = Object.hasOwn(paths, check.id) ? paths[check.id] : [];
    if (!files.length) continue;
    const now = await inputsAt(tip, files);
    if (now === undefined) continue;
    // What it reads is recorded for one that has to run too: its pass
    // counts for a later acceptance. Only leaving it out is held back.
    inputs.push([check.id, now]);
    const identity = commandIdentity(check);
    const same = acceptance.filter(
      (c) => once && commandIdentity(c) === identity,
    );
    const alike = [...options.checks, ...acceptance].some(
      (c) =>
        !same.includes(c) &&
        (c.id === check.id || commandRun(c) === commandRun(check)),
    );
    const asked = [check, ...same];
    if (alike || asked.some((c) => known.has(c.id))) continue;
    const was = red.filter((r) => asked.some((c) => wasRed(r, c)));
    const also = finalCommands(options, plan).flatMap((c) =>
      c.id !== check.id && same.some(({ id }) => id === c.id) ? [c.id] : [],
    );
    const left = { id: check.id, ...(also.length ? { also } : {}) };
    const passed = green.find(
      (g) =>
        g.inputs === now &&
        g.line === commandLine(check) &&
        was.every((r) => g.after.includes(r.key)),
    );
    if (was.length && !passed) continue;
    if ("commit" in base && (await inputsAt(base.commit, files)) === now)
      unchanged.push({
        ...left,
        why: `nothing it reads changed since the base ${base.commit.slice(0, 12)}`,
      });
    else if (passed)
      unchanged.push({
        ...left,
        why: `passed at ${passed.commit.slice(0, 12)} on the same inputs`,
      });
  }
  // Of two final checks that are one command, both are left out or neither.
  const runs = new Set(
    options.finalChecks
      .filter((c) => !unchanged.some((left) => left.id === c.id))
      .map(commandIdentity),
  );
  const notRun = unchanged.filter(({ id }) => {
    const check = options.finalChecks.find((c) => c.id === id);
    return check && !runs.has(commandIdentity(check));
  });
  event(directory, "final-inputs", {
    inputs: Object.fromEntries(inputs),
    notRun,
    red: red.map((r) => r.key),
  });
  return notRun;
}
/** The ref and what else `inspection-restored` says, of the attempt at `directory`. */
const restoredOf = (directory: string): RestoredWork | undefined =>
  events(directory).find((e) => e.type === "inspection-restored")?.data as
    | RestoredWork
    | undefined;
/** What was taken out, and the step whose reviewer or inspector left it there. */
type RestoredWork = SavedWork & {
  step: string;
  /** The files it changes; an Orca before this one did not say them. */
  files?: string[];
};
/**
 * Says in the chat, once, and in the objective's report, that the worktree was
 * put back after `during`, the review or the inspection of the attempt at
 * `directory`, and how to get back what was taken out: it may be the user's,
 * who works there too. Only once the worktree is the checked one: also as an
 * attempt goes on that was cut off before this was said.
 */
function tellRestored(
  { host: { pi, ctx } }: WorkflowContext<OrcaHost>,
  repo: Repository,
  key: string,
  directory: string,
  during = "the final inspection",
): void {
  const saved = restoredOf(directory);
  if (!saved) return;
  const { files = [] } = saved;
  const changed = files.length
    ? `: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`
    : "";
  const what = `Files in the worktree changed during ${during}${changed}.`;
  const back = `The agent may have changed them, or you: nothing is lost. See the changes with git show ${saved.ref}${saved.staged ? ` (what was only staged: git show ${stagedRef(saved.ref)})` : ""}, and once the build has ended bring a file back with git restore --source=${saved.ref} -- <file>`;
  const report = loadReport(repo, key);
  const line = `${what} They were taken out of it. ${back}`;
  if (!report.takenOut?.includes(line))
    saveReport(repo, key, {
      ...report,
      takenOut: [...(report.takenOut ?? []), line],
    });
  const id = `inspection-restored:${path.basename(directory)}:${saved.commit}`;
  if (!objNoticed(ctx, id))
    objNotice(
      pi,
      `${what} The checked version is back there, and it is looked at once more.\n${back}`,
      "warning",
      id,
    );
}
/**
 * What `git status` shows of the worktree at `cwd`: each line's path and its
 * two letters. A path may have two lines, as one staged for removal that is
 * still there.
 */
async function shownWork(
  exec: Exec,
  cwd: string,
): Promise<Array<[file: string, letters: string]> | undefined> {
  const status = await exec.exec(
    "git",
    ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"],
    { cwd },
  );
  if (status.code !== 0) return undefined;
  return status.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => [entry.slice(3), entry.slice(0, 2)]);
}
/** Whether the index at `cwd` is exactly `tree`; one with conflicts is none. */
async function indexIs(exec: Exec, cwd: string, tree: string) {
  const written = await exec.exec("git", ["write-tree"], { cwd });
  return written.code === 0 && written.stdout.trim() === tree;
}
/**
 * Whether what differs in the worktree at `cwd` from the checked `tree` is
 * plain work in files, made since the reviewer or inspector began at `since`:
 * only that is taken out. In every doubt it is not, nothing is saved or
 * moved, and the build stops as it did before:
 * - Nothing of git's own may be under way there (a merge, a rebase): its
 *   state is not in the files, and would be left behind without them.
 * - No file of the index may carry a flag (assumed unchanged, skipped): the
 *   candidate was checked with it, and the index is replaced whole.
 * - The index must be the checked tree, as a phase under review has it
 *   staged: it is replaced whole, and which changes the user chose for a
 *   commit is in no file.
 * - No `.gitignore` may have changed, and no file that differs may be older
 *   than the inspection: such a one was there when the candidate was
 *   checked, ignored by a rule or hidden by a flag that is gone now, and is
 *   nobody's work of this moment.
 */
async function plainWork(
  exec: Exec,
  cwd: string,
  tree: string,
  since: number,
): Promise<boolean> {
  const git = integrationGit(exec, cwd);
  if (!(await indexIs(exec, cwd, tree))) return false;
  for (const marker of [
    ...["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"],
    ...["rebase-merge", "rebase-apply", "sequencer"],
  ]) {
    const file = await git.run(["rev-parse", "--git-path", marker]);
    if (fs.existsSync(path.resolve(cwd, file))) return false;
  }
  const flagged = await exec.exec("git", ["ls-files", "-v", "-z"], { cwd });
  if (
    flagged.code !== 0 ||
    flagged.stdout.split("\0").some((entry) => entry && !entry.startsWith("H "))
  )
    return false;
  const shown = await shownWork(exec, cwd);
  if (!shown) return false;
  // Linux stamps a file with the time of its last tick, up to 10 ms ago. And
  // a file system may keep its times by the second: only a time that has no
  // part of one is compared so.
  const from = since - 20;
  const before = (time: number) =>
    time < (time % 1000 ? from : Math.floor(from / 1000) * 1000);
  for (const [file, letters] of shown) {
    const fresh = letters === "??";
    // Staged alone: it is as it was checked.
    if (letters[1] === " ") continue;
    if (path.basename(file) === ".gitignore") return false;
    const stat = fs.lstatSync(path.join(cwd, file), { throwIfNoEntry: false });
    // What is gone has no time, and nothing to keep.
    if (!stat && !fresh) continue;
    if (
      !stat ||
      before(stat.mtimeMs) ||
      (fresh && stat.birthtimeMs > 0 && before(stat.birthtimeMs))
    )
      return false;
  }
  return true;
}
/**
 * Whether commit `kept`, the work of the worktree at `cwd` on the checked
 * tree `base`, has all that is taken out with it, and nothing else:
 * - A file must be kept byte for byte. A clean filter of the repository, or
 *   a conversion of line ends, keeps another content than the file has. A
 *   link is kept as it is, and what is gone has nothing to keep.
 * - Every path must be one that `git status` shows: one that it hides was so
 *   when the candidate was checked, and belongs to it. None may be staged
 *   by now, as before the save (`plainWork`).
 */
async function keptWhole(
  exec: Exec,
  cwd: string,
  base: string,
  kept: string,
): Promise<boolean> {
  const git = integrationGit(exec, cwd);
  const lines = await shownWork(exec, cwd);
  if (!lines) return false;
  // Staged while it was saved: which changes were chosen is on no ref.
  if (!(await indexIs(exec, cwd, base))) return false;
  const shown = new Set(lines.map(([file]) => file));
  const raw = await git.run([
    ...["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev"],
    ...[base, kept],
  ]);
  const fields = raw.split("\0");
  const files: Array<{ file: string; blob: string }> = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , blob, state] = fields[i].split(" ");
    const file = fields[i + 1];
    if (!shown.has(file)) return false;
    if (state !== "D" && mode !== "120000") files.push({ file, blob });
  }
  // By the hundred: a product may have written any number of them.
  for (let i = 0; i < files.length; i += 100) {
    const some = files.slice(i, i + 100);
    const hashed = await exec.exec(
      "git",
      ["hash-object", "--no-filters", "--", ...some.map((f) => f.file)],
      { cwd },
    );
    if (
      hashed.code !== 0 ||
      hashed.stdout.trim() !== some.map((f) => f.blob).join("\n")
    )
      return false;
  }
  return true;
}
/**
 * Puts the worktree at `cwd` back to what was checked, a phase's staged change
 * or the finished commit, after the reviewer or inspector of `step` left it
 * otherwise. Whatever was there is kept first, on a ref of its own
 * (`saveWork`): the user may have edited at the same moment, and what
 * is theirs cannot be told from the inspector's. False, with nothing changed,
 * where it cannot be done so that nothing is lost: the branch or its tip
 * moved, which nothing here resets, what is there is not plain work in files
 * of this inspection (`plainWork`, `keptWhole`), or git sees no work to keep.
 */
async function restoreChecked(
  wf: WorkflowContext<OrcaHost>,
  key: string,
  { directory, targetRef }: Manifest,
  cwd: string,
  candidate: Candidate,
  step: string,
): Promise<boolean> {
  const git = integrationGit(wf.exec, cwd);
  const moved = async () =>
    (await git.run(["rev-parse", "HEAD"])) !== candidate.head ||
    (await git.run(["rev-parse", "--symbolic-full-name", "HEAD"])) !==
      targetRef;
  // When the inspector got the worktree, as the journal has it.
  const began = events(directory).findLast(
    (e) => e.type === "stage" && (e.data as { key: string }).key === step,
  )?.at;
  if (
    !began ||
    (await moved()) ||
    !(await plainWork(wf.exec, cwd, candidate.tree, Date.parse(began)))
  )
    return false;
  let saved: SavedWork | undefined;
  try {
    saved = await saveWork(wf.exec, cwd, {
      base: candidate.head,
      ref: `refs/orca/${key}/inspection-${candidate.head.slice(0, 12)}`,
      message: `Taken out of the worktree after it was judged\n\n${step} of objective ${key}, at ${candidate.head}, left these changes there.`,
    });
    if (!saved) return false;
    // Looked at right before anything is moved: what the ref has is all that
    // is taken out, and a commit made meanwhile is not to be undone in the
    // files. The ref stays where either is not so: nothing removes one.
    if (
      !(await keptWhole(wf.exec, cwd, candidate.tree, saved.commit)) ||
      (await moved())
    )
      return false;
    const taken = await git.run([
      ...["diff", "--name-only", "-z", "--no-renames"],
      ...[candidate.tree, saved.commit],
    ]);
    const files = taken.split("\0").filter(Boolean);
    event(directory, "inspection-restored", { ...saved, step, files });
    await moveWork(wf.exec, cwd, saved.commit, candidate.tree, saved.staged);
  } catch (error) {
    wf.signal.throwIfAborted();
    throw new ManualRecovery(
      `Whoever judged the work (${step}) changed files in the worktree, and ${saved ? `they could not be put back (what was there is on ${saved.ref})` : "what is there could not be kept"}: ${errorMessage(error)}. Inspect and restore the checked state, then /obj start.`,
    );
  }
  return true;
}
interface FinalRun {
  repo: Repository;
  key: string;
  manifest: Manifest;
  agent: StageRunner;
  pause?: Pause;
  checks: readonly RepoCheck[];
}
/**
 * The step of the inspection. Another name than an older Orca's, whose
 * inspector was asked in another way: a step replays only with its input.
 */
const INSPECTION = "final/appraisal";
/** Whether the inspector of an attempt that led to a fix phase answered as one does here. */
const inspectedHere = (directory: string) =>
  events(directory).some(
    (e) =>
      e.type === "stage-completed" &&
      (e.data as { key: string }).key.startsWith(INSPECTION),
  );
/**
 * The loop's final acceptance once the last phase is done, on the objective
 * worktree's committed tip: `finalCommands`, those that were red once more,
 * then the `verify` agent against the objective and its decisions. A check
 * that is green the second time passed, and is said to be intermittent
 * wherever the acceptance is told. A red check that was accepted
 * (`acceptedFinally`) is handed to the agent as accepted. What a failure leads
 * to is settled after it (`finalChoice`).
 */
function finalWorkflow(run: FinalRun) {
  return defineWorkflow({
    name: "loop-final-v3",
    description: "An objective's final acceptance, after its last phase",
    args: nullArgs,
    result: finalResultSchema,
    phases: [],
    async run(wf: WorkflowContext<OrcaHost>) {
      const { repo, key, manifest } = run;
      const runtime = new Runtime(wf, manifest, run.agent, key, run.pause);
      const records = loadRecords(repo, key);
      const plan = records.plan;
      if (!plan) throw new Error("No plan installed");
      const cwd = records.objective.worktree;
      // First: a resume compares with what this attempt began with.
      const base = await attemptBase(wf, repo, records, manifest);
      await runtime.provision("final", cwd, "reused");
      const contract = attemptContract(manifest.directory);
      const { spec, paths } = contract;
      const once = contract.once === true;
      // What this one takes over, but for what was open there.
      const earlier =
        contract.again === undefined
          ? undefined
          : path.join(path.dirname(manifest.directory), contract.again);
      // Nothing where the base moved: what was left out, and what is accepted as
      // red, went by it, so all of it runs.
      const before =
        earlier && digest(frozenBase(earlier)) === digest(base)
          ? judgedOf(earlier)
          : undefined;
      // The phase that changed nothing: the one that `earlier` did not have.
      const judgedThen = before
        ? attemptContract(earlier as string).spec.items.map((i) => i.id)
        : [];
      const after = spec.items.find((i) => !judgedThen.includes(i.id))?.id;
      // What was red by now, for a resume (`finalAttempt`).
      if (
        before &&
        !events(manifest.directory).some((e) => e.type === "final-inputs")
      )
        event(manifest.directory, "final-inputs", {
          inputs: {},
          notRun: before.result.notRun ?? [],
          red: seenRed(repo, key, records.report).map((r) => r.key),
        } satisfies FinalInputs);
      const notRun = before
        ? (before.result.notRun ?? [])
        : paths
          ? await unchangedChecks(
              wf,
              repo,
              key,
              manifest,
              { ...records, plan },
              base,
              paths,
              once,
            )
          : [];
      const commands = finalCommands(manifest.options, plan, notRun);
      /** Its result there, which stands where it was green or proven red at the base. */
      const known = (id: string): CheckResult | undefined =>
        before?.result.checks.find((c) => c.id === id);
      const waivedBefore = (id: string) => before?.result.waived.includes(id);
      // Nor is one run again that only the commits fail: they are the same.
      const committed = (id: string) =>
        before?.result.assessment.history.some((h) => h.checks?.includes(id));
      const runs = sharedRuns(commands, once).filter(
        ({ ids }) =>
          !ids.some(committed) &&
          !ids.every((id) => known(id)?.ok || waivedBefore(id)),
      );
      const candidate = await runtime.candidate(
        "final/checks",
        cwd,
        manifest.baseCommit,
        true,
      );
      // A suite of checks as a step: in the objective's turn, on the branch
      // and the tree that `candidate` is. Each command's result is journaled
      // as it ends (`final-ran`), and a suite that was cut off goes on after
      // the last of them: run from its start, a check that was red before
      // the cut could be green now, with nothing to say that it was ever
      // red, or get a third run after its second.
      // The steps are not `final/checks`, whose input an older Orca made
      // of commands that ran once for each id. What it ran counts all the same.
      const checked = (id: string, file: string, suite: SharedRun[]) =>
        runtime.retry(
          {
            id,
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
          {
            manifest: runtime.identity,
            cwd,
            commands: suite.map((run) => run.command),
          },
          async () => {
            await runtime.assertCandidate(cwd, candidate);
            const had = events(manifest.directory).flatMap((e) => {
              const ran = e.data as { suite: string; result: CheckEvidence };
              return e.type === "final-ran" && ran.suite === file
                ? [ran.result]
                : [];
            });
            const left = suite
              .map((run) => run.command)
              .filter((c) => !had.some((r) => r.id === c.id));
            return runtime.commands(cwd, left, file, candidate, {
              had,
              ran: (result) =>
                event(manifest.directory, "final-ran", { suite: file, result }),
            });
          },
        );
      const firstRuns = sharedResults(
        runs,
        runs.length ? await checked("final/runs", "final", runs) : [],
      );
      const first = commands.flatMap(
        (c) => firstRuns.get(c.id) ?? known(c.id) ?? [],
      );
      const accepted = acceptedFinally(records);
      const asAtBase = async (check: CheckResult): Promise<boolean> => {
        const command = commands.find((c) => c.id === check.id);
        if (!command) throw new Error(`Missing check command ${check.id}`);
        return (
          "commit" in base &&
          (await runtime.matchesBase(
            repo,
            key,
            base.commit,
            command,
            check as CheckEvidence,
            "final",
          ))
        );
      };
      const { directory } = manifest;
      // A red check may be the machine's and not the delivery's: a display
      // asleep, a port taken. So each is run once more, here, before anybody
      // judges it, and only one that is red both times is a failure. Not one
      // that fails as it is accepted to, at the base: that is no surprise.
      // Which ones is decided once: a resume runs those and no others.
      let again = (
        events(directory).find((e) => e.type === "final-again")?.data as
          | { ids: string[] }
          | undefined
      )?.ids;
      // Nor one that an earlier acceptance found to be out of date.
      const obsolete = obsoleteChecks(repo, key).flat();
      // None in a second look: what is red there was run twice before.
      if (!again && !before && first.some((c) => !c.ok)) {
        again = [];
        for (const check of first)
          if (
            !check.ok &&
            !commands.some((c) => c.id === check.id && isEnded(obsolete, c)) &&
            !(accepted.has(check.id) && (await asAtBase(check)))
          )
            again.push(check.id);
        event(directory, "final-again", { ids: again });
      }
      // In the suite's order, and after all of it: what a check builds on is
      // still there, since nothing but ignored files may have changed. Once
      // for all the ids of a run, whichever of them it is run again for.
      const twice = runs.filter(({ ids }) =>
        ids.some((id) => again?.includes(id)),
      );
      const second = twice.length
        ? sharedResults(
            twice,
            await checked("final/runs/again", "final-again", twice),
          )
        : new Map<string, CheckResult>();
      // Where the red run is that a green one took the place of: in a second
      // look the last one of the attempt before it.
      const ran = path.join((before && earlier) ?? directory, "verification");
      const ranAgain = path.join(ran, "final-again.json");
      const firstOutput =
        before && fs.existsSync(ranAgain)
          ? ranAgain
          : path.join(ran, "final.json");
      // The second run is the result, green or red.
      const results = first.map((check) => second.get(check.id) ?? check);
      const green = first.flatMap((check) => {
        // What was red: here, or before the fix phase that changed nothing.
        const was = before ? known(check.id) : check;
        const now = before ? check : second.get(check.id);
        if (!was || was.ok || check.ranAs || !now?.ok) return [];
        const { killed, code } = was as CheckEvidence;
        const also = first.flatMap((c) => (c.ranAs === check.id ? [c.id] : []));
        return [
          {
            id: check.id,
            ...(also.length ? { also } : {}),
            first: killed ? "ran out of time" : `ended with exit code ${code}`,
            // All that the first run printed, which no result has any more.
            output: path.relative(objectiveDir(repo, key), firstOutput),
          },
        ];
      });
      const intermittent = [...(before?.result.intermittent ?? []), ...green];
      // What was green on which inputs, for a later acceptance to go by. An
      // attempt cut off before this writes it as it resumes, from the same
      // results; one that is never resumed leaves none, and the check runs.
      // By the first run alone: a check that was red and then green on the
      // same inputs has shown that they do not decide it, so it runs again.
      const read = (
        events(manifest.directory).find((e) => e.type === "final-inputs")
          ?.data as FinalInputs | undefined
      )?.inputs;
      // Nor does any check with the line of a red one leave a pass, whatever
      // its id or what it read: a later acceptance goes by the line.
      const red = new Set(
        commands.flatMap((command) =>
          first.some((r) => r.id === command.id && !r.ok)
            ? [commandRun(command)]
            : [],
        ),
      );
      if (
        read &&
        !events(manifest.directory).some((e) => e.type === "final-green")
      )
        event(manifest.directory, "final-green", {
          commit: manifest.baseCommit,
          checks: commands.flatMap((command) =>
            Object.hasOwn(read, command.id) &&
            !red.has(commandRun(command)) &&
            first.some((r) => r.id === command.id && r.ok)
              ? [
                  {
                    id: command.id,
                    line: commandLine(command),
                    inputs: read[command.id],
                  },
                ]
              : [],
          ),
        } satisfies FinalGreen);
      // Asked once for each result: one that was not run again is known.
      for (const check of results)
        if (
          !check.ok &&
          accepted.has(check.id) &&
          !(waivedBefore(check.id) && !firstRuns.has(check.id)) &&
          !(await asAtBase(check))
        )
          accepted.delete(check.id);
      const waived = results.flatMap((c) =>
        !c.ok && accepted.has(c.id)
          ? [{ check: c.id, why: accepted.get(c.id) as string }]
          : [],
      );
      // Read once: a resume hands the inspector what the attempt began with.
      const frozen = () =>
        events(directory).find((e) => e.type === "builder-reports")?.data as
          | { reports: BuilderReport[] }
          | undefined;
      if (!frozen())
        event(directory, "builder-reports", {
          reports: builderReports(repo, key, plan),
        });
      const reports = frozen()?.reports ?? [];
      const context: InspectionContext = {
        spec,
        checks: results as CheckEvidence[],
        commit: manifest.baseCommit,
        // The lines that ran, a repository's own checks too: no trial is one.
        // As a shell reads them back, since the inspector has one.
        ran: commands.map((c) => ({ id: c.id, line: agentCheck(c).run })),
        // Where the whole change begins, when git said.
        ...("commit" in base ? { base: base.commit } : {}),
        // Only when a red check is an accepted one.
        ...(waived.length ? { accepted: waived } : {}),
        // Only when a check was left out.
        ...(notRun.length ? { notRun } : {}),
        // Only when a check was red, and green when it was run again.
        ...(intermittent.length
          ? {
              intermittent: intermittent.map(({ output: _, ...told }) => told),
            }
          : {}),
        // Only when an implementer left one.
        ...(reports.length ? { reports } : {}),
        ...(contract.own ? { own: contract.own } : {}),
        // Only in a second look: what was open, and the phase that was for it.
        ...(before
          ? {
              judge: before.judge,
              open: before.open,
              after,
            }
          : // Only when phases were committed with something open.
            contract.open?.length
            ? { open: contract.open }
            : {}),
      };
      // An attempt that was cut off after the worktree was put back, and
      // before that was said: it is the checked one here, by `candidate`.
      tellRestored(wf, repo, key, directory);
      // The inspection after the worktree was put back is a step of its own,
      // with its own attempts: the one of `step` that changed it never
      // completed.
      const brief = manifest.brief.content;
      const request = path.join(directory, "request");
      const inspect = async (step: string, context: InspectionContext) => {
        // Written from the step's own input, so a resume finds the same.
        for (const { file, text } of inspectionFiles(brief, context)) {
          const target = path.join(request, file);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          atomicText(target, text);
        }
        return withoutUnread(
          await runtime.stage(
            "verify",
            restoredOf(directory)?.step === step ? `${step}/again` : step,
            cwd,
            context,
            verificationSchema,
            (context) => inspectionPrompt(brief, context, request),
          ),
        );
      };
      const inspected = async (
        step: string,
        context: InspectionContext,
      ): Promise<Assessment> => {
        try {
          return await inspect(step, context);
        } catch (error) {
          // Once per attempt: an inspector that changes the worktree again
          // ends the build as any other change of the candidate does.
          if (
            !(error instanceof InspectorChanged) ||
            wf.signal.aborted ||
            restoredOf(directory) ||
            !(await restoreChecked(wf, key, manifest, cwd, candidate, step))
          )
            throw error;
          tellRestored(wf, repo, key, directory);
          return await inspect(step, context);
        }
      };
      // Nothing is left to look at once every command that was red is green.
      const settledByRuns =
        before &&
        !before.judge.length &&
        !before.open.length &&
        [...firstRuns.values()].every((c) => c.ok);
      let assessment = settledByRuns
        ? before.result.assessment
        : await inspected(INSPECTION, context);
      if (before && !settledByRuns)
        assessment = lookedAgain(
          before.result.assessment,
          assessment,
          before.judge,
          before.open,
        );
      // An inspection that went on for long may have lost part of the spec by
      // the time it answers. What it says nothing of, or could not read any
      // more, is asked for once more, of an agent that begins anew, with the
      // same request. What that one leaves out too stays so
      // (`VerifyFailure.unjudged`).
      const { requirements, direction, constraints } = brief;
      const judge = leftOut(
        assessment,
        [...requirements, ...direction, ...constraints].map((e) => e.id),
      );
      // A second look is one: what it leaves out stays as it was.
      if (judge.length && !before) {
        const { open: _, ...rest } = context;
        assessment = withRest(
          assessment,
          await inspected(`${INSPECTION}/rest`, { ...rest, judge }),
          judge,
        );
      }
      await runtime.assertCandidate(cwd, candidate);
      if (!results.length && !notRun.length)
        throw new Error("Final acceptance returned no evidence");
      return {
        waived: [...accepted.keys()],
        checks: results,
        ...(notRun.length ? { notRun } : {}),
        ...(intermittent.length ? { intermittent } : {}),
        assessment,
      };
    },
  });
}
/**
 * The directory the final acceptance on `tip` runs under: the latest
 * attempt on it while that one is not concluded (it was interrupted), else a
 * new one, which runs all of it again.
 * An interrupted attempt that froze another contract than `contract`, the
 * one an attempt created now would freeze, is left behind: its brief and
 * spec are of another intent, or of a plan whose final checks have changed
 * since, and its steps would not replay. So is one whose verifier answered in
 * a step of an older Orca (any but `INSPECTION`), one that took another set of
 * decisions for the build's own, and one since whose beginning something was
 * red elsewhere: it would settle the deliverable by what it left out, or ran,
 * before that.
 */
function finalAttempt(
  repo: Repository,
  key: string,
  tip: string,
  contract: Contract,
  report: ObjectiveRecords["report"],
): string {
  const root = path.join(loopDir(repo, key), "final");
  const prefix = `${tip.slice(0, 12)}-`;
  const attempt = (n: number) => path.join(root, `${prefix}${n}`);
  const last = finalAttempts(repo, key)
    .filter(
      (name) =>
        name.startsWith(prefix) &&
        /^[1-9][0-9]*$/.test(name.slice(prefix.length)),
    )
    .map((name) => Number(name.slice(prefix.length)))
    .sort((a, b) => a - b)
    .at(-1);
  if (last === undefined) return attempt(1);
  const identity = ({ spec, intent }: Partial<Contract>) =>
    digest({ spec, intent });
  const asked = ({ own, open }: Partial<Contract>) =>
    JSON.stringify([own, open]);
  const file = path.join(attempt(last), "contract.json");
  const frozen = fs.existsSync(file) ? readJson(file, contractSchema) : {};
  const journal = events(attempt(last));
  /**
   * Whether something was red since it began, in another acceptance or as a phase
   * was committed. One that does not say what it knew goes on, as before, but
   * for a second look: what that takes over was known by the first.
   */
  const outdated = () => {
    const { again } = frozen as Partial<Contract>;
    const known =
      (
        journal.find((e) => e.type === "final-inputs")?.data as
          | FinalInputs
          | undefined
      )?.red ??
      (again && judgedOf(path.join(root, again)).red);
    return (
      known !== undefined &&
      seenRed(repo, key, report).some(
        ({ key: red }) =>
          !known.includes(red) && !red.startsWith(`${prefix}${last}/`),
      )
    );
  };
  return journal.some(
    (e) =>
      e.type === "final-concluded" ||
      // Whatever was decided on what that one found is not what an
      // inspection here finds. One that never answered is only asked anew.
      (e.type === "stage-completed" &&
        !(e.data as { key: string }).key.startsWith(INSPECTION)),
  ) ||
    // Nor does a second look take over what such a one answered.
    ((frozen as Partial<Contract>).again !== undefined &&
      !inspectedHere(
        path.join(root, (frozen as Partial<Contract>).again as string),
      )) ||
    identity(frozen as Partial<Contract>) !== identity(contract) ||
    // One of the build's decisions is the user's by now, or phases were
    // committed with something else. An older Orca's says neither, and goes on.
    ((frozen as Partial<Contract>).once &&
      asked(frozen as Partial<Contract>) !== asked(contract)) ||
    outdated()
    ? attempt(last + 1)
    : attempt(last);
}

/**
 * The attempt whose word a new final attempt in `directory` takes over but for
 * what was open there, by its name: the one right before it on this tip, when
 * the fix phase that it led to changed nothing, and nothing else did either.
 * The checks would say the same and the inspector would judge the same tree
 * from the start. In every doubt none, and all of it runs.
 */
function secondLook(
  repo: Repository,
  key: string,
  tip: string,
  directory: string,
  contract: Contract,
  plan: InstalledPlan,
  options: RunOptions,
  report: ObjectiveRecords["report"],
): string | undefined {
  const [, prefix, n] = /^(.*-)([0-9]+)$/.exec(path.basename(directory)) ?? [];
  const name = `${prefix}${Number(n) - 1}`;
  const before = path.join(path.dirname(directory), name);
  if (!fs.existsSync(path.join(before, "judged.json"))) return undefined;
  if (!inspectedHere(before)) return undefined;
  const was = attemptContract(before);
  if (
    was.intent !== contract.intent ||
    // An older Orca's has a result for each id.
    was.once !== contract.once ||
    // What phases were committed with is asked of a whole inspection.
    JSON.stringify(was.open) !== JSON.stringify(contract.open) ||
    // What was left out went by these.
    JSON.stringify(was.paths) !== JSON.stringify(contract.paths)
  )
    return undefined;
  const judged = judgedOf(before);
  const known = new Set(was.spec.items.map((i) => i.id));
  const added = contract.spec.items.filter((i) => !known.has(i.id));
  // But for the added phase, and that its checks prove a requirement too.
  const told = ({ items, requirements, ...spec }: Spec) =>
    digest({
      ...spec,
      items: items.filter((i) => known.has(i.id)),
      requirements: requirements.map(({ id, text }) => ({ id, text })),
    });
  if (
    added.length !== 1 ||
    // Whatever the inspector was told is as it was, to the word.
    told(contract.spec) !== told(was.spec) ||
    seenRed(repo, key, report).some((r) => !judged.red.includes(r.key)) ||
    JSON.stringify(judged.commands) !==
      JSON.stringify(commandsOf(options, plan))
  )
    return undefined;
  const [{ id }] = added;
  if (plan.phases.find((p) => p.id === id)?.source !== "verify")
    return undefined;
  const last = attemptsOf(repo, key, id).at(-1);
  const nothing = events(path.join(loopDir(repo, key), id, String(last))).some(
    (e) =>
      e.type === "already-satisfied" &&
      (e.data as { commit: string }).commit === tip,
  );
  return nothing ? name : undefined;
}

/**
 * The report line of `phase` after an attempt: rounds, repairs, declines
 * (the repair's and the rulings'), the last review's unresolved findings (none a
 * ruling settled, but those it left open) and checks (a red one marked with the `baseline` entry
 * or the phase ruling that accepted it), the decisions it realizes and those its rulings and readings
 * recorded, and the attempt's usage: the tokens of the sessions its workflow
 * journals refer to, read from their recordings under the log root `logs`.
 */
function checkOutputs(directory: string, root: string) {
  return events(directory).flatMap((e) => {
    if (e.type !== "check-output") return [];
    const output = e.data as { check: string; directory: string };
    return [
      { check: output.check, directory: path.relative(root, output.directory) },
    ];
  });
}
export function phaseReport(
  phase: Phase,
  decisions: readonly Decision[],
  directory: string,
  executor: Executor = LOOP,
  logs: string | undefined = logRoot(),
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
          reused?: boolean;
        },
    );
  // The findings the report lists, fixed since or not: a round after the
  // minor pass has none of its own, and one without a change the controller's.
  const found =
    reviews.findLast((r) => !r.unreviewed || r.findings.length)?.findings ?? [];
  const declines = new Map<string, Decline>();
  for (const review of reviews)
    for (const d of review.declines ?? []) declines.set(d.finding, d);
  // What a ruling declined is settled, whatever the last review says of it, but
  // where it left the finding open.
  const settled = new Set<string>();
  const open = new Set<string>();
  // The checks a ruling accepted red for this phase only.
  const carried = new Set<string>();
  for (const e of history)
    if (e.type === "ruling" && (e.data as { key: string }).key === phase.id) {
      const data = e.data as {
        declines?: Decline[];
        open?: boolean;
        accepted?: AcceptedCheck[];
      };
      for (const d of data.declines ?? []) {
        declines.set(d.finding, d);
        settled.add(d.finding);
        if (data.open) open.add(d.finding);
      }
      for (const a of data.accepted ?? [])
        if (a.scope === "phase") carried.add(a.check);
    }
  const mark = (c: { id: string; ok: boolean }) => {
    // One accepted for the phase alone failed in another way than its baseline
    // entry: it lowers the deliverable, whatever that entry covers.
    if (!c.ok && carried.has(c.id))
      return { id: c.id, passed: false, accepted: true };
    const known = c.ok
      ? undefined
      : baseline.findLast((b) => b.check === c.id)?.id;
    return { id: c.id, passed: c.ok, ...(known ? { known } : {}) };
  };
  const outputs = checkOutputs(directory, path.resolve(directory, "../../.."));
  const last = reviews.at(-1);
  const prefix = `${phase.id} `;
  const own = inForce(decisions)
    .filter((d) => d.source.startsWith(prefix))
    .map((d) => d.id);
  // No usage line unless some agent reported its tokens: an attempt whose
  // agents all failed before reporting did not use zero.
  // The attempt's agents are the sessions its workflow journals name, each
  // counted once however often a resumed journal repeats it.
  const recorded = recordedAgents(logs, attemptSessions(directory));
  const spent = sumUsage(recorded);
  // The phase's implementer sessions, each recording counted once: one
  // unless a failed turn, a crash or a reload made the phase open another.
  const implementers = recorded.filter(
    (agent) => agent.name === implementAgent.name && agent.turns !== undefined,
  );
  const usage = spent.reported > 0 ? { usage: spent.total } : {};
  return {
    id: phase.id,
    ...(outputs.length ? { outputs } : {}),
    executor,
    ...(phase.commit ? { commit: phase.commit } : {}),
    decisions: [...new Set([...phase.decisions, ...own])],
    // Those a reviewer was asked for.
    rounds: reviews.filter((r) => !r.unreviewed && !r.reused).length,
    repairs: history.filter(
      (e) =>
        e.type === "stage-completed" &&
        (e.data as { key: string }).key.startsWith(`${phase.id}/repair/`),
    ).length,
    ...(implementers.length
      ? {
          implementer: {
            sessions: implementers.length,
            turns: implementers.reduce((sum, a) => sum + (a.turns ?? 0), 0),
          },
        }
      : {}),
    declines: [...declines.values()],
    unresolved: [
      ...found.filter((f) => f.disposition !== "fixed" && !settled.has(f.id)),
      ...[...open].flatMap(
        (id) =>
          reviews
            .findLast((r) => r.findings.some((f) => f.id === id))
            ?.findings.filter((f) => f.id === id) ?? [],
      ),
    ],
    checks: (last?.checks ?? []).map(mark),
    ...usage,
  };
}
/**
 * The stop whose "commit anyway" ruling the attempt's commit came from, if one
 * did: where git refused that commit, a later round's was made.
 */
function committedAnyway(
  directory: string,
  phase: string,
): { stop: string; round: number; kind: string } | undefined {
  const refused = new Set<string>();
  const anyway: Array<{ stop: string; round: number; kind: string }> = [];
  for (const { type, data } of events(directory)) {
    if ((data as { key?: string }).key !== phase) continue;
    if (type === "commit-refused") refused.add((data as { site: string }).site);
    if (type === "ruling" && (data as { ruling: string }).ruling === "commit")
      anyway.push(data as (typeof anyway)[number]);
  }
  return anyway.findLast((r) => !refused.has(`round-${r.round}`));
}

/**
 * The decisions of Orca's own that led to the work the attempt at `directory`
 * ends with: its own, but for a commit that was refused, and those that came
 * with the work of an earlier attempt, where that was put back. What an attempt
 * that began clean left behind stays where it is.
 */
function ledHere(
  repo: Repository,
  key: string,
  phase: string,
  directory: string,
): string[] {
  const made = new Set(
    events(directory).flatMap(({ type, data }) =>
      type === "decision-made" ? [(data as { id: string }).id] : [],
    ),
  );
  const back = returnedTo(directory);
  const added = journalEvents(repo, key)
    .filter((e) => e.type === "phase-added")
    .map((e) => e.data as { id: string; decision?: string })
    .findLast((e) => e.id === phase)?.decision;
  return loadDecisions(repo, key)
    .filter(({ id, answer, own, source }) => {
      if (!own || own.commit || own.refused) return false;
      if (own.ref) return back?.tree !== undefined && own.ref === back.ref;
      if (id === added) return true;
      return answer === undefined
        ? phaseOf({ source }) === phase
        : made.has(answer);
    })
    .map(({ id }) => id);
}

/** The disputed findings that the phase's rulings left open, by id. */
const leftOpen = (directory: string, phase: string): string[] =>
  events(directory).flatMap(({ type, data }) => {
    if (type !== "ruling") return [];
    const ruling = data as { key: string; open?: boolean; declines: Decline[] };
    return ruling.key === phase && ruling.open
      ? ruling.declines.map((d) => d.finding)
      : [];
  });

export type StopMode = "now" | "after";
export const PLAN_CHANGED =
  "The plan changed meanwhile, so nothing was started. /obj start goes on with it as it is now.";

/** A build that was asked for: `abort` stops it while it does not run yet. */
export type BuildRequest = AbortController;
const NOT_BEGUN = "The build was stopped before it began";
const START_CHANGED =
  "The objective, its plan, the checks or the branch changed while the build was getting ready, so nothing was started: /obj start again";
export const ALREADY_RUNNING =
  "A build is already running for this objective here";
const ALREADY_STARTING =
  "A build is already starting for this objective here; /obj stop stops it";
export interface LoopStartOptions {
  /** Its request, when that came before (`LoopExecutor.ask`). */
  asked?: BuildRequest;
  resume?: boolean;
  approval?: string;
  finalOnly?: boolean;
  /** Stop once this phase is done. */
  until?: string;
  /**
   * Add this ad-hoc phase and build it, without the planner. The loop then
   * stops: a small change builds itself and none of the phases planned
   * before it, unless `until` names a later phase to go on to. Refused while
   * a phase is active: that one would be resumed first.
   */
  adHoc?: AdHocPhase;
  /** Hears that the build has started: nothing refuses it from here on. */
  begun?(): void;
}
export interface LoopOutcome {
  reason: string;
  /** The phases this loop finished, in order. */
  done: string[];
  level: NoticeLevel;
  /** The same in the words that the user is told. */
  ended: Ended;
  /** Whether the chat took the notice that says so. */
  noticed: boolean;
}
/** A loop running in this session. */
export interface ActiveLoop {
  key: string;
  /** What asked for it, by which it is the same build from before it began. */
  asked: BuildRequest;
  title: string;
  /** The phases it means to run, in order (the active one first). */
  phases: string[];
  /** The ad-hoc phase it added, if any. */
  adHoc?: Phase;
  /** The phase it works on now. */
  current(): string | undefined;
  /**
   * Whether it runs the final acceptance now, at no phase: a stop that is not
   * `now` lets that finish, and its result is recorded.
   */
  accepting(): boolean;
  stopping(): StopMode | undefined;
  /** Now: stop at the next checkpoint. After: let the current phase commit. */
  stop(mode: StopMode, until?: string): void;
  /** The phase it stops after, if there is one. */
  until(): string | undefined;
  /**
   * Has it stop after phase `until` instead, nearer or further, or go on to
   * the end: only the user's to say. It lifts a stop that has not come to
   * pass. Throws why it cannot, with nothing changed.
   */
  limit(until: string | undefined): void;
  done: Promise<LoopOutcome>;
}
export interface LoopDeps {
  /** Decides for its builds; without one the fallbacks do. */
  decisions?: Decisions;
  agent?: StageRunner;
  /** Stands in for the waits for a provider that is out of reach. */
  pause?: Pause;
  /** Keeps the machine awake while a build works: the process's own without one. */
  awake?: Awake;
  prepared?(key: string): Promise<void>;
  live?(repo: Repository, key: string): boolean;
  preflight?: (
    ctx: ExtensionContext,
    manifest: Pick<Manifest, "options">,
  ) => Promise<void>;
  /** Told when `starting` changed. */
  onStarting?: () => void;
  /** Told when a loop ends, after its notice. */
  onEnd?: (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    outcome: LoopOutcome,
  ) => void;
}

/**
 * Starts and stops objective loops in this session. A build holds the
 * objective's executor lock (heartbeat included) while it runs, so another
 * session's loop, or a run, cannot start beside it.
 */
export class LoopExecutor {
  readonly active = new Map<string, ActiveLoop>();
  /** The builds that were asked for and do not run yet, by objective key. */
  readonly starting = new Map<string, BuildRequest>();
  readonly deps: LoopDeps & { awake: Awake };
  constructor(
    readonly pi: ExtensionAPI,
    deps: LoopDeps = {},
  ) {
    const keeper = deps.awake ?? awake;
    // A build holds it from its start to its end, but for its long waits.
    this.deps = {
      ...deps,
      awake: keeper,
      pause: restful(deps.pause ?? pause, keeper),
    };
  }

  /**
   * Starts the loop on objective `key`, refusing when it cannot run: see
   * `loopRefusal`, plus a missing or invalid `.orca/checks.json`, an
   * unusable objective worktree, one the build cannot go on in as it is
   * (`worktreeStop`), another executor, or an ad-hoc phase that does not
   * validate. Resolves once it runs; `done` settles when it stops.
   * Until then it is in `starting`, and ends without a trace when stopped.
   */
  async start(
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    options: LoopStartOptions = {},
  ): Promise<ActiveLoop> {
    if (this.active.has(key)) throw new Error(ALREADY_RUNNING);
    if (options.asked?.signal.aborted) throw new Error(NOT_BEGUN);
    if (this.starting.get(key) !== options.asked)
      throw new Error(ALREADY_STARTING);
    const asked = options.asked ?? new AbortController();
    this.expect(key, asked);
    try {
      return await this.begin(ctx, repo, key, options, asked);
    } catch (error) {
      // Whatever it came to, nobody goes on from there: to plan again, say.
      throw asked.signal.aborted ? new Error(NOT_BEGUN) : error;
    } finally {
      this.forget(key, asked);
    }
  }

  /**
   * Has a build count as asked for before `start`, which takes it as `asked`:
   * a stop meanwhile holds for it. Whoever asks calls `forget` in the end.
   */
  ask(key: string): BuildRequest {
    // Taken now, it would go on once that build is over, or was stopped.
    if (this.active.has(key)) throw new Error(ALREADY_RUNNING);
    if (this.starting.has(key)) throw new Error(ALREADY_STARTING);
    const asked = new AbortController();
    this.expect(key, asked);
    return asked;
  }
  /** Has `asked` count as the build that was asked for, again if it did before. */
  expect(key: string, asked: BuildRequest): void {
    this.starting.set(key, asked);
    this.deps.onStarting?.();
  }
  /** Stops the one that was asked for, if any: another may be from now on. */
  cancel(key: string): boolean {
    const asked = this.starting.get(key);
    if (asked === undefined) return false;
    asked.abort();
    this.forget(key, asked);
    return true;
  }
  forget(key: string, asked: BuildRequest): void {
    if (this.starting.get(key) !== asked) return;
    this.starting.delete(key);
    this.deps.onStarting?.();
  }

  /** `start`, which writes nothing before `asked` was last looked at. */
  private async begin(
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
    options: LoopStartOptions,
    asked: BuildRequest,
  ): Promise<ActiveLoop> {
    const { pi } = this;
    const stopped = asked.signal;
    const goesOn = () => {
      if (stopped.aborted) throw new Error(NOT_BEGUN);
    };
    const over = new Promise<never>((_, reject) =>
      stopped.addEventListener("abort", () => reject(new Error(NOT_BEGUN)), {
        once: true,
      }),
    );
    over.catch(() => {});
    /** `work`, which nothing waits for any more once it is stopped. */
    const unlessStopped = <V>(work: V) => Promise.race([work, over]);
    const seen = planSeen(repo, key);
    // This may take minutes, in which another plan may be made or installed.
    await unlessStopped(this.deps.prepared?.(key));
    goesOn();
    let { records, state } = await readAtTip(
      pi,
      repo,
      readableRecords(repo, key),
    );
    // `until` may name the ad-hoc phase about to be added: the id it would
    // get now. The one it is given, under the records lock, is what counts.
    const adHocId =
      options.adHoc && records.plan ? nextPhaseId(records.plan) : undefined;
    /** The loop stops once the ad-hoc phase is done. */
    const adHocOnly =
      options.adHoc !== undefined &&
      (options.until === undefined || options.until === adHocId);
    // The user may have what ended unverified accepted again as it stands: a
    // check may have been red by chance, and what a phase was committed with
    // may be gone.
    const finalPending = () =>
      options.finalOnly ||
      records.verification.pending ||
      (state === "idle" &&
        (records.report.deliverable.state === "unverified" ||
          // One that an older Orca restored, and was cut off before it said so.
          records.verification.last?.passed === false));

    /** The phases the loop set aside whose decision is settled, each as it is retried. */
    function retryable(): Phase[] {
      if (options.adHoc || !records.plan) return [];
      return blockedOn(records.plan, records.decisions, true)
        .filter((p) => p.executor?.kind === "loop")
        .map((p) =>
          transitionPhase(p, { state: "pending", retryDecision: p.blockedOn }),
        );
    }
    /** `plan` with the phases that are retried as they will be once reopened. */
    const reopened = (
      plan: InstalledPlan,
      retries: readonly Phase[],
    ): InstalledPlan => ({
      ...plan,
      phases: plan.phases.map((p) => retries.find((r) => r.id === p.id) ?? p),
    });
    const refuse = () => {
      if (
        options.finalOnly &&
        !records.plan?.phases.every((p) => p.state === "done")
      )
        throw new Error("Finish the remaining phases before final acceptance.");

      const projected = records.plan
        ? { ...records, plan: reopened(records.plan, retryable()) }
        : records;
      const refusal = loopRefusal(projected, {
        ...(options.until && options.until !== adHocId
          ? { until: options.until }
          : {}),
        adHoc: options.adHoc !== undefined,
        finalPending: finalPending(),
      });
      if (refusal) throw refusal;
    };
    refuse();
    const read = readChecks(repo.root);
    if (read.state === "absent")
      throw new Error(
        "This repository has no checks yet, and a build needs them: /health setup works them out",
      );
    if (read.state === "invalid")
      throw new Error(
        `The checks file .orca/checks.json cannot be read (${read.reason}): /health setup makes it again`,
      );
    const checks = read.file.checks;
    // A plan in progress, and what of one is done, are carried into the next.
    // The checks of a dropped phase run no more.
    const planned = keptPhases(records.plan);
    const counted = (p: Phase) =>
      records.plan
        ? countedAcceptance(records.plan, p, checks.map(toCommand))
        : [];
    const replannable = planned.some((p) => p.state === "active")
      ? []
      : [
          ...planned.filter((p) => p.state !== "done").flatMap(counted),
          ...(records.plan?.finalAcceptance ?? []),
        ];
    for (const command of [
      ...planned.flatMap(counted),
      ...(records.plan?.finalAcceptance ?? []),
      ...(options.adHoc?.acceptance ?? []),
    ]) {
      const project = checks.find((c) => c.id === command.id);
      if (
        project &&
        (command.command !== "bash" ||
          JSON.stringify(command.args) !== JSON.stringify(["-c", project.run]))
      ) {
        const why = `Check ${command.id} is ${project.run} in .orca/checks.json now, and ${commandLine(command)} in the plan`;
        throw replannable.includes(command)
          ? new NeedsPlan(why)
          : new Error(`${why}: give one of them another id`);
      }
    }
    // As a stale design, it holds up no ad-hoc phase, which goes first.
    const copies =
      records.plan &&
      !options.adHoc &&
      copyStop(
        reopened(records.plan, retryable()),
        checks.map(toCommand),
        options.until,
      );
    if (copies) throw copies;
    if (!checks.some((c) => c.gate === "phase"))
      throw new Error(
        "No check runs after each phase, and a build needs one: /health setup makes the checks again",
      );
    const { objective } = records;
    const cwd = objective.worktree;
    if (!fs.existsSync(cwd))
      throw new Error(
        `The objective worktree ${cwd} is missing; /obj open re-adds it`,
      );
    const elsewhere = await branchStop(pi, objective);
    if (elsewhere) throw new Error(elsewhere);
    if (options.adHoc) {
      const residue = new Set(
        (await dirty(pi, cwd))
          ? (records.plan?.phases ?? [])
              .filter((p) => p.state !== "done" && p.executor?.kind === "loop")
              .map((p) => p.id)
          : [],
      );
      const refusal = adHocRefusal(
        records,
        options.adHoc,
        residue,
        checks.map(toCommand),
      );
      if (refusal)
        throw new Error(
          `The ad-hoc phase breaks the rules of a plan:\n${refusal}`,
        );
    }
    // Final acceptance follows only a loop that leaves no phase to build:
    // one that stops at its ad-hoc phase leaves every planned one.
    const remaining = records.plan?.phases.filter((p) => p.state !== "done");
    const retried = new Set(retryable().map((p) => p.id));
    const endsBeforeFinal = adHocOnly
      ? (remaining?.length ?? 0) > 0
      : (options.until !== undefined &&
          remaining?.at(-1)?.id !== options.until) ||
        remaining?.some((p) => p.state === "blocked" && !retried.has(p.id));
    // What the loop is about to run, for the preflight below: a loop with
    // nothing saved to resume fails here, before anything is written, when a
    // row it will need cannot run.
    const needed: Stage[] =
      options.finalOnly ||
      (!options.adHoc && records.plan?.phases.every((p) => p.state === "done"))
        ? [...FINAL_ROWS]
        : [...PHASE_ROWS, ...(endsBeforeFinal ? [] : FINAL_ROWS)];
    const check = this.deps.preflight ?? validateModels;
    const preflight: NonNullable<LoopDeps["preflight"]> = (ctx, manifest) =>
      unlessStopped(check(ctx, manifest));
    /**
     * The project's checks but for those that the plan retired by now, or that
     * `phase`, about to run, retires. A fix phase is not held either to what the
     * acceptance that it repairs found to be out of date.
     */
    const inForce = (phase?: string) => {
      const plan = loadPlan(repo, key);
      const retired = retiredOf(checks.map(toCommand), plan, phase);
      const fixes = plan?.phases.some(
        (p) => p.id === phase && p.source === "verify",
      );
      const obsolete = fixes ? (obsoleteChecks(repo, key).at(-1) ?? []) : [];
      return checks.filter(
        (c) => !retired.includes(c.id) && !isEnded(obsolete, toCommand(c)),
      );
    };
    /**
     * The options a fresh attempt freezes: the settings as they are now,
     * resolved and checked for `rows`. Every new attempt calls this, so a
     * change to `/orca config` reaches the next phase, a retry, a fix phase
     * and the next final acceptance, and never an attempt already started.
     */
    const freshOptions = async (rows: readonly Stage[], phase?: string) => {
      const fresh = loopOptions(
        ctx,
        repo,
        objective.slug,
        objective.branch,
        inForce(phase),
        rows,
      );
      await preflight(ctx, { options: fresh });
      return fresh;
    };
    goesOn();
    let lock: Ownership;
    try {
      lock = acquireOwnership(executorLock(repo, key));
    } catch (error) {
      if (error instanceof OwnershipUnavailable)
        throw new Error(
          executorRefusal(
            repo,
            key,
            `Another executor is running ${objective.title}; one executor at a time`,
          ),
        );
      throw error;
    }
    let adHoc: Phase | undefined;
    /** What a build rests on, and its approval was given for (`planObjective`), as of `at`. */
    const approvalIdentity = (
      at: ObjectiveRecords,
      tip: string,
      project = readChecks(repo.root),
    ) =>
      digest({
        tip,
        plan: at.plan,
        objective: at.objective,
        decisions: at.decisions,
        checks: project,
      });
    const headNow = async () =>
      (await pi.exec("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
    /**
     * The blocked phases this loop retries, each until it is reopened: one
     * stays blocked on disk while its rows are checked, and is proven, reopened,
     * given its attempt and activated in one locked section when it starts.
     */
    const retrying = new Set<string>();
    /** Why a phase it was to retry needs a new plan first; the others go on. */
    const unproven: string[] = [];
    let proveRetry: (retry: Phase) => void = () => {};
    try {
      // A pass looks for this lock once it has its own, so one of the two sees
      // the other, whatever began them.
      if (lockPresent(planningLock(repo, key)))
        throw new Error(
          passRefusal(
            repo,
            key,
            "The objective is being planned. Start its build once its plan is decided on.",
          ),
        );
      const tip = await headNow();
      ({ records, state } = await readAtTip(pi, repo, loadRecords(repo, key)));
      if (planSeen(repo, key) !== seen) throw new Error(PLAN_CHANGED);
      refuse();
      const currentChecks = readChecks(repo.root);
      if (
        currentChecks.state !== "valid" ||
        digest(currentChecks.file.checks) !== digest(checks)
      )
        throw new Error(
          "Checks changed while starting. Review the current checks and retry.",
        );
      // Of the checks that were compared, not of what the file has by now.
      const identity = approvalIdentity(records, tip, currentChecks);
      if (options.approval) {
        const history = journalEvents(repo, key);
        if (
          options.approval !== identity ||
          !history.some(
            (e) =>
              e.type === "build-approved" &&
              (e.data as { identity: string }).identity === identity,
          ) ||
          history.some(
            (e) =>
              e.type === "executor-started" &&
              (e.data as { approval?: string }).approval === identity,
          )
        )
          throw new Error(
            "Build approval is stale or already used. Check /obj status.",
          );
      }
      const retries = retryable();
      const changed = new NeedsPlan(RETRY_CHANGED);
      /** Refuses the retry of `retry` unless its ended attempt's contract is the one a new attempt would freeze from `records`. */
      proveRetry = (retry) => {
        if (!records.plan) throw changed;
        const directory = latestAttempt(repo, key, retry.id);
        if (!directory) throw changed;
        // A blocked attempt has ended. Compare its scope without replaying any old step.
        const old = JSON.parse(
          fs.readFileSync(path.join(directory, "contract.json"), "utf8"),
        );
        // Read whole: an attempt of another version or shape is refused by
        // name, never compared.
        const prior = readAttempt(directory, endedManifestSchema);
        const asked = inForce(retry.id);
        // The checks an attempt would freeze now, which hold no row.
        const runOptions = loopOptions(
          ctx,
          repo,
          objective.slug,
          objective.branch,
          asked,
          [],
        );
        const expected = objectiveSpec(
          records.objective,
          [],
          records.plan,
          asked,
        );
        const directions = objectiveSpec(
          records.objective,
          records.decisions.filter((d) => !d.own?.replaced),
          records.plan,
          asked,
        ).direction;
        const { direction, items, ...scope } = old.spec as Spec;
        const { direction: instructions, items: left, ...current } = expected;
        // A spec has the phases still to build, and others were built meanwhile.
        const built = new Set(
          records.plan.phases.flatMap((p) => (p.state === "done" ? p.id : [])),
        );
        if (
          digest(items.filter((i) => !built.has(i.id))) !== digest(left) ||
          digest(old.item) !==
            digest(phaseItem(retry, asked, records.objective.design)) ||
          digest(scope) !== digest(current) ||
          digest(direction.slice(0, instructions.length)) !==
            digest(instructions) ||
          direction
            .slice(instructions.length)
            .some(
              (entry: Spec["direction"][number]) =>
                !directions.some(
                  (current) => digest(current) === digest(entry),
                ),
            ) ||
          digest(prior.options.checks) !== digest(runOptions.checks) ||
          digest(prior.options.finalChecks) !== digest(runOptions.finalChecks)
        )
          throw changed;
      };
      const active = records.plan?.phases.find((p) => p.state === "active");
      // Nothing can be planned while a phase is in progress, so that one goes
      // on first; each of these is proven as its turn comes in any case.
      if (!active) for (const retry of retries) proveRetry(retry);
      // `finalPending`, not the record alone: a verification asked for
      // outright resumes its interrupted attempt too.
      // An ad-hoc phase is fresh work on fresh rows: an interrupted final
      // acceptance is not what it resumes.
      const prior = active
        ? latestAttempt(repo, key, active.id)
        : finalPending() && !options.adHoc
          ? finalAttempt(
              repo,
              key,
              tip,
              finalContract(records, inForce(), readChecks(repo.root)),
              records.report,
            )
          : undefined;
      // An attempt to resume runs on the rows it saved, whatever the
      // settings say since; only those are checked for it.
      const pinned = prior
        ? readManifest(prior, active ? PHASE_ROWS : FINAL_ROWS)
        : undefined;
      if (pinned) await preflight(ctx, { options: pinned.options });
      else await freshOptions(needed);
      if (records.plan) {
        // Not reopened yet: what follows reads the plan as it will be.
        for (const { id } of retries) retrying.add(id);
        records = { ...records, plan: reopened(records.plan, retries) };
      }
      const next = records.plan && nextPhase(records.plan, options.until);
      const stop = await worktreeStop(
        pi,
        objective,
        options.adHoc ? "ad-hoc" : next,
        next?.state === "active" ? pinned : undefined,
        next && !options.adHoc ? lastAside(repo, key, next.id) : undefined,
        asidesOf(repo, key, records.plan),
      );
      if (stop) throw new Error(stop);
      const now = await headNow();
      // Nothing is awaited from here until it runs, and can be stopped as such.
      goesOn();
      // All that was decided above rests on it, and the models took their time.
      if (approvalIdentity(loadRecords(repo, key), now) !== identity)
        throw new Error(START_CHANGED);
      if (options.adHoc) {
        // Validated again on what the records hold now, under their lock.
        const fields = options.adHoc;
        adHoc = withRecords(repo, key, () => {
          records = loadRecords(repo, key);
          const refusal = adHocRefusal(
            records,
            fields,
            new Set(),
            checks.map(toCommand),
          );
          if (refusal)
            throw new Error(
              `The ad-hoc phase breaks the rules of a plan:\n${refusal}`,
            );
          const added = addAdHocPhase(repo, key, fields);
          records = loadRecords(repo, key);
          return added;
        });
      }
    } catch (error) {
      lock.release();
      throw error;
    }
    const plan = records.plan as InstalledPlan;
    // The ad-hoc phase's id as it was given: another writer may have taken
    // the one foreseen.
    const boundary = adHocOnly ? adHoc?.id : options.until;
    const phases = covered(plan, boundary);
    try {
      journal(repo, key, "executor-started", {
        executor: LOOP,
        phases,
        ...(options.approval ? { approval: options.approval } : {}),
      });
    } catch (error) {
      lock.release();
      throw error;
    }
    // Before anything of the build is said: what says that it began comes first.
    try {
      options.begun?.();
    } catch {
      // A chat that does not take the line holds up no build.
    }
    const rest = this.deps.awake.hold();

    let until = boundary;
    /** Whether it ends whatever is said now: nothing moves its limit any more. */
    let closing = false;
    let stopping: StopMode | undefined;
    let current: string | undefined;
    /** The phase it is at, until that ended: a stop after a phase waits for it. */
    let ahead: string | undefined;
    const stops = () =>
      stopping === "now" || (stopping === "after" && ahead === undefined);
    let accepting = false;
    let handle: WorkflowHandle<unknown> | undefined;
    /** Ends a wait between two phases, where no workflow can be stopped. */
    const between = new AbortController();
    let outage: Outage | undefined;
    /**
     * `freshOptions`, asked for again while a login cannot be refreshed, as
     * an agent whose provider is out of reach is asked again. Undefined once the
     * build is to stop.
     */
    const optionsInTime = async (
      rows: readonly Stage[],
      phase?: string,
    ): Promise<RunOptions | undefined> => {
      const since = new Date().toISOString();
      let doubtful = 0;
      for (let waits = 0; ; waits++)
        try {
          const fresh = await freshOptions(rows, phase);
          return stops() ? undefined : fresh;
        } catch (error) {
          if (stops()) return undefined;
          if (!(error instanceof AgentOutage)) throw error;
          if (error.kind === "doubtful") doubtful++;
          if (waits >= OUTAGE_WAITS || doubtful > DOUBTFUL_WAITS) throw error;
          const wait = outagePause(waits);
          outage = {
            since,
            until: new Date(Date.now() + wait).toISOString(),
          };
          await (this.deps.pause ?? pause)(wait, between.signal).catch(
            (error) => {
              if (!stops()) throw error;
            },
          );
          if (stops()) return undefined;
        } finally {
          outage = undefined;
        }
    };
    const holds = () => {
      try {
        assertHeld(repo, key);
      } catch (error) {
        throw new Error(`${errorMessage(error)}. Nothing was recorded`);
      }
      if (probeOwnership(lock.directory).owner?.token !== lock.token)
        throw new Error(
          "This build lost its lock while it waited, so nothing was recorded",
        );
    };
    let frame = 0;
    const started = Date.now();
    const status = (value: string | undefined) => {
      try {
        ctx.ui.setStatus("orca", value);
      } catch {
        /* observer only */
      }
    };
    let build: Build = { total: plan.phases.length };
    const indicator = setInterval(() => {
      build = buildOf(repo, key) ?? build;
      const elapsed = Math.floor((Date.now() - started) / 1000);
      status(
        `${executorIndicator(
          {
            ...build,
            // It answers: it draws this.
            silent: false,
            // One about to start is not active on disk yet.
            ...(current ? { phase: current } : {}),
            ...(outage ? { outage } : {}),
            stopping: stopping !== undefined,
          },
          frame++,
        )} · ${elapsed}s`,
      );
    }, 250);
    indicator.unref?.();
    const agent = this.deps.agent ?? stageRunner(ctx);
    const done: string[] = [];
    let approvalUsed = false;

    /**
     * Runs final acceptance on the committed tip and settles what it finds:
     * a pass, a fix phase (`added`) for this loop to run before it verifies
     * again, or an unverified end (`finalChoice`). One that was stopped, or
     * judged an objective that is another by now, settles nothing: the next
     * loop runs it again.
     */
    type FinalOutcome = {
      reason: string;
      level?: NoticeLevel;
      added?: Phase;
      /** It judged the tip, for good or ill. */
      settled?: true;
    };
    /**
     * `finalAcceptance`, which says that it runs (`ActiveLoop.accepting`)
     * once its workflow does: a stop while it gets ready, waiting for a
     * login, ends the build with no acceptance at all.
     */
    const accepted = async (): Promise<FinalOutcome> => {
      try {
        return await finalAcceptance();
      } finally {
        accepting = false;
      }
    };
    const finalAcceptance = async (): Promise<FinalOutcome> => {
      current = undefined;
      const stop = await worktreeStop(pi, objective);
      if (stop) return { reason: stop, level: "warning" };
      const tip = (
        await pi.exec("git", ["rev-parse", "HEAD"], { cwd })
      ).stdout.trim();
      // The attempt is chosen, and a new one created with its brief, spec
      // and intent, from one read of the records under their lock: read
      // again once the rows of a new one have been checked.
      type Chosen =
        | { stop: string }
        | {
            latest: ObjectiveRecords;
            directory: string;
            manifest: Manifest | undefined;
          };
      const again = (
        fresh: RunOptions,
        directory: string,
        { plan, report }: ObjectiveRecords,
        contract: Contract,
      ): Contract => {
        const before = secondLook(
          repo,
          key,
          tip,
          directory,
          contract,
          plan as InstalledPlan,
          fresh,
          report,
        );
        return before ? { ...contract, again: before } : contract;
      };
      const choose = (fresh?: RunOptions) =>
        withRecords(repo, key, (): Chosen => {
          const latest = loadRecords(repo, key);
          if (!latest.objective.outcome.trim()) return { stop: NO_OUTCOME };
          // A build approved with nothing left to build starts here: the
          // approval is for the objective it was given for.
          if (
            options.approval &&
            !approvalUsed &&
            approvalIdentity(latest, tip) !== options.approval
          )
            return { stop: APPROVAL_CHANGED };
          const contract = finalContract(
            latest,
            inForce(),
            readChecks(repo.root),
          );
          const directory = finalAttempt(
            repo,
            key,
            tip,
            contract,
            latest.report,
          );
          const manifest =
            readManifest(directory, FINAL_ROWS) ??
            (fresh &&
              createAttempt(
                latest,
                repo,
                directory,
                fresh,
                tip,
                again(fresh, directory, latest, contract),
              ));
          // Used once an attempt runs under it: what the loop adds to the
          // plan after that (a fix phase) is its own.
          if (manifest) approvalUsed = true;
          return { latest, directory, manifest };
        });
      let chosen = choose();
      if ("stop" in chosen) return { reason: chosen.stop, level: "warning" };
      let { latest, directory, manifest } = chosen;
      if (!manifest) {
        let fresh: RunOptions | undefined;
        try {
          fresh = await optionsInTime(FINAL_ROWS);
        } catch (error) {
          return {
            reason: `Final acceptance did not start: ${errorMessage(error)}. The next /obj start runs it`,
            level: "error",
          };
        }
        if (fresh) {
          chosen = choose(fresh);
          if ("stop" in chosen)
            return { reason: chosen.stop, level: "warning" };
          ({ latest, directory, manifest } = chosen);
        }
      }
      // A stop that arrived while it got ready, the rows being checked or
      // an attempt found to go on with, had no workflow to kill: nothing is
      // created or launched after it.
      if (stops())
        return {
          reason:
            "Stopped before final acceptance; the next /obj start runs it",
        };
      if (!manifest) throw new Error("No final attempt to run");
      const plan = latest.plan as InstalledPlan;
      const after = lastDone(plan, journalEvents(repo, key));
      accepting = true;
      handle = runAttempt(
        pi,
        ctx,
        manifest,
        options.resume === true && done.length === 0,
        finalWorkflow({
          repo,
          key,
          manifest,
          agent,
          pause: this.deps.pause,
          checks,
        }),
      );
      const result = (await handle.wait()) as WorkflowResult<
        Static<typeof finalResultSchema>
      >;
      await handle.drain();
      handle = undefined;
      const stopped: FinalOutcome = {
        reason:
          "Stopped during final acceptance; no verdict is recorded, and the next /obj start goes on after the checks that had finished",
      };
      if (result.status === "aborted") return stopped;
      if (result.status !== "completed")
        return {
          reason: `Final acceptance stopped: ${result.error}. No verdict is recorded; the next /obj start goes on after the checks that had finished`,
          level: "error",
        };
      if (
        (await dirty(pi, cwd)) ||
        (await pi.exec("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim() !==
          tip
      )
        throw new Error(
          "Final candidate changed. Inspect the worktree and retry /obj start.",
        );
      // A stop during the checks above had no workflow to kill. From here on
      // nothing is awaited, so none comes between.
      if (stopping === "now") return stopped;
      // Concluded last: an attempt interrupted before this is settled again.
      const conclude = (outcome: string) =>
        event(directory, "final-concluded", { outcome });
      // Settled under the records lock, on one read: what was judged is the
      // intent the attempt froze, and whatever is recorded for it (the
      // decision, the settlement, a fix phase) is recorded while that is still
      // the objective's intent, or not at all.
      return withRecords(repo, key, (): FinalOutcome => {
        const judged = loadRecords(repo, key);
        const intent = finalIntent(directory);
        if (
          intent === undefined ||
          intent !==
            intentDigest(judged.objective, judged.decisions, judged.plan)
        ) {
          conclude("obsolete");
          return {
            reason:
              "The spec or a decision changed during final acceptance, so its result is of the objective as it was. No verdict is recorded, and the next /obj start begins a new one",
            level: "warning",
          };
        }
        const {
          checks: results,
          assessment,
          notRun,
          intermittent,
        } = result.value;
        const frozen = [
          ...manifest.options.checks,
          ...manifest.options.finalChecks,
        ];
        const written = journalEvents(repo, key);
        for (const output of checkOutputs(directory, objectiveDir(repo, key))) {
          // By the journal itself: `verification.outputs` is what is shown.
          if (
            !written.some(
              (e) =>
                e.type === "check-output" &&
                (e.data as { directory: string }).directory ===
                  output.directory,
            )
          )
            journal(repo, key, "check-output", { commit: tip, ...output });
        }
        const ran = finalCommands(manifest.options, plan, notRun);
        const failure = verifyFailure(
          results,
          assessment,
          new Map(result.value.waived.map((id) => [id, "proven"])),
          judged.objective,
          uncompared(frozenBase(directory)),
          {
            // One that the user took over meanwhile is theirs.
            own: attemptContract(directory).own?.filter((id) =>
              judged.decisions.some((d) => d.id === id && d.own),
            ),
            decided: judged.decisions.flatMap((d) =>
              d.state === "decided" && !settlesNothing(d) ? [d.id] : [],
            ),
            project: frozen.map((c) => c.id),
            outdates: (phase, ids) =>
              mayOutdate(
                plan,
                phase,
                ran.filter((c) => ids.includes(c.id)),
                frozen,
              ),
            proves: (entry, red, conflicts) =>
              provedRed(
                plan,
                entry,
                ran.filter((c) => red.includes(c.id)),
                conflicts,
                frozen,
              ),
          },
        );
        const why = failureLine(failure);
        const noted = notes(failure);
        const items = openItems(failure);
        // What phases were committed with stays open until it is said to be gone.
        const passed = attemptContract(directory).open;
        const still = passed?.filter((o) => !saidGone(assessment, o.id));
        const left = still?.map((o) => {
          const said = assessment.open?.find(
            ({ id, gone }) => id === o.id && !gone,
          );
          return `${leftLine(o)} (${said ? `still there: ${said.evidence}` : "the final inspection did not say whether it is gone"})`;
        });
        const found: FinalFindings = {
          commit: tip,
          open: items.map(([, line]) => line),
          kinds: items.map(([kind]) => kind),
          ...(left ? { left } : {}),
          ...(noted.length ? { notes: noted } : {}),
          minor: minorDifferences(assessment, failure),
        };
        if (!why) {
          saveReport(repo, key, { ...loadReport(repo, key), final: found });
          settleFinalAcceptance(
            repo,
            key,
            tip,
            true,
            intent,
            notRun,
            intermittent,
          );
          // Passing restores a deliverable lowered only by what it re-checks, or
          // by what it found gone. Cut off before that, the next start comes
          // back to it, since it is unverified.
          const state = restoreDeliverable(repo, key, tip, left?.length === 0)
            .deliverable.state;
          conclude("passed");
          return {
            settled: true,
            reason: `Every phase is done and final acceptance passed${notRun?.length ? `. ${notRunLine(notRun)}` : ""}${intermittent?.length ? `. ${intermittentLine(intermittent)}` : ""}${state === "unverified" ? ". The deliverable stays unverified: what a phase was committed with is not shown to be gone" : ""}`,
            ...(state === "unverified" ? { level: "warning" as const } : {}),
          };
        }
        // Nothing is decided for a build that lost its lock.
        holds();
        recordFinalFailure(
          repo,
          key,
          tip,
          clip(why),
          directory,
          notRun,
          intermittent,
          ran
            .filter((c) =>
              failure.excused.some(
                (e) =>
                  e.cause === "obsolete" && [e.id, ...e.also].includes(c.id),
              ),
            )
            .map((c) => ({ check: c.id, ran: ranOf(c) })),
        );
        const disputed = disputedItems(failure, plan, frozen);
        const phaseFor = (open: readonly string[]) =>
          fixPhase(
            plan,
            after.id,
            {
              failing: results.filter(
                (c) =>
                  failure.regressions.includes(c.id) &&
                  open.includes(checkItem(c.id)),
              ),
              gaps: failure.gaps.filter(
                (g) => !g.beyond && open.includes(g.id),
              ),
            },
            // Without the checks that did not run, but with what a phase asked
            // for and was left out with one: that still proves its work.
            finalCommands(
              {
                ...manifest.options,
                finalChecks: manifest.options.finalChecks.filter(
                  (c) => !notRun?.some(({ id }) => id === c.id),
                ),
              },
              plan,
            ),
            judged.objective,
            disputed,
            beyondCommits(failure),
          );
        const refusal = (open: readonly string[]) => {
          const phase = phaseFor(open);
          return phase.acceptance.length
            ? adHocRefusal(judged, phase, new Set(), frozen, "verify")
            : "no check that can pass is left to prove it with";
        };
        const decideNow = (): FinalMade => {
          const choice = finalChoice(
            failure,
            disputed,
            fixesSoFar(journalEvents(repo, key)),
            refusal,
          );
          const made: FinalMade = {
            id: digest({ directory, step: "final", option: choice.option }),
            ...choice,
            behavior: false,
            by: "default",
          };
          event(directory, "decision-made", made);
          return made;
        };
        // What a settlement that was cut off decided holds.
        const known = events(directory).findLast(
          (e) => e.type === "decision-made",
        )?.data as FinalMade | undefined;
        const made = known ?? decideNow();
        const { open, reason } = made;
        const decision = recordFinalChoice(repo, key, after.id, failure, made);
        tellDecision({ pi, ctx }, key, decision, "warning");
        if (open) {
          // Before the phase, after which no start comes back to this: the
          // build may end here, and what is open is whole nowhere else. It
          // says of which commit it is, and settles nothing.
          saveReport(repo, key, { ...loadReport(repo, key), final: found });
          // For a second look, should the phase change nothing.
          const named = [
            ...judged.objective.requirements,
            ...judged.objective.design,
            ...judged.objective.constraints,
          ].map((e) => e.id);
          writeJson(path.join(directory, "judged.json"), {
            result: result.value,
            commands: commandsOf(manifest.options, plan),
            red: seenRed(repo, key, loadReport(repo, key)).map((r) => r.key),
            judge: judgedAgain(failure, named),
            open: [
              ...(still ?? []),
              ...openFindings(assessment, named, failure.gaps),
            ],
          } satisfies Judged);
          const added = addAdHocPhase(
            repo,
            key,
            phaseFor(open),
            "verify",
            open,
            decision.id,
          );
          conclude("fix");
          return {
            added,
            reason: `Final acceptance failed: ${why}. Fix phase ${added.id} has not run yet. /obj start runs it, then final acceptance again`,
            level: "warning",
          };
        }
        const report = loadReport(repo, key);
        saveReport(repo, key, {
          ...report,
          final: found,
          deliverable: degrade(report.deliverable, {
            state: "unverified",
            phase: after.id,
            commit: tip,
            why: `final acceptance failed: ${clip(why)}`,
            // Nobody accepted it: a later pass finds it repaired.
            restorable: true,
          }),
        });
        settleFinalAcceptance(
          repo,
          key,
          tip,
          false,
          intent,
          notRun,
          intermittent,
        );
        conclude("unverified");
        return {
          settled: true,
          reason: `Every phase is done, and the deliverable is unverified. Final acceptance failed: ${why}. No further fix phase: ${reason}. All that is open is in the report; /obj start runs final acceptance again`,
        };
      });
    };

    const body = async (): Promise<LoopOutcome> => {
      // Whether a phase ended, done or not: what follows is no resume.
      let ended = false;
      // Whether it ends for what was set aside: that was to be its last phase, or
      // only what waits for such a one is left.
      let waits = false;
      // Whether final acceptance is settled for the tip it ends at.
      let settled = false;
      let reason = "Stopped";
      let level: NoticeLevel = "info";
      // What is said when its records do not read.
      let ending: Ended = { says: "Stopped by an error", level: "error" };
      /** Whether the chat took the build's last notice. */
      let noticed = false;
      let outdated: string | undefined;
      try {
        for (;;) {
          ({ records, state } = await readAtTip(
            pi,
            repo,
            loadRecords(repo, key),
          ));
          const plan = reopened(
            records.plan as InstalledPlan,
            retryable().filter((p) => retrying.has(p.id)),
          );
          const phase = nextPhase(plan, until);
          // The records may have another one come first than it was at.
          if (stops() || (stopping && phase?.id !== ahead)) {
            reason = ahead
              ? `Stopped before ${ahead} started`
              : `Stopped${current ? ` after ${current}` : ""}`;
            break;
          }
          if (!phase) {
            // Nothing is final while a phase waits; the end says which.
            if (plan.phases.some((p) => p.state !== "done")) {
              waits = plan.phases.some((p) => p.state === "blocked");
              reason = waits
                ? "Nothing is left that can be built now"
                : `Stopped after ${until} (--until)`;
              if (waits) level = "warning";
              break;
            }
            if (!finalPending()) {
              reason = "Every phase is done";
              settled = true;
              break;
            }
            const final = await accepted();
            // Its fix phase runs in this pass, and acceptance again after it.
            if (final.added && !stopping && !options.finalOnly) {
              phases.push(final.added.id);
              continue;
            }
            reason = final.reason;
            settled = final.settled ?? false;
            level = final.level ?? "info";
            break;
          }
          // A retry is held to more than that, once it is proven.
          const stale = retrying.has(phase.id)
            ? undefined
            : (staleStop(plan, records.objective.design, until) ??
              copyStop(plan, checks.map(toCommand), until));
          if (stale) {
            reason = stale.message;
            level = "warning";
            break;
          }
          current = phase.id;
          ahead = phase.id;
          const latest = latestAttempt(repo, key, phase.id);
          const saved =
            phase.state === "active" && latest
              ? readManifest(latest, PHASE_ROWS)
              : undefined;
          // Resolved and checked before the phase becomes active, so a row
          // that cannot run leaves it pending.
          let fresh: RunOptions | undefined;
          if (!saved) {
            try {
              fresh = await optionsInTime(PHASE_ROWS, phase.id);
            } catch (error) {
              reason = `${phase.id} did not start: ${errorMessage(error)}`;
              level = "error";
              break;
            }
            // A stop that arrived while the rows were being checked had no
            // workflow to kill: the phase is not activated after it.
            if (!fresh) {
              reason = `Stopped before ${phase.id} started`;
              break;
            }
          }
          const stop = await worktreeStop(
            pi,
            objective,
            phase,
            saved,
            lastAside(repo, key, phase.id),
            asidesOf(repo, key, plan),
          );
          if (stop) {
            reason = stop;
            level = "warning";
            break;
          }
          const head = (
            await pi.exec("git", ["rev-parse", "HEAD"], { cwd })
          ).stdout.trim();
          // The last await before the launch: a stop from here on finds a
          // workflow to kill.
          if (stops()) {
            reason =
              phase.state === "pending"
                ? `Stopped before ${phase.id} started`
                : `Stopped; ${phase.id} stays active and the next /obj start resumes it`;
            break;
          }
          // Under the records lock from this read to the activation: the
          // phase starts on the records as they are now, not as they were
          // before its rows and the worktree were checked, and no session
          // edits them in between. Its attempt, with the contract it is held
          // to, exists before the phase is active, so a resume finds that
          // attempt and no older one.
          type Begun = { manifest: Manifest } | { stop: string } | "again";
          const begun: Begun = saved
            ? { manifest: saved }
            : withRecords(repo, key, (): Begun => {
                records = loadRecords(repo, key);
                if (retrying.has(phase.id)) {
                  // Proven on these records, then reopened: nothing stands
                  // between the proof and the contract it speaks for.
                  const again = retryable().find((p) => p.id === phase.id);
                  try {
                    if (!again) throw new NeedsPlan(RETRY_CHANGED);
                    proveRetry(again);
                  } catch (error) {
                    retrying.delete(phase.id);
                    unproven.push(
                      `${phase.id} did not go on: ${errorMessage(error)}`,
                    );
                    return "again";
                  }
                  updatePhase(repo, key, again.id, {
                    state: "pending",
                    retryDecision: again.retryDecision,
                  });
                  retrying.delete(phase.id);
                  records = loadRecords(repo, key);
                }
                const now = records.plan?.phases.find((p) => p.id === phase.id);
                // Still the phase to build, on the plan as it is now.
                if (
                  !records.plan ||
                  !now ||
                  now.state !== phase.state ||
                  nextPhase(
                    reopened(
                      records.plan,
                      retryable().filter((p) => retrying.has(p.id)),
                    ),
                    until,
                  )?.id !== phase.id
                )
                  return "again";
                if (!records.objective.outcome.trim())
                  return { stop: NO_OUTCOME };
                // A build approval is for the objective it was given for,
                // up to the contract its first phase freezes.
                if (
                  options.approval &&
                  !done.length &&
                  !approvalUsed &&
                  approvalIdentity(records, head) !== options.approval
                )
                  return { stop: APPROVAL_CHANGED };
                approvalUsed = true;
                const changed =
                  staleStop(records.plan, records.objective.design, until) ??
                  copyStop(records.plan, checks.map(toCommand), until);
                if (changed) return { stop: changed.message };
                const manifest = createAttempt(
                  records,
                  repo,
                  path.join(
                    loopDir(repo, key),
                    phase.id,
                    String((attemptsOf(repo, key, phase.id).at(-1) ?? 0) + 1),
                  ),
                  fresh as RunOptions,
                  head,
                  phaseContract(records, now, inForce(now.id)),
                );
                if (now.state === "pending")
                  updatePhase(repo, key, phase.id, {
                    state: "active",
                    executor: LOOP,
                  });
                return { manifest };
              });
          if (begun === "again") continue;
          if ("stop" in begun) {
            reason = begun.stop;
            level = "warning";
            break;
          }
          const manifest = begun.manifest;
          const { directory } = manifest;
          // One whose work is kept already has nothing left to run.
          const kept = asideOf(directory);
          let value: PhaseResult;
          if (kept) value = { status: "blocked", decision: kept.decision };
          else {
            const before = lastAside(
              repo,
              key,
              phase.id,
              Number(path.basename(directory)),
            );
            const retried = loadPlan(repo, key)?.phases.find(
              (p) => p.id === phase.id,
            )?.retryDecision;
            const stray =
              before &&
              (await takeUp(
                ...([pi, phase.id, cwd, manifest, before] as const),
                before.decision === retried,
              ));
            if (stray) {
              reason = stray;
              level = "warning";
              break;
            }
            if (stopping === "now") {
              reason = `Stopped now; ${phase.id} stays active and the next /obj start resumes it`;
              break;
            }
            handle = runAttempt(
              pi,
              ctx,
              manifest,
              options.resume === true && !ended,
              phaseWorkflow({
                decisions: this.deps.decisions ?? new Decisions(),
                repo,
                key,
                phase: phase.id,
                manifest,
                agent,
                pause: this.deps.pause,
                checks,
                holds,
              }),
            );
            const result = (await handle.wait()) as WorkflowResult<PhaseResult>;
            await handle.drain();
            handle = undefined;
            if (result.status === "aborted") {
              // What it was stopped in may have moved the branch too.
              const next = await afterFailure(pi, objective, phase, manifest);
              reason =
                next === RESUMES
                  ? `Stopped now; ${phase.id} stays active and the next /obj start resumes it`
                  : `Stopped now. ${next}`;
              break;
            }
            if (result.status === "failed") {
              reason = `${phase.id} stopped: ${result.error}. ${await afterFailure(pi, objective, phase, manifest)}`;
              level = "error";
              break;
            }
            value = result.value;
          }
          ended = true;
          ahead = undefined;
          if (value.status === "blocked") {
            const { decision } = value;
            // Its agents are gone with the workflow: nothing writes there now.
            await setAside(pi, repo, key, phase, cwd, manifest, decision);
            this.end(repo, key, phase.id, directory, {
              state: "blocked",
              blockedOn: decision,
            });
            const why = loadDecisions(repo, key).find((d) => d.id === decision);
            objNotice(
              pi,
              objectiveLines.phaseBlocked(phase, decision, why?.question),
              "warning",
            );
            if (until !== phase.id) continue;
            reason = `Stopped after ${phase.id} (--until)`;
            waits = true;
            break;
          }
          this.end(repo, key, phase.id, directory, {
            state: "done",
            commit: value.commit,
          });
          done.push(phase.id);
          objNotice(
            pi,
            objectiveLines.phaseDone(phase, value.commit),
            "success",
          );
          if (until === phase.id || stopping === "after") {
            closing = true;
            const stopped = `Stopped after ${phase.id}${until === phase.id ? " (--until)" : ""}`;
            if (loadRecords(repo, key).verification.pending) {
              const final = await accepted();
              reason = final.added
                ? `${stopped}. ${final.reason}`
                : final.reason;
              settled = final.settled ?? false;
              level = final.level ?? "info";
            } else reason = stopped;
            break;
          }
        }
      } catch (error) {
        reason = errorMessage(error);
        level = "error";
      } finally {
        closing = true;
        clearInterval(indicator);
        try {
          const tip = await pi
            .exec("git", ["rev-parse", "HEAD"], { cwd })
            .then(({ stdout }) => stdout.trim())
            .catch(() => undefined);
          // The journal, the documents and the message say the same of one
          // read, before another build may begin.
          withRecords(repo, key, () => {
            let read: ObjectiveRecords | undefined;
            try {
              // An acceptance of another commit says nothing of this one.
              read = atTip(loadRecords(repo, key), tip);
            } catch {
              /* the end itself is what counts */
            }
            // However it ends, what was set aside is named, and what waits for it.
            const aside = read?.plan && blockedStop(read.plan, read.decisions);
            if (aside) {
              reason = [reason, ...unproven, aside].join(". ");
              if (level === "info") level = "warning";
            }
            if (read?.wanted)
              reason = `${reason}. ${WANTED}: /obj start does that`;
            const project = readChecks(repo.root);
            outdated =
              project.state === "valid"
                ? outdatedLine(
                    retiredOf(project.file.checks.map(toCommand), read?.plan),
                  )
                : undefined;
            const end: BuildEnd = {
              cause:
                stopping === "now"
                  ? "cancelled"
                  : stopping
                    ? "paused"
                    : level === "error"
                      ? "failed"
                      : waits
                        ? "blocked"
                        : reason.includes("--until")
                          ? "until"
                          : level === "warning"
                            ? "paused"
                            : read?.report.deliverable.state === "unverified"
                              ? "unverified"
                              : "completed",
              at: current,
              settled,
            };
            if (read) ending = endOf(read, end);
            // First, so that what the chat never got is told by the next build.
            let told = false;
            try {
              if (this.deps.live?.(repo, key) !== false) {
                const message = !read
                  ? `${ending.says} · ${objective.title}\n${reason}`
                  : endMessage(read, {
                      end,
                      ended: ending,
                      title: objective.title,
                      branch: objective.branch,
                      tip,
                      done,
                      reason,
                      report: path.join(objectiveDir(repo, key), "report.md"),
                      outdated,
                    });
                // Its row says how it ended and what is wrong, and the rest
                // once it is opened. How much was decided is in the rows of
                // the decisions: where the chat lacks one, it is said here.
                const closed = !read
                  ? message
                  : endClosed(message, read, {
                      end,
                      reason,
                      counted: decidedNow(read).every((d) =>
                        objShown(ctx, toldAs(key, d)),
                      ),
                    });
                objNotice(
                  pi,
                  message,
                  ending.level,
                  undefined,
                  closed === message ? {} : { closed },
                );
                noticed = true;
                told = read !== undefined;
              }
            } catch {
              /* observer only */
            }
            journal(repo, key, "executor-stopped", {
              executor: LOOP,
              reason: clip(reason || "Stopped"),
              cause: end.cause,
              ended: ending,
              ...(told ? { told } : {}),
            });
            // The report says how it ended too.
            if (read) renderDocuments(repo, key);
          });
        } finally {
          rest();
          lock.release();
          this.active.delete(key);
          // Last: a hub that hosts this session reads by it how the build ended.
          status(undefined);
        }
      }
      // The model is told of the project's list too: in the chat only the opened row has it.
      if (outdated) reason = `${reason}. ${outdated}`;
      const outcome = { reason, done, level, ended: ending, noticed };
      try {
        this.deps.onEnd?.(ctx, repo, key, outcome);
      } catch {
        /* observer only */
      }
      return outcome;
    };
    const active: ActiveLoop = {
      key,
      asked,
      title: objective.title,
      phases,
      ...(adHoc ? { adHoc } : {}),
      current: () => current,
      accepting: () => accepting,
      stopping: () => stopping,
      stop: (mode, phase) => {
        if (mode === "after" && phase !== undefined && phase !== current) {
          // A stop shortens what this loop was started to build, never
          // extends it: past its boundary nothing was authorized.
          const at = phases.indexOf(phase);
          // One that waits for a blocked phase bounds the build unlisted.
          const bound = until === undefined ? -1 : phases.indexOf(until);
          const limit = bound < 0 ? phases.length - 1 : bound;
          if (at < 0 || at > limit)
            throw new Error(
              `${phase} is not a phase this build covers: it stops after ${phases[limit] ?? "the current phase"} at the latest, unless the user has it go further by a start up to ${phase}`,
            );
          // One this loop is past never completes again: a boundary there
          // would be no boundary at all.
          if (current !== undefined && at < phases.indexOf(current))
            throw new Error(`${phase} is already done`);
          until = phase;
          return;
        }
        stopping = mode === "now" ? "now" : (stopping ?? "after");
        if (stops()) between.abort();
        if (mode === "now") handle?.kill();
      },
      until: () => until,
      limit: (phase) => {
        if (closing || stops())
          throw new Error(
            "This build is just ending: start it again once it is over",
          );
        const now = loadPlan(repo, key) ?? plan;
        const refusal = targetRefusal(now.phases, phase);
        if (refusal) throw refusal;
        until = phase;
        stopping = undefined;
        const past = phases.filter((id) => id === current || done.includes(id));
        const next = covered(now, until).filter((id) => !past.includes(id));
        phases.splice(0, phases.length, ...past, ...next);
      },
      done: Promise.resolve().then(body),
    };
    this.active.set(key, active);
    return active;
  }

  /**
   * Ends phase `id` as `change` says. Its report, and where its decisions went,
   * come first: a crash before the last leaves the phase active, and its
   * attempt then ends the same way again, where a phase that was done already
   * would keep no word of them.
   */
  private end(
    repo: Repository,
    key: string,
    id: string,
    directory: string,
    change: Parameters<typeof updatePhase>[3],
  ): void {
    const phase = loadPlan(repo, key)?.phases.find((p) => p.id === id);
    if (!phase) throw new Error(`No phase ${id} to end`);
    this.report(repo, key, transitionPhase(phase, change), directory);
    const where =
      change.state === "done"
        ? { commit: change.commit }
        : { ref: asideOf(directory)?.ref };
    // One that ended without a change has no commit: its is the one before it.
    const nothing = events(directory).some(
      (e) => e.type === "already-satisfied",
    );
    if ("commit" in where ? !nothing : where.ref)
      recordWhere(
        repo,
        key,
        ledHere(repo, key, id, directory),
        where as { commit: string } | { ref: string },
      );
    updatePhase(repo, key, id, change);
  }

  /**
   * Writes `phase`'s report line, and lowers the deliverable when it was
   * committed anyway or with a disputed finding left open, or, until a final
   * acceptance passes, with a check accepted red for the phase.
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
      logRoot(),
      loadBaseline(repo, key),
    );
    const anyway = phase.commit
      ? committedAnyway(directory, phase.id)
      : undefined;
    const open = phase.commit ? leftOpen(directory, phase.id) : [];
    const carried = phase.commit
      ? entry.checks.filter((c) => c.accepted).map((c) => c.id)
      : [];
    const lowered = {
      state: "unverified" as const,
      phase: phase.id,
      ...(phase.commit ? { commit: phase.commit } : {}),
    };
    const why = anyway
      ? `committed anyway at round ${anyway.round}, with what was open then`
      : open.length
        ? `committed with ${open.join(", ")} open, which the repair disputed`
        : undefined;
    saveReport(repo, key, {
      ...recordPhase(report, entry),
      deliverable: why
        ? degrade(report.deliverable, { ...lowered, why })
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
    for (const key of [...this.starting.keys()]) this.cancel(key);
    const loops = [...this.active.values()];
    for (const loop of loops) loop.stop("now");
    await Promise.all(loops.map((loop) => loop.done.catch(() => undefined)));
  }
}

/** What `/obj stop` says when no loop runs here for the objective. */
export function notRunning(plan: InstalledPlan | undefined): string {
  const active = plan?.phases.find((p) => p.state === "active");
  if (active?.executor?.kind === "loop")
    return `No build runs in this session; ${active.id} was interrupted and the next /obj start resumes it.`;
  if (active) return `${active.id} is active under another executor.`;
  return "No build is running for this objective.";
}
