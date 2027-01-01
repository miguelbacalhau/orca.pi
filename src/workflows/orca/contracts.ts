import * as path from "node:path";
import { type Static, type TOptional, type TSchema, Type } from "typebox";
import { Check } from "typebox/value";
import { type Harness, harnesses } from "../../core/subagents/api.ts";

/**
 * The version every stored record carries. A record written under another
 * version is refused (`assertVersion`): there is no migration.
 */
export const VERSION = 5;
/** A record written under another version: refused by name, never read. */
export class IncompatibleRecord extends Error {
  constructor(label: string, version: number) {
    super(
      `${label} is a version ${version} record; this Orca reads version ${VERSION} only and does not migrate. Start the objective again with /obj new`,
    );
    this.name = "IncompatibleRecord";
  }
}
/** Refuses a parsed record of another version, by name, before its schema is checked. */
export function assertVersion(value: unknown, label: string): void {
  const version =
    typeof value === "object" && value !== null && "version" in value
      ? value.version
      : undefined;
  if (typeof version === "number" && version !== VERSION)
    throw new IncompatibleRecord(label, version);
}
const text = Type.String({ minLength: 1 });
export const identifier = Type.String({
  pattern: "^[A-Za-z0-9][A-Za-z0-9-]{0,100}$",
});

/**
 * `.orca/checks.json`: the repository's checks, beside `.orca/setup`,
 * machine-local and never committed. The doctor derives and proves them;
 * the controller runs them and gates on their exit codes. `phase` checks
 * gate every item (each review round, every publication); `final` checks
 * run only in final acceptance.
 */
export const repoCheckSchema = Type.Object(
  {
    id: identifier,
    /** A shell command, run as `bash -c <run>`. */
    run: Type.String({ minLength: 1 }),
    /** Seconds. */
    timeout: Type.Integer({ minimum: 1, maximum: 3600 }),
    gate: Type.Union([Type.Literal("phase"), Type.Literal("final")]),
    /**
     * The repository paths a final check reads: files or directories. Final
     * acceptance leaves the check out where an objective changed none of
     * them. Without it the check always runs.
     */
    paths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    ),
  },
  { additionalProperties: false },
);
const strings = Type.Array(text);
const nonempty = Type.Array(text, { minItems: 1 });
export const commandSchema = Type.Object(
  {
    id: identifier,
    command: text,
    args: strings,
    timeout: Type.Integer({ minimum: 1, maximum: 3600000 }),
  },
  { additionalProperties: false },
);
/**
 * One row as an attempt freezes it: the harness, one of the registered
 * adapters, and the concrete model and thinking level it runs on.
 */
export const stageConfigSchema = Type.Object(
  {
    harness: Type.Unsafe<Harness>(
      Type.Union(harnesses.map((harness) => Type.Literal(harness))),
    ),
    model: text,
    thinking: Type.Union([
      Type.Literal("off"),
      Type.Literal("minimal"),
      Type.Literal("low"),
      Type.Literal("medium"),
      Type.Literal("high"),
      Type.Literal("xhigh"),
    ]),
  },
  { additionalProperties: false },
);
export type StageConfig = Static<typeof stageConfigSchema>;

export { canonicalModel } from "../../session/agents/api.ts";

export const investigationSchema = Type.Object({
  explanation: Type.String(),
  evidence: Type.Array(Type.String()),
  solutions: Type.Array(
    Type.Object({ correction: Type.String(), tradeoffs: Type.String() }),
  ),
  recommendation: Type.String(),
  unknowns: Type.Array(Type.String()),
});
export const investigationIdentitySchema = Type.Object({
  runId: identifier,
  requestId: identifier,
  requestDigest: text,
  kind: Type.Union([Type.Literal("research"), Type.Literal("audit")]),
  question: text,
  commit: text,
  cwd: text,
  model: stageConfigSchema,
});
export const investigationRecordSchema = Type.Union([
  Type.Object({
    ...investigationIdentitySchema.properties,
    status: Type.Literal("completed"),
    findings: investigationSchema,
  }),
  Type.Object({
    ...investigationIdentitySchema.properties,
    status: Type.Literal("failed"),
    error: Type.String(),
  }),
]);

export const stages = [
  "research",
  "spec",
  "plan-review",
  "implement",
  "code-review",
  "verify",
] as const;
export type Stage = (typeof stages)[number];
export const optionsSchema = Type.Object(
  {
    baseRef: text,
    slug: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,39}$" }),
    // The rows this attempt can use, frozen when it started, and no other:
    // a phase its implementer and reviewer, final acceptance its
    // verifier and the reviewer of its baseline comparisons.
    models: Type.Object(
      Object.fromEntries(
        stages.map((stage) => [stage, Type.Optional(stageConfigSchema)]),
      ) as Record<Stage, TOptional<typeof stageConfigSchema>>,
      { additionalProperties: false },
    ),
    agentAttempts: Type.Integer({ minimum: 1, maximum: 2 }),
    // Repository checks pinned when this attempt started.
    // loop attempt started: phase checks gate every item, final checks
    // run in final acceptance. A plan may have retired every one.
    checks: Type.Array(commandSchema),
    finalChecks: Type.Array(commandSchema),
    environmentPolicy: text,
  },
  { additionalProperties: false },
);
export type RunOptions = Static<typeof optionsSchema>;
export type Command = Static<typeof commandSchema>;

export const contentSchema = Type.Object(
  {
    title: text,
    outcome: text,
    requirements: Type.Array(
      Type.Object({ id: identifier, text }, { additionalProperties: false }),
      { minItems: 1 },
    ),
    nonGoals: strings,
    /** The objective's design points, under their own ids. */
    direction: Type.Array(
      Type.Object({ id: identifier, text }, { additionalProperties: false }),
    ),
    inputs: strings,
    outputs: strings,
    /** The objective's constraints, under their own ids. */
    constraints: Type.Array(
      Type.Object({ id: identifier, text }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);
export const researchSchema = Type.Object(
  {
    status: Type.Union([Type.Literal("completed"), Type.Literal("failed")]),
    branch: text,
    commit: Type.String(),
    detail: text,
  },
  { additionalProperties: false },
);
export const briefSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    id: identifier,
    revision: Type.Integer({ minimum: 1 }),
    createdAt: text,
    updatedAt: text,
    content: contentSchema,
    research: Type.Optional(researchSchema),
    approval: Type.Optional(Type.Object({ digest: text, at: text })),
    reservation: Type.Optional(
      Type.Object({ runId: identifier, manifestDigest: text }),
    ),
  },
  { additionalProperties: false },
);
export type Brief = Static<typeof briefSchema>;
export type BriefContent = Static<typeof contentSchema>;

/** A work item: a phase, as the per-item pipeline builds it. */
export const itemSchema = Type.Object(
  {
    id: identifier,
    title: text,
    dependencies: Type.Array(identifier),
    files: nonempty,
    requirements: Type.Array(identifier, { minItems: 1 }),
    /**
     * The design points the item realizes, each with the text it had when
     * the item was built from its phase: the item is built the way they say.
     */
    design: Type.Array(
      Type.Object({ id: identifier, text }, { additionalProperties: false }),
    ),
    acceptance: Type.Array(commandSchema, { minItems: 1 }),
    integrationChecks: Type.Array(identifier),
  },
  { additionalProperties: false },
);
/** A spec constraint or direction entry: refined for the codebase, citing its brief source. */
const citedSchema = Type.Object(
  { briefIds: Type.Array(identifier, { minItems: 1 }), text },
  { additionalProperties: false },
);
const draftProperties = {
  requirements: Type.Array(
    Type.Object({
      id: identifier,
      briefIds: Type.Array(identifier, { minItems: 1 }),
      text,
      acceptanceIds: Type.Array(identifier, { minItems: 1 }),
    }),
    { minItems: 1 },
  ),
  constraints: Type.Array(citedSchema),
  direction: Type.Array(citedSchema),
  nonGoals: strings,
  assumptions: strings,
  interfaces: strings,
  risks: strings,
  items: Type.Array(itemSchema, { minItems: 1 }),
  finalAcceptance: Type.Array(commandSchema, { minItems: 1 }),
};
/**
 * The run's execution contract, built from an objective and its plan
 * (`objectiveSpec`): the objective's outcome bound to the plan's shared
 * entries and the phases as items.
 */
export const specSchema = Type.Object(
  { outcome: text, inputs: strings, outputs: strings, ...draftProperties },
  { additionalProperties: false },
);
export type Spec = Static<typeof specSchema>;
export type Item = Static<typeof itemSchema>;
export const planSchema = Type.Object(
  {
    steps: nonempty,
    interfaces: strings,
    checks: nonempty,
    blockers: strings,
  },
  { additionalProperties: false },
);
export const reconciliationSchema = Type.Object(
  { clean: Type.Boolean(), issues: strings },
  { additionalProperties: false },
);
/**
 * Where a finding's fix belongs. Only `local-code` is repairable inside the
 * item; the others need the plan, the spec or another item amended.
 */
const fixLocationSchema = Type.Union([
  Type.Literal("local-code"),
  Type.Literal("plan-approach"),
  Type.Literal("spec-interfaces"),
  Type.Literal("another-item"),
]);
export type FixLocation = Static<typeof fixLocationSchema>;
const findingProperties = {
  id: identifier,
  severity: Type.Union([
    Type.Literal("critical"),
    Type.Literal("high"),
    Type.Literal("medium"),
    Type.Literal("low"),
  ]),
  location: text,
  rationale: text,
  disposition: Type.Union([
    Type.Literal("open"),
    Type.Literal("fixed"),
    Type.Literal("accepted"),
  ]),
  evidence: text,
};
/** What a reviewer returns: every finding says where its fix belongs. */
export const reviewSchema = Type.Object(
  {
    findings: Type.Array(
      Type.Object(
        {
          ...findingProperties,
          fixLocation: fixLocationSchema,
          rebuttal: Type.Optional(text),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
/**
 * A review as runs record it. Reviews saved before fix locations existed
 * have none, and read as `local-code`.
 */
export const recordedReviewSchema = Type.Object(
  {
    findings: Type.Array(
      Type.Object(
        {
          ...findingProperties,
          fixLocation: Type.Optional(fixLocationSchema),
          rebuttal: Type.Optional(text),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type Review = Static<typeof recordedReviewSchema>;
export type Finding = Review["findings"][number];
export const changeSchema = Type.Object(
  { message: text, summary: text, blockers: strings },
  { additionalProperties: false },
);
/**
 * A finding declined, and why. A run's repair stage's decline is weighed by
 * the next review, which may rebut it. In a loop its decline of a medium or
 * low finding stands (the reviews are told never to raise it again), and its
 * decline of a critical or high one is ruled on. A ruling's decline settles the finding
 * (`unsettledReview`).
 */
export const declineSchema = Type.Object(
  { finding: identifier, reason: text },
  { additionalProperties: false },
);
export type Decline = Static<typeof declineSchema>;
export const repairSchema = Type.Object(
  { ...changeSchema.properties, declines: Type.Array(declineSchema) },
  { additionalProperties: false },
);
/**
 * How the inspector came to a verdict: by what it ran in the product itself,
 * or by reading (the code, the checks, a builder's report). Kept in the
 * stored assessment, so that what trying finds can be told from what reading
 * finds.
 */
const foundBy = Type.Union([Type.Literal("reading"), Type.Literal("trying")], {
  description:
    "`trying` when this rests on what you ran in the product yourself, `reading` for everything else.",
});
export const verificationSchema = Type.Object(
  {
    coverage: Type.Array(
      Type.Object({
        briefId: identifier,
        met: Type.Boolean(),
        evidence: text,
        by: foundBy,
        unread: Type.Optional(
          Type.Boolean({
            description:
              "Only for a requirement, design point or constraint whose text you do not have any more, whole and word for word, and could not read again in the request's `brief.md`: true. `evidence` then says what you tried. It is no verdict, whatever `met` says, and another inspector is asked for the entry.",
          }),
        ),
        remedy: Type.Optional(
          Type.Union([Type.Literal("none"), Type.Literal("message")], {
            description:
              "Only for an entry that is not met: could one more commit on top put it right? Left out when it could, in part even, and in doubt. `none` when no new commit can: what breaks it is in the commits that are there, or was done while building and is past, or nothing can meet the entry any more. `message` when nothing breaks it but the text of commit messages, which `history` then has with `messageOnly`.",
          }),
        ),
      }),
      {
        description:
          "One entry for every requirement (R*), design point (G*) and constraint (C*) of the brief, met or not, none left out. Where the request has `judge`, one for each entry named there and no other.",
      },
    ),
    differences: Type.Array(
      Type.Object({
        briefId: identifier,
        difference: text,
        nothingLost: text,
      }),
      {
        description:
          "Only for a requirement (R*), design point (G*) or constraint (C*) that `coverage` says is met: where the delivery does all of it in another way than its words say, or differs in wording, naming or place alone. `briefId` is that entry, `difference` what it says and what the code has, `nothingLost` why nobody who uses or maintains the product misses anything. What is missing, weaker or uncertain is not met, and never here. Empty when there is none.",
      },
    ),
    conflicts: Type.Array(
      Type.Object({
        ids: Type.Array(identifier, { minItems: 2, uniqueItems: true }),
        why: text,
      }),
      {
        description:
          "What no change of the code resolves, only another spec: entries (R*, G*, C*, D*) that contradict each other. `ids` names them all. An entry that cannot be met by itself is none: that is its `remedy`.",
      },
    ),
    history: Type.Array(
      Type.Object({
        ids: Type.Array(identifier, { minItems: 1 }),
        problem: text,
        commits: Type.Array(text, { minItems: 1 }),
        checks: Type.Optional(
          Type.Array(identifier, {
            description:
              "The ids of the failed checks in the request that fail for this fault alone, as a commit linter does. Every one of them, and none that a new commit could make pass. Left out when there is none.",
          }),
        ),
        messageOnly: Type.Optional(
          Type.Boolean({
            description:
              "True when all of the problem is in the text of commit messages (a missing footer, a wrong type or line). Left out for anything else, such as content that a commit brought in, and for a message that has something in it that may be public nowhere.",
          }),
        ),
      }),
      {
        description:
          "What is wrong in the commits that are there and that no new commit can put right, only a rewrite of the branch's history: a commit message that breaks a rule, or something that may be in no commit at all. `ids` are the entries it breaks (`outcome` when it is none of them), `problem` what is wrong, `commits` the hash of each commit that has it. Never what a new commit can change. Empty when there is none.",
      },
    ),
    blockers: Type.Array(
      Type.Object({
        briefId: identifier,
        problem: text,
        by: foundBy,
        remedy: Type.Optional(
          Type.Literal("none", {
            description:
              "`none` when no new commit can put this right, as for an entry in `coverage`. Left out when one could, and in doubt.",
          }),
        ),
      }),
      {
        description:
          "What else stands in the way of the delivery, a violated decision for one, each under the entry of the brief or the decision that it breaks (`outcome` when it is none of them). Never what an entry's own verdict in `coverage` says.",
      },
    ),
    excused: Type.Optional(
      Type.Array(
        Type.Object({
          check: identifier,
          cause: Type.Union([
            Type.Literal("machine"),
            Type.Literal("obsolete"),
          ]),
          decision: Type.Optional(identifier),
          evidence: text,
        }),
        {
          description:
            "The failed checks in the request that say nothing of the delivery. `machine`: the machine did not let it run (a display asleep, a port taken, no space left), and `evidence` says what shows that. `obsolete`: a decided decision changed what this acceptance command of a phase or the plan expects, or a done phase of the plan was to remove or replace what this check runs, and did; `decision` is the id of that decision or phase, and `evidence` says what the command still expects. In doubt a failed check is the delivery's, and not here. Left out when there is none.",
        },
      ),
    ),
    open: Type.Optional(
      Type.Array(
        Type.Object({ id: identifier, gone: Type.Boolean(), evidence: text }),
        {
          description:
            "Only when the request lists findings that are open: one entry for each, by its id there. `gone` when you looked and it is there no more, or was never so; `evidence` says what shows it. In doubt it is not gone.",
        },
      ),
    ),
  },
  { additionalProperties: false },
);

export function validate<T extends TSchema>(
  schema: T,
  value: unknown,
  label: string,
): Static<T> {
  if (!Check(schema, value))
    throw new Error(`Invalid ${label}: schema mismatch`);
  return value as Static<T>;
}
export function unique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length)
    throw new Error(`Duplicate ${label}`);
}
export function safeFile(file: string): boolean {
  return (
    file !== "." &&
    !path.isAbsolute(file) &&
    !file.includes("\\") &&
    !file.includes("\0") &&
    !file
      .split("/")
      .some(
        (part) =>
          !part ||
          part === ".." ||
          part === "." ||
          part === ".git" ||
          part === ".pi",
      ) &&
    !/[?*[\]]/.test(file)
  );
}
/** Issues naming items go to those items; an issue naming none goes to all. */
export function attributeObjections(
  issues: readonly string[],
  ids: readonly string[],
): Record<string, string[]> {
  const objections: Record<string, string[]> = {};
  for (const issue of issues) {
    const named = ids.filter((id) =>
      new RegExp(`(^|[^A-Za-z0-9_-])${id}([^A-Za-z0-9_-]|$)`).test(issue),
    );
    for (const id of named.length ? named : ids)
      objections[id] = [...(objections[id] ?? []), issue];
  }
  return objections;
}
const severe = (f: Finding): boolean =>
  f.severity === "critical" || f.severity === "high";
/** Whether `f` blocks, as a review returned it: accepting it settles nothing. */
export const blockingFinding = (f: Finding): boolean =>
  severe(f) && f.disposition !== "fixed";
export function fixLocation(f: Finding): FixLocation {
  return f.fixLocation ?? "local-code";
}
/**
 * Critical/high findings block until fixed, wherever their fix belongs, and
 * cannot be accepted away; medium/low never block.
 */
export function reviewBlocks(review: Review): boolean {
  unique(
    review.findings.map((f) => f.id),
    "finding IDs",
  );
  return review.findings.some(blockingFinding);
}
/**
 * Medium/low findings still open whose fix is local: worth one repair round,
 * then reported. One whose fix belongs elsewhere is only reported.
 */
export function reviewOpen(review: Review): Finding[] {
  return review.findings.filter(
    (f) =>
      !severe(f) && f.disposition === "open" && fixLocation(f) === "local-code",
  );
}
/**
 * Blocking findings whose fix belongs outside the item: no repair round can
 * reach them, so they stop the item for a contract amendment instead.
 */
export function reviewEscalations(review: Review): Finding[] {
  return review.findings.filter(
    (f) => blockingFinding(f) && fixLocation(f) !== "local-code",
  );
}
/**
 * A review as an objective phase's loop judges it. A phase owns no files
 * exclusively, so whatever its change can fix is its own to fix, wherever it
 * lies: a finding the reviewer placed in the plan or the spec is repaired in
 * the phase like any other, and never stops it for an amendment no repair can
 * make. A finding routed to `another-item` (code the change did not touch, or
 * work the phase does not ask for) is a follow-up: it never gates and never
 * reaches the repair. The recorded review keeps every finding as returned.
 */
export function phaseReview(review: Review): Review {
  return {
    findings: review.findings.flatMap((f) =>
      fixLocation(f) === "another-item"
        ? []
        : [{ ...f, fixLocation: "local-code" as const }],
    ),
  };
}
/**
 * A review without the settled findings: one declined at a ruling never gates
 * again, never reaches a repair and is never ruled on a second time, whatever the reviewer says of it since. A finding's ID
 * is its identity across the rounds (the reviewer keeps it for a finding that
 * persists), so the ID is what a settled decline matches. The recorded review
 * keeps every finding as returned.
 */
export function unsettledReview(
  review: Review,
  settled: readonly Decline[],
): Review {
  if (!settled.length) return review;
  const ids = new Set(settled.map((d) => d.finding));
  return { findings: review.findings.filter((f) => !ids.has(f.id)) };
}
/**
 * The blocking findings `review` repeats from `previous` once a repair left
 * the reviewed tree unchanged: same ID, blocking both times, and not newly
 * justified. Only a rebuttal of the repair's decline justifies a repeat; the
 * rest would come back unchanged however many rounds remain.
 */
export function repeatedFindings(
  previous: Review,
  review: Review,
  declines: readonly Decline[],
): Finding[] {
  const before = new Set(
    previous.findings.filter(blockingFinding).map((f) => f.id),
  );
  const declined = new Set(declines.map((d) => d.finding));
  return review.findings.filter(
    (f) =>
      blockingFinding(f) &&
      before.has(f.id) &&
      !(declined.has(f.id) && f.rebuttal !== undefined),
  );
}

/**
 * A red check a ruling accepted, which gates no round from then on: for the
 * whole objective, as a baseline entry (`entry`) saying what in it was red
 * at the objective's base (`description`), or for this item only. The check
 * is accepted by its id; a review is told what was accepted, and raises
 * whatever else its output shows as a finding.
 */
export const acceptedCheckSchema = Type.Object(
  {
    check: Type.String(),
    scope: Type.Union([Type.Literal("objective"), Type.Literal("phase")]),
    entry: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    reason: Type.String(),
  },
  { additionalProperties: false },
);
export type AcceptedCheck = Static<typeof acceptedCheckSchema>;
