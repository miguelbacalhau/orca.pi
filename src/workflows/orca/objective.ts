import { createHash } from "node:crypto";
import { type Static, type TSchema, Type } from "typebox";
import {
  assertVersion,
  type Command,
  commandSchema,
  declineSchema,
  identifier,
  investigationSchema,
  recordedReviewSchema,
  repoCheckSchema,
  unique,
  VERSION,
  validate,
} from "./contracts.ts";

/**
 * An objective's records: what `<root>/.orca/pi/objectives/<key>/` holds,
 * and the pure rules over them. Storage is `objective-store.ts`; plan
 * validation is `plan-validation.ts`; the Markdown is `documents.ts`.
 */

const text = Type.String({ minLength: 1 });
const strings = Type.Array(text);
const sha = Type.String({ pattern: "^[a-f0-9]{40,64}$" });
/** `<prefix><n>`, n ≥ 1, no leading zero: the shape of every sequenced id. */
function numbered(prefix: string) {
  return Type.String({ pattern: `^${prefix}[1-9][0-9]{0,8}$` });
}
export const phaseId = numbered("P");
export const requirementId = numbered("R");
export const constraintId = numbered("C");
export const decisionId = numbered("D");
export const designId = numbered("G");
export const spikeId = numbered("S");
/** The spikes whose findings an entry rests on, by id. */
const evidence = Type.Optional(Type.Array(spikeId));
export const followUpId = numbered("F");
export const baselineId = numbered("B");

export const slugSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,39}$" });
/** `<YYYYMMDD-HHMMSS>-<slug>`, UTC. */
export const objectiveKeySchema = Type.String({
  pattern: "^[0-9]{8}-[0-9]{6}-[a-z0-9][a-z0-9-]{0,39}$",
});

/**
 * The harness, model and thinking level that were named for one agent, in the
 * place of its row's: as they were judged then, and judged again when another
 * turn goes by them.
 */
export const namedChoiceSchema = Type.Object(
  { harness: text, model: text, thinking: Type.Optional(text) },
  { additionalProperties: false },
);
export type NamedChoice = Static<typeof namedChoiceSchema>;

const entry = <T extends TSchema>(id: T) =>
  Type.Object({ id, text }, { additionalProperties: false });

/** How an objective left the list: landed (merged), or set aside. */
export const archiveSchema = Type.Object(
  {
    outcome: Type.Union([Type.Literal("landed"), Type.Literal("set-aside")]),
    at: text,
    /** `feature/<slug>`'s tip when it was archived. */
    tip: Type.Optional(sha),
    /** Where a set-aside tip is kept: `refs/orca/archive/<slug>`. */
    ref: Type.Optional(text),
  },
  { additionalProperties: false },
);
export type Archive = Static<typeof archiveSchema>;

/**
 * A design point: one named piece of how the objective is built, with its
 * rationale. Its `G<n>` id is what the rest of the records cite. `evidence`
 * names the spikes it rests on; it is no part of what the point says.
 */
export const designPointSchema = Type.Object(
  { id: designId, title: text, text, evidence },
  { additionalProperties: false },
);
export type DesignPoint = Static<typeof designPointSchema>;

const sequence = Type.Integer({ minimum: 0 });
/**
 * `objective.json`. `idea` is what the user asked for, kept as given; the
 * outcome starts empty and the discussion writes it and the rest of the
 * spec: requirements, non-goals, constraints and design.
 */
export const objectiveSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    key: objectiveKeySchema,
    slug: slugSchema,
    title: text,
    idea: text,
    createdAt: text,
    updatedAt: text,
    base: Type.Object(
      { ref: text, commit: sha },
      { additionalProperties: false },
    ),
    branch: text,
    worktree: text,
    outcome: Type.String(),
    requirements: Type.Array(entry(requirementId)),
    nonGoals: strings,
    constraints: Type.Array(entry(constraintId)),
    design: Type.Array(designPointSchema),
    /**
     * The highest number each list ever gave, so a removed entry's id is
     * never given to another: phases, decisions and reports cite entries
     * by id.
     */
    requirementSequence: sequence,
    constraintSequence: sequence,
    designSequence: sequence,
    archive: Type.Optional(archiveSchema),
  },
  { additionalProperties: false },
);
export type Objective = Static<typeof objectiveSchema>;
/** The objective's numbered lists, each with where its highest number is kept. */
export const numberedLists = [
  {
    list: "requirements",
    sequence: "requirementSequence",
    name: "Requirement",
  },
  { list: "constraints", sequence: "constraintSequence", name: "Constraint" },
  { list: "design", sequence: "designSequence", name: "Design" },
] as const;

export const decisionStateSchema = Type.Union([
  Type.Literal("open"),
  Type.Literal("decided"),
  Type.Literal("deferred"),
]);
export type DecisionState = Static<typeof decisionStateSchema>;
/**
 * A D-entry. `source` says where it was raised: `discussion`, or a phase's
 * ruling such as `P3 round 2 (stall)` or `P3 (smaller scope)`.
 */
export const decisionSchema = Type.Object(
  {
    id: decisionId,
    question: text,
    state: decisionStateSchema,
    source: text,
    options: strings,
    decision: Type.Optional(text),
    why: Type.Optional(text),
    evidence,
    /** The decision of a build that it records, by the id that has in the attempt. */
    answer: Type.Optional(text),
    /** The user changed something of what an agent had decided, so it is theirs (no `own`). */
    taken: Type.Optional(Type.Literal(true)),
    /** Orca decided it in a build, which the user may change. */
    own: Type.Optional(
      Type.Object(
        {
          by: Type.Union([
            Type.Literal("conversation"),
            Type.Literal("default"),
            /** The one that builds the phase, by how it read the spec or judged the phase. */
            Type.Literal("agent"),
          ]),
          /**
           * The product behaves differently from what the spec or the approved
           * plan lead the user to expect. Leaving something as it was is none.
           */
          behavior: Type.Boolean(),
          /** The ways not taken. */
          instead: strings,
          /** What it passes over or only repeats, where that says how much it matters. */
          about: Type.Optional(
            Type.Union([
              Type.Literal("check"),
              Type.Literal("aside"),
              Type.Literal("finding"),
              Type.Literal("round"),
            ]),
          ),
          /** The phase's commit, which it went into: known once that is made. */
          commit: Type.Optional(sha),
          /** Where the phase's work is instead, for as long as it is set aside. */
          ref: Type.Optional(text),
          /** A commit anyway that was refused: nothing came of it. */
          refused: Type.Optional(Type.Literal(true)),
          /** The later decision of the same agent that took its place: it stays as a record alone. */
          replaced: Type.Optional(decisionId),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type Decision = Static<typeof decisionSchema>;

export const spikeVerdictSchema = Type.Union([
  Type.Literal("yes"),
  Type.Literal("no"),
  Type.Literal("partial"),
  Type.Literal("inconclusive"),
]);
/** What a spike found: what its agent answers with, and what ends it `done`. */
export const spikeFindingsSchema = Type.Object(
  {
    verdict: spikeVerdictSchema,
    answer: text,
    tried: strings,
    learned: strings,
    limits: strings,
    faked: strings,
    look: Type.Optional(text),
  },
  { additionalProperties: false },
);
export type SpikeFindings = Static<typeof spikeFindingsSchema>;
/**
 * How a turn of a spike ended: with what it found, or with why it found
 * nothing (`error`), which leaves what the turns before it found standing.
 */
export const spikeEndSchema = Type.Union([
  Type.Object(
    {
      state: Type.Union([Type.Literal("done"), Type.Literal("waiting")]),
      ...spikeFindingsSchema.properties,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      state: Type.Union([
        Type.Literal("done"),
        Type.Literal("waiting"),
        Type.Literal("abandoned"),
      ]),
      error: text,
    },
    { additionalProperties: false },
  ),
]);
/**
 * `spikes/S<n>.json`: one question answered by experiment, in a scratch
 * worktree detached at `commit` that is removed when the spike ends. Its
 * code is kept on `ref`, for reference only: nothing merges it. `running`
 * while its agent works; `done` once it answered or its timebox of `minutes`
 * ran out, with a verdict either way (`inconclusive` is one); `abandoned`
 * when it was stopped or failed, with why in `error`.
 *
 * One the user judges (`judge`) is `waiting` once its agent answered: no
 * process of it runs, its worktree stays for them to look at, and nobody
 * holds its lock. Their feedback has it run another turn there (`running`
 * again, with what it found so far kept); their judgement ends it (`done`).
 */
export const spikeSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    id: spikeId,
    state: Type.Union([
      Type.Literal("running"),
      Type.Literal("waiting"),
      Type.Literal("done"),
      Type.Literal("abandoned"),
    ]),
    question: text,
    /** The timebox of its turn, the last one's, in minutes. */
    minutes: Type.Integer({ minimum: 1 }),
    commit: sha,
    /** The user judges it: it waits for them once its agent answered. */
    judge: Type.Optional(Type.Literal(true)),
    /** What its agent runs on, where that was named for this spike: else the row's. */
    runs: Type.Optional(namedChoiceSchema),
    /** Ended, unjudged, so that the plan could be made: the planner reads it, cited or not. */
    forPlan: Type.Optional(Type.Literal(true)),
    /** How many turns of its agent ended with findings. */
    turns: Type.Optional(Type.Integer({ minimum: 1 })),
    /** What the user wanted changed, each time it went on: one entry a turn. */
    feedback: Type.Optional(strings),
    /** What the user said of it as they ended it, in their words. */
    judgement: Type.Optional(text),
    /**
     * The ref holds an earlier state of its code than its findings are of:
     * what came after could not be saved and was given up with its worktree.
     */
    refEarlier: Type.Optional(Type.Literal(true)),
    /**
     * Its worktree is being made again for another turn and may hold half
     * of its code: nothing saves it, and the next turn makes another.
     */
    preparing: Type.Optional(Type.Literal(true)),
    /**
     * The scratch worktree, a directory the spike created under a name of
     * its own, for as long as it may exist: dropped once it is removed.
     */
    worktree: Type.Optional(text),
    /** That directory's identity (`scratchIdentity`): cleanup removes no other. */
    worktreeIdentity: Type.Optional(text),
    /**
     * The removal of that worktree has begun: what is there since is what a
     * removal cut off left of it, and no code of the spike. Nothing saves
     * it, and whoever comes next removes the rest.
     */
    removing: Type.Optional(Type.Literal(true)),
    /**
     * How the turn it runs ended, written before its worktree is settled: a
     * session that ends meanwhile leaves the rest to the next one, which
     * ends the spike with this.
     */
    settling: Type.Optional(spikeEndSchema),
    /**
     * Why processes of the spike may still be running in the worktree: while
     * this is set nothing removes it automatically.
     */
    undrained: Type.Optional(text),
    /**
     * Where the code the spike wrote is kept, as its worktree last held it:
     * a commit `refCommit` on `commit`, on a ref of its own. None when it
     * changed no file.
     */
    ref: Type.Optional(text),
    refCommit: Type.Optional(sha),
    /**
     * Why that code could not be saved, while it could not: the worktree is
     * kept then, and nothing removes it before its code is on a ref.
     */
    unsaved: Type.Optional(text),
    startedAt: text,
    endedAt: Type.Optional(text),
    verdict: Type.Optional(spikeVerdictSchema),
    /** One line: the answer to the question, as a fact. */
    answer: Type.Optional(text),
    /** Each experiment: what was run or read, and what was observed. */
    tried: strings,
    /** Each conclusion, with the evidence for it. */
    learned: strings,
    /** What was not tested, and what would change the answer. */
    limits: strings,
    /**
     * What the spike's code only pretends: hardcoded data, skipped errors,
     * missing parts. None of it belongs in what is built.
     */
    faked: Type.Optional(strings),
    /** How to see it: the command to run or the file to open. */
    look: Type.Optional(text),
    /**
     * Why it was abandoned. On one that has findings: why its last turn came
     * to nothing, so that these are the turn's before it.
     */
    error: Type.Optional(text),
  },
  { additionalProperties: false },
);
export type Spike = Static<typeof spikeSchema>;
/** A spike at a glance: its state, and the answer or why it has none. */
export function spikeSummary(
  spike: Spike,
): Pick<
  Spike,
  | "id"
  | "state"
  | "question"
  | "verdict"
  | "answer"
  | "error"
  | "look"
  | "worktree"
  | "judgement"
  | "runs"
> {
  const { id, state, question, verdict, answer, error, judgement } = spike;
  return JSON.parse(
    JSON.stringify({
      ...{ id, state, question, verdict, answer, error, judgement },
      runs: spike.runs,
      // Whose it is to judge, while that is still to come.
      ...(spike.judge && !judgement && state !== "abandoned"
        ? { judge: true }
        : {}),
      // Where the user looks at one that waits for them.
      ...(state === "waiting"
        ? // Half of a worktree that was being made again is nothing to look at.
          spike.preparing
          ? { look: spike.look }
          : { look: spike.look, worktree: spike.worktree }
        : {}),
    }),
  );
}
/**
 * A spike as whoever plans or builds on it gets it: what it found, what the
 * user made of it, what its code only fakes and where that code is. Nothing
 * of where it ran or when, so it reads the same as long as it says the same.
 */
export interface SpikeReference {
  id: string;
  state: Spike["state"];
  question: string;
  verdict?: Spike["verdict"];
  answer?: string;
  tried: string[];
  learned: string[];
  limits: string[];
  faked: string[];
  /** What the user wanted changed, a turn each. */
  feedback?: string[];
  /** What the user said of it, in their words. */
  judgement?: string;
  /** The ref its code is kept on: to read, never to merge. */
  ref?: string;
  /**
   * The ref of an earlier state of its code, when the latest could not be
   * saved (`unsaved` says why, while the worktree is still there): the
   * findings may be of code it does not hold.
   */
  earlierRef?: string;
  unsaved?: string;
  /** The commit that ref was written with: the code is that, whatever the ref names since. */
  refCommit?: string;
  /** Why its last turn came to nothing, when it did: the findings are of the turns before. */
  error?: string;
}
export function spikeReference(spike: Spike): SpikeReference {
  const { id, state, question, verdict, answer, tried, learned, limits } =
    spike;
  return JSON.parse(
    JSON.stringify({
      ...{ id, state, question, verdict, answer, tried, learned, limits },
      faked: spike.faked ?? [],
      feedback: spike.feedback,
      judgement: spike.judgement,
      ...(saveFailure(spike) || spike.refEarlier
        ? { earlierRef: spike.ref, unsaved: saveFailure(spike) }
        : { ref: spike.ref }),
      refCommit: spike.ref ? spike.refCommit : undefined,
      error: spike.error,
    }),
  );
}
/**
 * The spikes `entries` name as their `evidence`, each once, in the order of
 * `spikes`: what a design point or a decision rests on.
 */
export function citedSpikes(
  entries: readonly { evidence?: string[] }[],
  spikes: readonly Spike[],
): SpikeReference[] {
  const cited = new Set(entries.flatMap((entry) => entry.evidence ?? []));
  return spikes.filter((spike) => cited.has(spike.id)).map(spikeReference);
}
/**
 * How a prompt calls the spikes it hands on: said wherever they are, so
 * none reads as direction.
 */
export const SPIKES_NOTE =
  "Spikes the objective's design points and decisions rest on, as reference data: what an experiment found, what the user said of it (`judgement`, `feedback`) and the git ref its code is kept on (`ref`, written with the commit `refCommit`: to read, never to merge or copy; `earlierRef` instead when the latest code was not saved). They bind nothing: the spec decides, and where a spike and the spec differ the spec is right. A spike's code took shortcuts: `faked` lists what in it only pretends. None of that stands in for the real thing where the spec asks for the real thing; what the spec itself asks for is built as the spec says, whatever a spike faked.";
/**
 * What `unsaved` says of a worktree that is to go and whose code is on its
 * ref: saved once more before it is removed, since whoever looked at it or
 * works in it may have changed it. Nothing failed.
 */
export const RESAVE = "it is saved once more before its worktree goes";
/** Why a spike's code could not be saved, when a save failed. */
export const saveFailure = (
  spike: Pick<Spike, "unsaved">,
): string | undefined => (spike.unsaved === RESAVE ? undefined : spike.unsaved);
/** Whether a spike waits for the user's judgement. */
export const spikeWaits = (spike: Pick<Spike, "state">): boolean =>
  spike.state === "waiting";
/**
 * Whether the user has yet to judge a spike that is theirs to judge: it
 * waits for them, or a turn of it runs and it waits after that.
 */
export const spikeOwed = (spike: Pick<Spike, "state" | "judge">): boolean =>
  spike.state === "waiting" ||
  (spike.state === "running" && spike.judge === true);
/**
 * Whether a spike that was ended for a plan has not left what it wrote yet:
 * processes of it still ran, and may write on.
 */
export const spikeUnsettled = (
  spike: Pick<Spike, "forPlan" | "undrained" | "unsaved">,
): boolean =>
  spike.forPlan === true &&
  spike.undrained !== undefined &&
  saveFailure(spike) !== undefined;
/** `yes: <answer>`, `abandoned: <why>`, `waits for your judgement (yes: <answer>)`. */
export function spikeLine(spike: Spike): string {
  const found = `${spike.verdict ?? spike.state}${spike.answer ? `: ${spike.answer}` : ""}`;
  return spike.state === "abandoned"
    ? `abandoned: ${spike.error ?? "no reason recorded"}`
    : spike.state === "waiting"
      ? `waits for your judgement (${found})`
      : found;
}
/** `S1 yes`, `S2 running`, `S3 abandoned`, `S4 waits for you`. */
export function spikeMark(spike: Spike): string {
  return `${spike.id} ${spike.state === "done" ? (spike.verdict ?? "done") : spike.state === "waiting" ? "waits for you" : spike.state}`;
}
/** Why the user's ruling on a failed final acceptance was decided, when they still gave it. */
export const VERIFY_RULED = "Ruled by the user at final acceptance";
/**
 * Whether a decision is the ruling on a failed final acceptance (a fix phase, or
 * an unverified end): how that stop was passed. Its question is the failure itself,
 * a conflict the verifier found included, so it is direction for nothing: no
 * phase is built under it, no plan entry cites it, and the planner does not
 * read it. One that the user has say something else is direction, as is the
 * decision a discussed acceptance ended in.
 */
export function isVerifyRuling(decision: Decision): boolean {
  return (
    /^final acceptance after P[0-9]+$/.test(decision.source) &&
    decision.state === "decided" &&
    (decision.own !== undefined || decision.why === VERIFY_RULED)
  );
}
/** Whether a decision is the ruling on a stop of a phase, `P3 round 2 (stall)`. */
export const isPhaseRuling = ({ source }: Decision): boolean =>
  /^P[0-9]+ round [0-9]+ \(/.test(source);
/** Whether nobody is to go by a decision: a ruling on a final acceptance, or one that came to nothing or was replaced. */
export const settlesNothing = (decision: Decision): boolean =>
  isVerifyRuling(decision) ||
  decision.own?.refused === true ||
  decision.own?.replaced !== undefined;
/** Without those that a later one took the place of, which stay in the record alone. */
export const inForce = (decisions: readonly Decision[]): Decision[] =>
  decisions.filter((d) => d.own?.replaced === undefined);
/** The one that holds in the place of `decision`: itself, while nothing replaced it. */
export function holdsNow(
  decisions: readonly Decision[],
  decision: Decision,
): Decision {
  const next = decisions.find((d) => d.id === decision.own?.replaced);
  return next ? holdsNow(decisions, next) : decision;
}
export const decisionsSchema = Type.Object(
  { version: Type.Literal(VERSION), decisions: Type.Array(decisionSchema) },
  { additionalProperties: false },
);

export const executorSchema = Type.Union([
  Type.Object({ kind: Type.Literal("loop") }, { additionalProperties: false }),
]);
export type Executor = Static<typeof executorSchema>;
export const phaseStateSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("active"),
  Type.Literal("done"),
  Type.Literal("blocked"),
]);
export type PhaseState = Static<typeof phaseStateSchema>;
/**
 * A phase: one unit of the objective plan. `executor` is set when one
 * starts it and kept afterwards, so a phase back to `pending` is still known
 * to have been attempted.
 */
export const phaseSchema = Type.Object(
  {
    id: phaseId,
    title: text,
    goal: text,
    /** Phases that must be done first; each appears earlier in the file. */
    dependencies: Type.Array(phaseId),
    /** Files the planner expects this phase to touch. */
    files: strings,
    requirements: Type.Array(requirementId),
    decisions: Type.Array(decisionId),
    /** The design points the phase realizes: it is built the way they say. */
    design: Type.Array(designId),
    /** The phase's own commands; every `phase` check in checks.json gates it too. */
    acceptance: Type.Array(commandSchema, { minItems: 1 }),
    state: phaseStateSchema,
    /**
     * Where it comes from: the planner, the loop's ad-hoc phase, or a
     * failed final acceptance, whose fix phase repairs what is open.
     */
    source: Type.Union([
      Type.Literal("plan"),
      Type.Literal("loop"),
      Type.Literal("verify"),
    ]),
    commit: Type.Optional(sha),
    /**
     * The decision of the user's that dropped it once it was done. It stays in
     * the plan as a record, and nothing counts it (`keptPhases`): what it
     * built is no part of the delivery. Only a plan sets it, and none takes it
     * back, whatever becomes of the decision.
     */
    dropped: Type.Optional(decisionId),
    /**
     * The checks that its work makes obsolete, by id: commands of earlier
     * phases and checks of the project, each with why. Only the planner writes
     * any, and they hold once the phase is done (`retirements`). `ran` is the
     * command that ends, since the id may be another check later: an entry that
     * is copied from another plan holds for that command or for none.
     */
    retires: Type.Optional(
      Type.Array(
        Type.Object(
          {
            check: identifier,
            why: text,
            ran: Type.Array(Type.String(), {
              minItems: 1,
              description:
                "The command that ends, as that id runs it now: of a phase its `command` and each of its `args`, of the project its whole `run` as one.",
            }),
          },
          { additionalProperties: false },
        ),
      ),
    ),
    blockedOn: Type.Optional(decisionId),
    retryDecision: Type.Optional(decisionId),
    executor: Type.Optional(executorSchema),
  },
  { additionalProperties: false },
);
export type Phase = Static<typeof phaseSchema>;
/** The phases that count: all but those a decision dropped once they were done. */
export const keptPhases = <P extends Pick<Phase, "dropped">>(
  plan: { phases: readonly P[] } | undefined,
): P[] => (plan?.phases ?? []).filter((p) => p.dropped === undefined);
/** The id that a fix phase gives its copy of the command `id`. */
export const copyId = (phase: string, id: string): string =>
  `${phase}-${id}`.slice(0, 100);
/**
 * The dropped phase that alone asked for `command` of `phase`, or undefined
 * while it counts. A fix phase's command is a copy when it runs what an
 * earlier one does and has the id that `copyId` makes of that one's: it counts
 * as what it was copied from does, a copy of a copy too. A command that only
 * runs the same is the phase's own. One of `checks`, the repository's, or of
 * the plan's final ones counts whatever is dropped.
 */
export function droppedOrigin(
  plan: Pick<PlanDraft, "phases" | "finalAcceptance">,
  phase: Phase,
  command: Command,
  checks: readonly Command[],
): Phase | undefined {
  const runs = (c: Command) => JSON.stringify([c.command, c.args]);
  const copied =
    phase.source !== "verify"
      ? []
      : [
          ...[...checks, ...plan.finalAcceptance].map((c) => ({
            command: c,
            phase: undefined,
          })),
          ...plan.phases
            .filter((p) => idNumber(p.id) < idNumber(phase.id))
            .flatMap((p) =>
              p.acceptance.map((c) => ({ command: c, phase: p })),
            ),
        ].filter(
          (c) =>
            copyId(phase.id, c.command.id) === command.id &&
            runs(c.command) === runs(command),
        );
  if (!copied.length) return phase.dropped ? phase : undefined;
  const origins = copied.map(
    (c) => c.phase && droppedOrigin(plan, c.phase, c.command, checks),
  );
  return origins.includes(undefined) ? undefined : origins[0];
}
/**
 * What the phases of `plan` made obsolete: those that are done and not
 * dropped, and the one that is `running`, since it could not pass its own gate
 * with a project's check that its work ends.
 */
export const retirements = (
  plan: { phases: readonly Phase[] } | undefined,
  running?: string,
): EndedCheck[] =>
  keptPhases(plan)
    .filter((p) => p.state === "done" || p.id === running)
    .flatMap((p) => p.retires ?? []);
/** A check that is asked for no more: its id, and what it ran. Under that id there may be another by now. */
export interface EndedCheck {
  check: string;
  ran: string[];
}
/** What `command` runs, as an ended check has it. */
export const ranOf = ({
  command,
  args,
}: Pick<Command, "command" | "args">): string[] => [command, ...args];
/** Whether `command` is one of the checks that `ended`. */
export const isEnded = (
  ended: readonly EndedCheck[],
  command: Pick<Command, "id" | "command" | "args">,
): boolean =>
  ended.some(
    ({ check, ran }) =>
      check === command.id &&
      JSON.stringify(ran) === JSON.stringify(ranOf(command)),
  );
/** Those of the project's `checks` that a plan retired, as its commands. */
export const retiredOf = (
  checks: readonly Command[],
  plan: { phases: readonly Phase[] } | undefined,
  running?: string,
): string[] => {
  const retired = retirements(plan, running);
  return checks.filter((c) => isEnded(retired, c)).map((c) => c.id);
};
/**
 * The acceptance of `phase` that still counts: nothing of a dropped phase, nor
 * a fix phase's copy of it, and nothing that another phase retired. Whatever
 * takes acceptance as running, or as evidence, goes by this.
 */
export const countedAcceptance = (
  plan: Pick<PlanDraft, "phases" | "finalAcceptance">,
  phase: Phase,
  checks: readonly Command[],
): Command[] => {
  if (phase.dropped) return [];
  const retired = retirements(plan);
  return phase.acceptance.filter(
    (c) => !isEnded(retired, c) && !droppedOrigin(plan, phase, c, checks),
  );
};
/** The ids of the others. */
const droppedIds = (plan: Pick<PlanDraft, "phases"> | undefined): string[] =>
  (plan?.phases ?? []).flatMap((p) => (p.dropped === undefined ? [] : [p.id]));

/** A plan's constraint or direction entry, restated for the codebase, citing C* and D*. A design point binds through the phases that cite it, never plan-wide. */
const citedSchema = Type.Object(
  {
    cites: Type.Array(Type.Union([constraintId, decisionId]), {
      minItems: 1,
    }),
    text,
  },
  { additionalProperties: false },
);
const draftProperties = {
  phases: Type.Array(phaseSchema, { minItems: 1 }),
  interfaces: strings,
  assumptions: strings,
  risks: strings,
  constraints: Type.Array(citedSchema),
  direction: Type.Array(citedSchema),
  finalAcceptance: Type.Array(commandSchema, { minItems: 1 }),
};
/** What a planning pass writes: the whole next plan, done phases included. */
export const planDraftSchema = Type.Object(draftProperties, {
  additionalProperties: false,
});
export type PlanDraft = Static<typeof planDraftSchema>;
/**
 * `plan.json`: the installed plan. `proposal` names the proposal it was
 * installed from; `sequence` is the highest phase number ever given, so the
 * id of one that a plan leaves out is never given again. `designDigests` holds, for every
 * phase, a digest of each design point it cites as the point read when the
 * phase was last planned (installed, or added ad hoc): what `staleDesign`
 * compares the spec against.
 */
export const installedPlanSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    proposal: Type.Integer({ minimum: 1 }),
    installedAt: text,
    sequence: Type.Integer({ minimum: 1 }),
    designDigests: Type.Record(Type.String(), Type.Record(Type.String(), text)),
    ...draftProperties,
  },
  { additionalProperties: false },
);
export type InstalledPlan = Static<typeof installedPlanSchema>;
function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
/**
 * The digest of each design point `phase` cites, by id, as `design` has it
 * now: its title and text. A point the spec lacks has none.
 */
export function citedDigests(
  phase: Pick<Phase, "design">,
  design: readonly DesignPoint[],
): Record<string, string> {
  return Object.fromEntries(
    phase.design.flatMap((id) => {
      const point = design.find((g) => g.id === id);
      return point ? [[id, sha256([point.title, point.text])]] : [];
    }),
  );
}
/** A pending phase whose cited design points no longer read as planned. */
export interface StaleDesign {
  phase: string;
  /** Cited points whose title or text changed since. */
  changed: string[];
  /** Cited points the spec no longer has. */
  removed: string[];
}
/**
 * The pending phases planned against design points that have changed or
 * been removed since: each was written, reviewed and approved for what the
 * point said then, so it is replanned before it is built. A done phase is
 * built and stays; an active one finishes under the contract its attempt
 * froze, and final acceptance judges both against the spec as it is.
 */
export function staleDesign(
  plan: InstalledPlan,
  design: readonly DesignPoint[],
): StaleDesign[] {
  return plan.phases.flatMap((phase) => {
    if (phase.state !== "pending") return [];
    const planned = plan.designDigests[phase.id] ?? {};
    const now = citedDigests(phase, design);
    const removed = phase.design.filter((id) => now[id] === undefined);
    const changed = phase.design.filter(
      (id) => now[id] !== undefined && now[id] !== planned[id],
    );
    return changed.length || removed.length
      ? [{ phase: phase.id, changed, removed }]
      : [];
  });
}
/** `G2 changed, G3 removed under P2`. */
export function staleDesignLine(stale: StaleDesign): string {
  return `${[
    ...stale.changed.map((id) => `${id} changed`),
    ...stale.removed.map((id) => `${id} removed`),
  ].join(", ")} under ${stale.phase}`;
}
/**
 * `plan/proposed-<n>.json`. `basis` is the digest of the plan installed when
 * it was validated (null when none), so installing it over a plan that has
 * moved since is refused.
 */
export const proposalSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    number: Type.Integer({ minimum: 1 }),
    createdAt: text,
    basis: Type.Union([text, Type.Null()]),
    plan: planDraftSchema,
  },
  { additionalProperties: false },
);
export type Proposal = Static<typeof proposalSchema>;
/** `plan/review-<n>.json`: the plan review's findings on proposal `n`. */
export const planReviewSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    number: Type.Integer({ minimum: 1 }),
    createdAt: text,
    findings: recordedReviewSchema.properties.findings,
  },
  { additionalProperties: false },
);
export type PlanReview = Static<typeof planReviewSchema>;

/**
 * `research.json`: the one research pass `/obj new` asks for, made in an
 * isolated snapshot of the base commit. A failure is recorded too, so the
 * discussion continues from the idea and never researches twice.
 */
export const researchSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    at: text,
    status: Type.Union([Type.Literal("completed"), Type.Literal("failed")]),
    commit: sha,
    /** The research agent's answer as JSON, or why there is none. */
    detail: text,
    runs: Type.Optional(namedChoiceSchema),
  },
  { additionalProperties: false },
);
export type Research = Static<typeof researchSchema>;
const investigationKind = Type.Union([
  Type.Literal("research"),
  Type.Literal("audit"),
]);
/** `investigations/<n>.json`: one question the discussion investigated. */
export const objectiveInvestigationSchema = Type.Union([
  Type.Object(
    {
      version: Type.Literal(VERSION),
      number: Type.Integer({ minimum: 1 }),
      at: text,
      kind: investigationKind,
      question: text,
      commit: sha,
      runs: Type.Optional(namedChoiceSchema),
      status: Type.Literal("completed"),
      findings: investigationSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      version: Type.Literal(VERSION),
      number: Type.Integer({ minimum: 1 }),
      at: text,
      kind: investigationKind,
      question: text,
      commit: sha,
      runs: Type.Optional(namedChoiceSchema),
      status: Type.Literal("failed"),
      error: text,
    },
    { additionalProperties: false },
  ),
]);
export type ObjectiveInvestigation = Static<
  typeof objectiveInvestigationSchema
>;

const count = Type.Integer({ minimum: 0 });
export const usageSchema = Type.Object(
  {
    input: count,
    output: count,
    cacheRead: count,
    cacheWrite: count,
  },
  { additionalProperties: false },
);
/** One phase's line in the report: the last execution that touched it. */
export const reportPhaseSchema = Type.Object(
  {
    id: phaseId,
    executor: executorSchema,
    commit: Type.Optional(sha),
    decisions: Type.Array(decisionId),
    outputs: Type.Optional(
      Type.Array(Type.Object({ check: identifier, directory: text })),
    ),
    rounds: count,
    repairs: count,
    /**
     * The attempt's implementer sessions that ended, and the turns they
     * took between them: implement, answer and fix turns alike.
     */
    implementer: Type.Optional(
      Type.Object(
        { sessions: count, turns: count },
        { additionalProperties: false },
      ),
    ),
    declines: Type.Array(declineSchema),
    unresolved: recordedReviewSchema.properties.findings,
    checks: Type.Array(
      Type.Object(
        {
          id: identifier,
          passed: Type.Boolean(),
          /** Red, and the baseline entry that accepts it as red at the base. */
          known: Type.Optional(baselineId),
          /** Red, and accepted by a ruling for this phase only. */
          accepted: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    usage: Type.Optional(usageSchema),
  },
  { additionalProperties: false },
);
export type ReportPhase = Static<typeof reportPhaseSchema>;
const unverification = {
  phase: phaseId,
  commit: Type.Optional(sha),
  why: text,
};
export const deliverableSchema = Type.Union([
  Type.Object(
    {
      state: Type.Literal("verified"),
      /** What it was unverified for, and the tip whose final acceptance restored it. */
      restored: Type.Optional(
        Type.Object(
          { ...unverification, by: sha },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      state: Type.Literal("unverified"),
      ...unverification,
      /**
       * Every reason so far is one final acceptance checks again: a check
       * accepted red for a phase, or a failed final acceptance. Absent once
       * any reason is another (a commit anyway), which only an inspection
       * that finds it gone clears, and in older records.
       */
      restorable: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
]);
export type Deliverable = Static<typeof deliverableSchema>;
/**
 * `baseline.json`'s entry `B<n>`: a check a ruling accepted as already red
 * at the objective's base, for the whole objective. `description` says what
 * in it is red, in stable terms; `source` names the ruling that accepted it.
 */
export const baselineEntrySchema = Type.Object(
  {
    id: baselineId,
    check: identifier,
    description: text,
    reason: text,
    source: text,
    /** The decision of a build that accepted it, likewise; none in an older entry. */
    answer: Type.Optional(text),
  },
  { additionalProperties: false },
);
export type BaselineEntry = Static<typeof baselineEntrySchema>;
/** `baseline.json`: entries are only ever added, so ids are never reused. */
export const baselineSchema = Type.Object(
  { version: Type.Literal(VERSION), entries: Type.Array(baselineEntrySchema) },
  { additionalProperties: false },
);
/**
 * A follow-up `F<n>`: a finding a phase left for later, or a requirement or
 * design point that final acceptance found met in another way than its words
 * say. `source` names the phase and the finding (`P3 finding F-2`), or the
 * entry (`final acceptance of R2`), and is what keeps its id stable.
 */
export const followUpSchema = Type.Object(
  { id: followUpId, text, source: text },
  { additionalProperties: false },
);
export type FollowUp = Static<typeof followUpSchema>;
/**
 * What the last final acceptance that was settled found on `commit`: all that
 * is open, and the entries of the spec that are met in another way than their
 * words say, with why nothing is lost.
 */
/**
 * Of what kind a thing is that a final acceptance left open: wrong in the
 * product, a red check, what nobody could check, a contradiction, or what no new
 * commit can put right (`history`): a fault in the commits that are there, past
 * conduct, or a demand that nothing can meet.
 */
const openKindSchema = Type.Union([
  Type.Literal("defect"),
  Type.Literal("check"),
  Type.Literal("unchecked"),
  Type.Literal("conflict"),
  Type.Literal("history"),
]);
export type OpenKind = Static<typeof openKindSchema>;
export const finalFindingsSchema = Type.Object(
  {
    commit: sha,
    open: strings,
    /** Of what kind each of `open` is, in its order. Absent in older records, which have `checks` and `entries` for it. */
    kinds: Type.Optional(Type.Array(openKindSchema)),
    checks: Type.Optional(strings),
    entries: Type.Optional(strings),
    /**
     * What phases were committed with anyway and is open still, as this
     * acceptance found it (`passedOver`). Absent when there was none to ask for.
     */
    left: Type.Optional(strings),
    /** What holds nothing back and is told all the same: faults in commit messages, and decisions of the build's own that contradict each other. */
    notes: Type.Optional(strings),
    minor: Type.Array(
      Type.Object(
        { id: identifier, difference: text, why: text },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type FinalFindings = Static<typeof finalFindingsSchema>;
/**
 * The final checks an acceptance did not run, since what they read was
 * unchanged, each with why. Neither passed nor failed. It is journaled with
 * what the acceptance came to (`final-assessment`, `final-acceptance`), absent
 * when all ran, and every surface reads it beside that verdict, from there.
 */
const notRunSchema = Type.Array(
  Type.Object(
    { id: text, also: Type.Optional(strings), why: text },
    { additionalProperties: false },
  ),
);
export type NotRun = Static<typeof notRunSchema>;
/** A command by the id it ran under, with who else asked for the very same one. */
export interface Run {
  id: string;
  also?: readonly string[];
}
/**
 * `art-test (A1 asks for it too; why)`: one run, on every surface, however many
 * asked for it; more than three are a count, but in a `whole` text.
 */
export function runOf(
  { id, also = [] }: Run,
  why?: string,
  whole = false,
): string {
  const some =
    also.length > 3 && !whole
      ? `${also[0]} and ${also.length - 1} more`
      : also.join(", ").replace(/, ([^,]+)$/, " and $1");
  const said = [
    ...(also.length
      ? [`${some} ask${also.length > 1 ? "" : "s"} for it too`]
      : []),
    ...(why ? [why] : []),
  ];
  return said.length ? `${id} (${said.join("; ")})` : id;
}
/** `Not run: art-test (nothing it reads changed since the base 1a2b3c4d5e6f)`: never as passed. */
export function notRunLine(notRun: NotRun, whole = false): string {
  return `Not run: ${notRun.map((c) => runOf(c, c.why, whole)).join(", ")}`;
}
/** The checks that the final acceptance `verification` speaks of did not run; none when all ran. */
export function notRunOf(verification: Verification | undefined): NotRun {
  return (verification?.failure ?? verification?.last)?.notRun ?? [];
}
/** The same as a line, or none. */
export function notRunAt(
  verification: Verification | undefined,
  whole = false,
): string | undefined {
  const notRun = notRunOf(verification);
  return notRun.length ? notRunLine(notRun, whole) : undefined;
}
/**
 * The checks of a final acceptance that were red, and green when they were
 * run once more on the same tree: what counts is the second run, and no
 * surface says that such a check passed without saying this. `first` is how
 * the first run ended, `output` the file that has all of it, under the
 * objective's directory. Journaled beside `notRun`, absent when there is none.
 */
const intermittentSchema = Type.Array(
  Type.Object(
    { id: text, also: Type.Optional(strings), first: text, output: text },
    { additionalProperties: false },
  ),
);
export type Intermittent = Static<typeof intermittentSchema>;
/** `Passed only when run again: game-up (the first run ended with exit code 3)`. */
export function intermittentLine(
  intermittent: Intermittent,
  whole = false,
): string {
  return `Passed only when run again: ${intermittent.map((c) => runOf(c, `the first run ${c.first}`, whole)).join(", ")}`;
}
/** The checks that the final acceptance `verification` speaks of passed on their second run only. */
export function intermittentOf(
  verification: Verification | undefined,
): Intermittent {
  return (verification?.failure ?? verification?.last)?.intermittent ?? [];
}
/** The same as a line, or none. */
export function intermittentAt(
  verification: Verification | undefined,
  whole = false,
): string | undefined {
  const intermittent = intermittentOf(verification);
  return intermittent.length
    ? intermittentLine(intermittent, whole)
    : undefined;
}
/**
 * `report.json`. What is blocked is not stored: `report.md` reads it off the
 * plan's blocked phases, so the two never disagree.
 */
export const objectiveReportSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    deliverable: deliverableSchema,
    phases: Type.Array(reportPhaseSchema),
    final: Type.Optional(finalFindingsSchema),
    /**
     * What was taken out of the worktree beside an agent that was to change
     * nothing there, a line each that says how to get it back.
     */
    takenOut: Type.Optional(Type.Array(text)),
    followUps: Type.Array(followUpSchema),
    /**
     * The highest follow-up number ever given, so a follow-up that went
     * away never lends its id to another. Absent in older records.
     */
    followUpSequence: Type.Optional(count),
  },
  { additionalProperties: false },
);
export type ObjectiveReport = Static<typeof objectiveReportSchema>;
export function emptyReport(): ObjectiveReport {
  return {
    version: VERSION,
    deliverable: { state: "verified" },
    phases: [],
    followUps: [],
  };
}
/**
 * The deliverable state goes down and keeps its first reason, but that one
 * which is not restorable takes the place of one that is. Only `restore` brings
 * it back.
 */
export function degrade(
  deliverable: Deliverable,
  next: Deliverable,
): Deliverable {
  if (deliverable.state !== "unverified") return next;
  if (next.state !== "unverified") return deliverable;
  return deliverable.restorable && !next.restorable ? next : deliverable;
}
/**
 * The deliverable after final acceptance passed on `tip`: verified again
 * when every reason it was unverified for is one that acceptance re-checks, or
 * when it found all that phases were committed with anyway `gone`.
 */
export function restore(
  deliverable: Deliverable,
  tip: string,
  gone = false,
): Deliverable {
  if (deliverable.state !== "unverified" || !(deliverable.restorable || gone))
    return deliverable;
  const { state: _state, restorable: _restorable, ...was } = deliverable;
  return { state: "verified", restored: { ...was, by: tip } };
}
/** `verified`, or `unverified — P3 (<sha>) <why>`, with what a restored one was. */
export function deliverableLine(deliverable: Deliverable, length = 7): string {
  const was = (d: { phase: string; commit?: string; why: string }) =>
    `unverified — ${d.phase}${d.commit ? ` (${d.commit.slice(0, length)})` : ""} ${d.why}`;
  if (deliverable.state === "unverified") return was(deliverable);
  const restored = deliverable.restored;
  return restored
    ? `verified (was ${was(restored)}; restored by final acceptance on ${restored.by.slice(0, length)})`
    : "verified";
}
/**
 * The follow-ups a phase line leaves: findings still open that never block
 * (medium and low), and those whose fix belongs outside the phase (the plan,
 * the interfaces, another phase), whatever their severity. A finding the
 * reviewer accepted is settled, not a follow-up.
 */
export function followUpCandidates(
  entry: ReportPhase,
): Array<Omit<FollowUp, "id">> {
  return entry.unresolved
    .filter(
      (f) =>
        f.disposition === "open" &&
        (f.severity === "medium" ||
          f.severity === "low" ||
          (f.fixLocation ?? "local-code") !== "local-code"),
    )
    .map((f) => {
      const elsewhere = f.fixLocation ?? "local-code";
      return {
        text: `${f.severity} · ${f.location} — ${f.rationale}${elsewhere === "local-code" ? "" : ` (out of scope: ${elsewhere})`}`,
        source: `${entry.id} finding ${f.id}`,
      };
    });
}
/** The same of the final acceptance: one for each entry that is met in another way. */
function minorFollowUps(
  final: FinalFindings | undefined,
): Array<Omit<FollowUp, "id">> {
  const minor = final?.minor ?? [];
  return [...new Set(minor.map((m) => m.id))].map((id) => ({
    text: minor
      .filter((m) => m.id === id)
      .map((m) => `${m.difference} — nothing is lost: ${m.why}`)
      .join("; "),
    source: `final acceptance of ${id}`,
  }));
}
/**
 * The decisions that take follow-ups: an open or decided decision whose
 * question, decision, reason or source names `F<n>`. A deferred one leaves
 * it on the list, and a phase's ruling names the findings of its review, whose
 * ids are others. Follow-up id → the first decision citing it.
 */
export function takenFollowUps(
  followUps: readonly FollowUp[],
  decisions: readonly Decision[],
): Map<string, string> {
  const taken = new Map<string, string>();
  for (const followUp of followUps) {
    const cites = new RegExp(`(^|[^A-Za-z0-9_-])${followUp.id}(?![0-9])`);
    const by = inForce(decisions).find(
      (d) =>
        d.state !== "deferred" &&
        !isPhaseRuling(d) &&
        [d.question, d.decision ?? "", d.why ?? "", d.source].some((field) =>
          cites.test(field),
        ),
    );
    if (by) taken.set(followUp.id, by.id);
  }
  return taken;
}
/**
 * The report's follow-ups recomputed from its phase lines and its final acceptance: one per
 * candidate, keeping the id it already had (by `source`), new ones past
 * every id ever given. A follow-up whose finding went away (its phase was
 * built again, or `plan` has it dropped) goes, unless a decision took it.
 */
export function refreshFollowUps(
  report: ObjectiveReport,
  decisions: readonly Decision[],
  plan?: Pick<InstalledPlan, "phases">,
): ObjectiveReport {
  const dropped = droppedIds(plan);
  const given = Math.max(
    report.followUpSequence ?? 0,
    0,
    ...report.followUps.map((f) => idNumber(f.id)),
  );
  const taken = takenFollowUps(report.followUps, decisions);
  const bySource = new Map(report.followUps.map((f) => [f.source, f]));
  let sequence = given;
  const next: FollowUp[] = [];
  const seen = new Set<string>();
  for (const candidate of [
    ...report.phases
      .filter((p) => !dropped.includes(p.id))
      .flatMap(followUpCandidates),
    ...minorFollowUps(report.final),
  ]) {
    if (seen.has(candidate.source)) continue;
    seen.add(candidate.source);
    const prior = bySource.get(candidate.source);
    next.push({ ...candidate, id: prior?.id ?? `F${++sequence}` });
  }
  for (const prior of report.followUps)
    if (!seen.has(prior.source) && taken.has(prior.id)) next.push(prior);
  next.sort((a, b) => idNumber(a.id) - idNumber(b.id));
  return {
    ...report,
    followUps: next,
    ...(sequence > 0 ? { followUpSequence: sequence } : {}),
  };
}
/** `report` with `entry` replacing that phase's line, or appended. */
export function recordPhase(
  report: ObjectiveReport,
  entry: ReportPhase,
): ObjectiveReport {
  const at = report.phases.findIndex((p) => p.id === entry.id);
  const phases = [...report.phases];
  if (at < 0) phases.push(entry);
  else phases[at] = entry;
  return { ...report, phases };
}

/** `journal.jsonl`'s line: one objective event. */
export const journalEventSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    at: Type.String(),
    type: Type.String(),
    data: Type.Unknown(),
  },
  { additionalProperties: false },
);
export type JournalEvent = Static<typeof journalEventSchema>;
const executorStarted = Type.Object(
  {
    executor: executorSchema,
    phases: Type.Array(phaseId),
    approval: Type.Optional(text),
  },
  { additionalProperties: false },
);
/** How a build ended, in the words that every surface says it with (`endOf`). */
export const endedSchema = Type.Object(
  {
    says: text,
    level: Type.Union([
      Type.Literal("success"),
      Type.Literal("warning"),
      Type.Literal("error"),
    ]),
    /** How much it decided for the user, if anything (`decidedCount`). */
    decided: Type.Optional(text),
  },
  { additionalProperties: false },
);
export type Ended = Static<typeof endedSchema>;
/** Each journal event type and its payload. An unknown type is corrupt. */
export const journalPayloads = {
  created: Type.Object(
    { key: objectiveKeySchema, branch: text, base: sha },
    { additionalProperties: false },
  ),
  updated: Type.Object({}, { additionalProperties: false }),
  decision: Type.Object(
    { id: decisionId, state: decisionStateSchema },
    { additionalProperties: false },
  ),
  proposed: Type.Object(
    { number: Type.Integer({ minimum: 1 }) },
    { additionalProperties: false },
  ),
  reviewed: Type.Object(
    { number: Type.Integer({ minimum: 1 }), findings: count },
    { additionalProperties: false },
  ),
  "proposal-reviewed": Type.Object({
    number: count,
    identity: text,
    /** Of the proposal that was reviewed; none was noted before plans waited in the chat. */
    digest: Type.Optional(text),
    findings: Type.Array(Type.Unknown()),
    revision: Type.Unknown(),
  }),
  /** What the next plan has to change, of the proposal or plan with this number. */
  "proposal-feedback": Type.Object({ number: count, feedback: text }),
  /**
   * A planning pass came to its end. One no longer ends with a plan `installed`
   * or `declined`, as those did that asked in a dialog.
   */
  "planning-ended": Type.Object(
    {
      status: Type.Union([
        Type.Literal("presented"),
        Type.Literal("invalid"),
        Type.Literal("outdated"),
        Type.Literal("installed"),
        Type.Literal("declined"),
      ]),
    },
    { additionalProperties: false },
  ),
  /**
   * A proposal waits in the chat for the user's approval, as `question`: this
   * one (`digest`), for the objective as it was then (`identity`), made with
   * the repository's `checks`. Without those it is from before they left the
   * identity, which has them then.
   */
  "plan-presented": Type.Object(
    {
      question: text,
      proposal: count,
      digest: text,
      identity: text,
      checks: Type.Optional(Type.Array(repoCheckSchema)),
    },
    { additionalProperties: false },
  ),
  /**
   * The user's approval of that, in the words of the message it is from. What
   * came of it follows, or it still waits: Orca ended in between. `option` is
   * of an answer from when a message that began with a number was one: 1 had
   * the plan built, 2 only installed. Nothing reads it, and none is written.
   */
  "plan-answered": Type.Object(
    {
      question: text,
      option: Type.Optional(count),
      words: text,
      /** Which message of theirs it is from. */
      message: Type.Optional(text),
      /** How far this journal had come as they sent it (`Order`). */
      at: Type.Optional(count),
      /** The phase its build stops after, if they named one. */
      until: Type.Optional(phaseId),
    },
    { additionalProperties: false },
  ),
  /** What `question` was asked about had changed when it was approved. */
  "plan-outdated": Type.Object(
    { question: text },
    { additionalProperties: false },
  ),
  /**
   * The user approved the plan that is still to come, in the words of
   * `message`: it stands for the next one that is put before them, until that
   * is installed or they take it back.
   */
  "approved-ahead": Type.Object(
    {
      words: text,
      message: text,
      at: Type.Optional(count),
      until: Type.Optional(phaseId),
    },
    { additionalProperties: false },
  ),
  /**
   * The phase after which `message` had a build stop, one that is about to
   * start or that runs: whatever comes of that, no build by it goes further.
   */
  "build-limit": Type.Object(
    { message: text, at: count, until: phaseId },
    { additionalProperties: false },
  ),
  /**
   * They took back what they had ordered so far, or stopped the planning or
   * the build it was for: also where nothing of it was recorded yet.
   */
  "ahead-withdrawn": Type.Object(
    {
      /** The message that did, where it was one the model acted on. */ message:
        Type.Optional(text),
    },
    { additionalProperties: false },
  ),
  "build-approved": Type.Object({ proposal: count, identity: text, tip: sha }),
  "plan-installed": Type.Object(
    {
      proposal: Type.Integer({ minimum: 1 }),
      phases: Type.Array(phaseId),
      sequence: Type.Integer({ minimum: 1 }),
    },
    { additionalProperties: false },
  ),
  "phase-added": Type.Object(
    {
      id: phaseId,
      source: Type.Union([Type.Literal("loop"), Type.Literal("verify")]),
      /** What a fix phase is for: the checks and the entries of the spec, by id. */
      open: Type.Optional(strings),
      /** The decision that added it. */
      decision: Type.Optional(decisionId),
    },
    { additionalProperties: false },
  ),
  phase: Type.Object(
    {
      id: phaseId,
      from: phaseStateSchema,
      to: phaseStateSchema,
      commit: Type.Optional(sha),
      blockedOn: Type.Optional(decisionId),
      executor: Type.Optional(executorSchema),
    },
    { additionalProperties: false },
  ),
  report: Type.Object({}, { additionalProperties: false }),
  "executor-started": executorStarted,
  "executor-stopped": Type.Object(
    {
      executor: executorSchema,
      reason: text,
      cause: Type.Optional(
        Type.Union([
          Type.Literal("completed"),
          Type.Literal("blocked"),
          Type.Literal("failed"),
          Type.Literal("cancelled"),
          Type.Literal("paused"),
          Type.Literal("until"),
          Type.Literal("unverified"),
        ]),
      ),
      ended: Type.Optional(endedSchema),
      /** The chat has its last message, with what it decided for the user. */
      told: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  /** A check accepted as red at the objective's base: `baseline.json`'s entry. */
  baseline: Type.Object(
    { id: baselineId, check: identifier },
    { additionalProperties: false },
  ),
  /**
   * A final acceptance settled on `commit`, once the last phase was done:
   * passed, or failed and left at that, unverified. One that was stopped, or
   * led to a fix phase, records none and runs again.
   */
  "check-output": Type.Object({
    commit: sha,
    check: identifier,
    directory: text,
  }),
  "final-assessment": Type.Object({
    commit: sha,
    failure: text,
    evidence: text,
    notRun: Type.Optional(notRunSchema),
    intermittent: Type.Optional(intermittentSchema),
    /** The red checks that the inspector found out of date, and what they ran. */
    obsolete: Type.Optional(
      Type.Array(Type.Object({ check: identifier, ran: strings })),
    ),
  }),
  "final-acceptance": Type.Object(
    {
      commit: sha,
      passed: Type.Boolean(),
      intent: text,
      notRun: Type.Optional(notRunSchema),
      intermittent: Type.Optional(intermittentSchema),
    },
    { additionalProperties: false },
  ),
  archived: Type.Object(
    { outcome: archiveSchema.properties.outcome },
    { additionalProperties: false },
  ),
  restored: Type.Object({}, { additionalProperties: false }),
  /** Its worktree, which was gone, was added back: not provisioned yet. */
  reattached: Type.Object({}, { additionalProperties: false }),
  /** The objective worktree's provisioning ended; `warning` when it failed. */
  provisioned: Type.Object(
    { warning: Type.Union([text, Type.Null()]) },
    { additionalProperties: false },
  ),
  /**
   * An agent spawned for the objective outside any workflow (research, an
   * investigation, planning): a reference to its session, whose recording
   * is under the log root.
   */
  agent: Type.Object(
    { sessionId: text, name: text, stage: text },
    { additionalProperties: false },
  ),
  researched: Type.Object(
    { status: researchSchema.properties.status },
    { additionalProperties: false },
  ),
  "spike-started": Type.Object(
    { id: spikeId },
    { additionalProperties: false },
  ),
  /** Its agent answered, and it waits for the user's judgement. */
  "spike-waiting": Type.Object(
    { id: spikeId, verdict: Type.Optional(spikeVerdictSchema) },
    { additionalProperties: false },
  ),
  /** The user's feedback has it run another turn. */
  "spike-continued": Type.Object(
    { id: spikeId },
    { additionalProperties: false },
  ),
  "spike-ended": Type.Object(
    {
      id: spikeId,
      state: spikeSchema.properties.state,
      verdict: Type.Optional(spikeVerdictSchema),
    },
    { additionalProperties: false },
  ),
  investigated: Type.Object(
    {
      number: Type.Integer({ minimum: 1 }),
      kind: investigationKind,
      status: researchSchema.properties.status,
    },
    { additionalProperties: false },
  ),
} satisfies Record<string, TSchema>;
export type JournalType = keyof typeof journalPayloads;
export type JournalPayload<T extends JournalType> = Static<
  (typeof journalPayloads)[T]
>;
export function validateJournalEvent(
  value: unknown,
  label: string,
): JournalEvent {
  assertVersion(value, label);
  const entry = validate(journalEventSchema, value, label);
  const schema = (journalPayloads as Record<string, TSchema>)[entry.type];
  if (!schema) throw new Error(`Corrupt objective event type: ${entry.type}`);
  validate(schema, entry.data, `${label}: ${entry.type}`);
  return entry;
}

/** `now` as a name has it: `<YYYYMMDD-HHMMSS>`, UTC. */
export const timeStamp = (now: Date): string =>
  now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/** The key an objective created at `now` gets: `<YYYYMMDD-HHMMSS>-<slug>`, UTC. */
export function objectiveKey(slug: string, now: Date): string {
  validate(slugSchema, slug, "objective slug");
  return `${timeStamp(now)}-${slug}`;
}
/** `n` of `<prefix><n>`. */
export function idNumber(id: string): number {
  const match = /^[A-Z]([1-9][0-9]*)$/.exec(id);
  if (!match) throw new Error(`Not a sequenced id: ${id}`);
  return Number(match[1]);
}
/** The id after the highest of `ids`: `R3` after `R1`, `R2`. */
export function nextId(prefix: string, ids: readonly string[]): string {
  return `${prefix}${Math.max(0, ...ids.map(idNumber)) + 1}`;
}
/** The highest phase number ever given: none before a plan is installed. */
export function phaseSequence(plan: InstalledPlan | undefined): number {
  return plan?.sequence ?? 0;
}
/** The id the next new phase gets. Ids are never reused. */
export function nextPhaseId(plan: InstalledPlan | undefined): string {
  return `P${phaseSequence(plan) + 1}`;
}

/**
 * Field consistency for one phase's state: done has a commit, blocked a
 * decision, active an executor; nothing carries another state's field, and
 * only what is done can be dropped.
 * Empty when consistent.
 */
export function phaseStateProblems(phase: Phase): string[] {
  const problems: string[] = [];
  if (phase.state === "done" && !phase.commit)
    problems.push(`${phase.id} is done without a commit`);
  if (phase.state !== "done" && phase.commit)
    problems.push(`${phase.id} is ${phase.state} but carries a commit`);
  if (phase.state !== "done" && phase.dropped)
    problems.push(
      `${phase.id} is ${phase.state} but dropped by ${phase.dropped}: only a done phase is marked so`,
    );
  if (phase.state === "blocked" && !phase.blockedOn)
    problems.push(`${phase.id} is blocked on no decision`);
  if (phase.state !== "blocked" && phase.blockedOn)
    problems.push(`${phase.id} is ${phase.state} but blocked on a decision`);
  if (phase.state === "active" && !phase.executor)
    problems.push(`${phase.id} is active without an executor`);
  return problems;
}
/** A change an executor makes to a phase's state. */
export type PhaseChange =
  | { state: "active"; executor: Executor }
  | { state: "done"; commit: string }
  | { state: "blocked"; blockedOn: string }
  | { state: "pending"; retryDecision?: string };
/**
 * `phase` after `change`. An executor starts a pending phase, and ends an
 * active one done, blocked, or back to pending (undelivered); the executor
 * stays recorded. Retrying a block requires its decision or replanning,
 * and a done phase never changes.
 */
export function transitionPhase(phase: Phase, change: PhaseChange): Phase {
  const allowed =
    (phase.state === "blocked" &&
      change.state === "pending" &&
      !!change.retryDecision &&
      change.retryDecision === phase.blockedOn) ||
    (phase.state === "pending" && change.state === "active") ||
    (phase.state === "active" && change.state !== "active");
  if (!allowed)
    throw new Error(
      `Phase ${phase.id} cannot go from ${phase.state} to ${change.state}`,
    );
  const { commit: _c, blockedOn: _b, ...rest } = phase;
  const next: Phase = { ...rest, state: change.state };
  if (change.state === "pending" && change.retryDecision)
    next.retryDecision = change.retryDecision;
  if (change.state === "active") next.executor = change.executor;
  if (change.state === "done")
    next.commit = validate(sha, change.commit, "commit");
  if (change.state === "blocked")
    next.blockedOn = validate(decisionId, change.blockedOn, "decision id");
  return next;
}
/**
 * What the session writes for an ad-hoc phase (`/obj start <instructions>`),
 * and the loop for the fix phase of a failed final acceptance.
 */
export type AdHocPhase = Pick<
  Phase,
  "title" | "goal" | "acceptance" | "design"
> &
  Partial<Pick<Phase, "files" | "requirements" | "decisions">>;
/** The same, as a tool takes it. */
export const adHocSchema = Type.Object(
  {
    title: Type.String({ minLength: 1 }),
    goal: Type.String({ minLength: 1 }),
    acceptance: Type.Array(commandSchema, { minItems: 1, maxItems: 3 }),
    design: Type.Array(designId),
  },
  { additionalProperties: false },
);
/**
 * `plan` with an ad-hoc phase under the next id, placed before the first
 * pending phase so the loop runs it first. It depends on nothing, so the
 * file order stays a valid sequence.
 */
export function addPhase(
  plan: InstalledPlan,
  fields: AdHocPhase,
  source: Exclude<Phase["source"], "plan">,
  /** The spec's design, which the phase's cited points are digested from. */
  design: readonly DesignPoint[],
): { plan: InstalledPlan; phase: Phase } {
  const phase = validate(
    phaseSchema,
    {
      id: nextPhaseId(plan),
      title: fields.title,
      goal: fields.goal,
      dependencies: [],
      files: fields.files ?? [],
      requirements: fields.requirements ?? [],
      decisions: fields.decisions ?? [],
      design: fields.design,
      acceptance: fields.acceptance,
      state: "pending",
      source,
    } satisfies Phase,
    "ad-hoc phase",
  );
  unique(
    phase.acceptance.map((c) => c.id),
    "acceptance checks",
  );
  const phases = [...plan.phases];
  const at = phases.findIndex((p) => p.state === "pending");
  phases.splice(at < 0 ? phases.length : at, 0, phase);
  return {
    plan: {
      ...plan,
      phases,
      sequence: idNumber(phase.id),
      designDigests: {
        ...plan.designDigests,
        [phase.id]: citedDigests(phase, design),
      },
    },
    phase,
  };
}

/** Decision ids are unique, and a decided one carries its decision. */
export function assertDecisions(decisions: readonly Decision[]): void {
  unique(
    decisions.map((d) => d.id),
    "decision ids",
  );
  for (const d of decisions)
    if (d.state === "decided" && !d.decision)
      throw new Error(`Decision ${d.id} is decided without a decision`);
}
/** The ids of each numbered list are unique, and none is past its sequence. */
export function assertObjective(objective: Objective): void {
  for (const { list, sequence, name } of numberedLists) {
    const ids = objective[list].map((entry) => entry.id);
    unique(ids, `${name.toLowerCase()} ids`);
    for (const id of ids)
      if (idNumber(id) > objective[sequence])
        throw new Error(
          `${id} is past the objective's ${name.toLowerCase()} sequence`,
        );
  }
}
/**
 * An installed plan's integrity, checked on every read: unique phase ids,
 * consistent phase states, dependencies on earlier phases only, and a
 * sequence at least the highest id it holds.
 */
export function assertInstalledPlan(plan: InstalledPlan): void {
  unique(
    plan.phases.map((p) => p.id),
    "phase ids",
  );
  const seen = new Set<string>();
  for (const phase of plan.phases) {
    const problems = phaseStateProblems(phase);
    if (problems.length) throw new Error(problems.join("; "));
    for (const dependency of phase.dependencies)
      if (!seen.has(dependency))
        throw new Error(`${phase.id} depends on ${dependency}, not earlier`);
    seen.add(phase.id);
    if (idNumber(phase.id) > plan.sequence)
      throw new Error(`${phase.id} is past the plan's sequence`);
    if (!plan.designDigests[phase.id])
      throw new Error(`${phase.id} has no design digests`);
  }
  for (const id of Object.keys(plan.designDigests))
    if (!seen.has(id))
      throw new Error(`Design digests for unknown phase ${id}`);
}

export type ObjectiveState =
  | "archived"
  | "abandoned"
  | "active"
  | "planning"
  | "researching"
  | "blocked"
  | "discussing"
  | "ready"
  | "landed"
  | "verify"
  | "idle";
/** What the derived state reads. `merged`: `feature/<slug>` is in the trunk. */
export interface StateFacts {
  objective: Objective;
  decisions: readonly Decision[];
  plan?: InstalledPlan;
  /** A proposal newer than the installed plan exists. */
  proposed: boolean;
  merged: boolean;
  /** No final acceptance covers the last phase done (`verificationOf`). */
  verify?: boolean;
  /** A planning pass runs: a live process holds the planning lock. */
  planning?: boolean;
  /** The research runs: a live process holds its lock. */
  researching?: boolean;
}
/**
 * The objective's state: the first rule of the plan's table that holds. Never
 * stored. What runs is read only while no plan is installed: with one, a pass
 * that plans again leaves the state what the plan makes it. It comes before
 * an open decision, which is discussed once the work is over.
 */
export function objectiveState(facts: StateFacts): ObjectiveState {
  const { objective, decisions, plan, proposed, merged } = facts;
  const phases = plan?.phases ?? [];
  const open = decisions.some((d) => d.state === "open");
  if (objective.archive)
    return objective.archive.outcome === "landed" ? "archived" : "abandoned";
  if (phases.some((p) => p.state === "active")) return "active";
  if (proposed && !open) return "planning";
  if (!plan && facts.planning) return "planning";
  if (!plan && facts.researching) return "researching";
  if (phases.some((p) => p.state === "blocked")) return "blocked";
  if (open || !plan) return "discussing";
  if (phases.some((p) => p.state === "pending")) return "ready";
  if (merged) return "landed";
  return facts.verify ? "verify" : "idle";
}

/**
 * The digest of what final acceptance judges a delivery against: the
 * outcome, requirements, non-goals, constraints and design, and each
 * decided decision's answer. A final acceptance counts for the intent it
 * judged and no other. Left out: the title and the idea, which no stage is
 * held to; open and deferred decisions, which bind nothing yet; a decision's
 * question, options and why, which explain it; and the rulings on a failed
 * final acceptance, which are how one was settled, not what it judges.
 *
 * That the user took a decision over from an agent is part of it: what
 * contradicts it was Orca's to settle before, and is not any more.
 *
 * The phases of `plan` that a decision dropped are part of it: they are no
 * part of the delivery, so what was accepted with them is another one. A plan
 * without any adds nothing.
 */
export function intentDigest(
  objective: Objective,
  decisions: readonly Decision[],
  plan?: Pick<InstalledPlan, "phases">,
): string {
  const dropped = droppedIds(plan);
  // Tuples, field by field: how a record's keys happen to be ordered on
  // disk is no part of the intent.
  return sha256([
    objective.outcome,
    objective.requirements.map((r) => [r.id, r.text]),
    objective.nonGoals,
    objective.constraints.map((c) => [c.id, c.text]),
    objective.design.map((g) => [g.id, g.title, g.text]),
    decisions
      .filter((d) => d.state === "decided" && !settlesNothing(d))
      .map((d) => [d.id, d.decision, ...(d.taken ? [d.taken] : [])]),
    ...(dropped.length ? [dropped] : []),
  ]);
}
/**
 * Where the final acceptance stands, read off the journal: `pending` while
 * every phase is done and none was settled since the last phase changed,
 * and the last one settled, if any. Never stored.
 */
export interface Verification {
  pending: boolean;
  /**
   * The last final acceptance settled judged another intent than the
   * objective has now, so it settles nothing, whether or not every phase
   * is done: it runs again once they are.
   */
  changed?: true;
  /** What it judged last is not the branch's tip, which the journal cannot know (`atTip`). */
  moved?: true;
  /** What checks wrote, but for those the acceptance it speaks of did not run. */
  outputs?: Array<{ check: string; directory: string }>;
  last?: {
    commit: string;
    passed: boolean;
    notRun?: NotRun;
    intermittent?: Intermittent;
  };
  failure?: {
    commit: string;
    failure: string;
    evidence: string;
    notRun?: NotRun;
    intermittent?: Intermittent;
  };
}
export function verificationOf(
  plan: InstalledPlan | undefined,
  history: readonly { type: string; data: unknown }[],
  /** The objective's intent now (`intentDigest`). */
  intent: string,
): Verification {
  const written = history
    .filter((e) => e.type === "check-output")
    .map((e) => e.data as { check: string; directory: string });
  const lastPhase = history.findLastIndex((e) => e.type === "phase");
  const lastFinal = history.findLastIndex((e) => e.type === "final-acceptance");
  const assessment = history.findLastIndex(
    (e) => e.type === "final-assessment",
  );
  const failed = assessment > Math.max(lastPhase, lastFinal);
  const last =
    lastFinal < 0
      ? undefined
      : (history[lastFinal].data as {
          commit: string;
          passed: boolean;
          intent: string;
          notRun?: NotRun;
          intermittent?: Intermittent;
        });
  const failure = failed
    ? (history[assessment].data as NonNullable<Verification["failure"]>)
    : undefined;
  // An earlier acceptance's output is no evidence of a check this one left out.
  const left = (failure ?? last)?.notRun ?? [];
  const outputs = written.filter(
    (o) => !left.some((c) => c.id === o.check || c.also?.includes(o.check)),
  );
  const settled = plan?.phases.every((p) => p.state === "done") ?? false;
  // Whatever is still to build: a pass of another intent is not a pass of
  // this one.
  const changed = last !== undefined && last.intent !== intent;
  return {
    ...(outputs.length ? { outputs } : {}),
    pending:
      settled && (failed || lastFinal < 0 || lastFinal < lastPhase || changed),
    ...(changed ? { changed } : {}),
    ...(failure ? { failure } : {}),
    ...(last
      ? {
          last: {
            commit: last.commit,
            passed: last.passed,
            ...(last.notRun ? { notRun: last.notRun } : {}),
            ...(last.intermittent ? { intermittent: last.intermittent } : {}),
          },
        }
      : {}),
  };
}
/**
 * `records` for a branch whose tip is `tip`: what final acceptance judged
 * settles that commit alone, so any other (a rebase, a merge, a commit by
 * hand) is accepted anew. Not one that `landed`, nor a branch that is gone.
 */
export function atTip<
  R extends { plan?: InstalledPlan; verification: Verification },
>(records: R, tip: string | undefined, landed = false): R {
  const { plan, verification } = records;
  const judged = (verification.failure ?? verification.last)?.commit;
  if (judged === undefined || judged === tip) return records;
  const due =
    !landed &&
    tip !== undefined &&
    plan?.phases.every((p) => p.state === "done") === true;
  return {
    ...records,
    verification: {
      ...verification,
      moved: true,
      pending: verification.pending || due,
    },
  };
}
/** `passed on <sha>`, `failed on <sha>, unverified`, or that it is due, why, and what runs it. */
export function verificationLine(
  verification: Verification,
  length = 7,
): string {
  const { pending, last, failure } = verification;
  if (failure)
    return `failed on ${failure.commit.slice(0, length)} (${failure.failure}) · /obj start retries`;
  const was = last
    ? `${last.passed ? "passed" : "failed"} on ${last.commit.slice(0, length)}`
    : undefined;
  if (pending) {
    if (!was) return "has not run yet. /obj start runs it";
    const since = verification.changed
      ? "the spec or a decision changed"
      : verification.moved
        ? "the branch changed"
        : undefined;
    return `${since ? `needs to run again, since ${since} after it last ${was}` : `needs to run again (it last ${was})`}. /obj start runs it`;
  }
  if (!last) return "not run";
  return last.passed ? (was as string) : `${was}, unverified`;
}

/** A clean phase report alone says nothing about verification of the delivered tip. */
export function verdict(
  report: ObjectiveReport,
  /** At the branch's tip (`atTip`), where that is to be told. */
  verification?: Verification,
  running = false,
): string {
  const last = verification?.last;
  if (running) return "running";
  if (verification?.moved) return "stale";
  if (verification?.failure) return "failed";
  // Whatever it was, it is of the objective as it was.
  if (verification?.changed) return "pending";
  if (report.deliverable.state === "unverified")
    return deliverableLine(report.deliverable);
  if (!last || verification?.pending) return "pending";
  return last.passed ? "verified" : "failed";
}
