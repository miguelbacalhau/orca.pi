import * as path from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import { Check } from "typebox/value";

export const VERSION = 1;
const text = Type.String({ minLength: 1 });
export const identifier = Type.String({
  pattern: "^[A-Za-z0-9][A-Za-z0-9-]{0,100}$",
});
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
export const modelSchema = Type.Object(
  {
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

/** Providers Pi renamed, old name to new: a pin saved before the rename still names the old one. */
const renamedProviders: Readonly<Record<string, string>> = {
  "azure-openai-responses": "azure",
};

/**
 * A pinned `provider/id` under the provider's current name. Pins stay as
 * written in configs and manifests; every reader resolves them through this.
 */
export function canonicalModel(model: string): string {
  const slash = model.indexOf("/");
  const renamed = renamedProviders[model.slice(0, slash)];
  return slash > 0 && renamed !== undefined
    ? `${renamed}${model.slice(slash)}`
    : model;
}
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
  model: modelSchema,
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
  "plan",
  "reconcile",
  "implement",
  "review",
  "repair",
  "verify",
] as const;
export type Stage = (typeof stages)[number];
export const optionsSchema = Type.Object(
  {
    baseRef: text,
    slug: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,39}$" }),
    models: Type.Object(
      Object.fromEntries(stages.map((stage) => [stage, modelSchema])) as Record<
        Stage,
        typeof modelSchema
      >,
      { additionalProperties: false },
    ),
    concurrency: Type.Integer({ minimum: 1, maximum: 8 }),
    repairRounds: Type.Integer({ minimum: 0, maximum: 2 }),
    agentAttempts: Type.Integer({ minimum: 1, maximum: 2 }),
    publicationAttempts: Type.Integer({ minimum: 1, maximum: 3 }),
    // The repository's checks as `.orca/checks.json` read when the run or
    // loop attempt started: phase checks gate every item, final checks
    // run in final acceptance.
    checks: Type.Array(commandSchema, { minItems: 1 }),
    finalChecks: Type.Array(commandSchema),
    // Per-run check setup and cleanup commands, recorded only by runs from
    // before `.orca/checks.json`: a check now leaves the tree clean itself.
    setup: Type.Optional(Type.Array(commandSchema)),
    cleanup: Type.Optional(Type.Array(commandSchema)),
    environmentPolicy: text,
  },
  { additionalProperties: false },
);
export type RunOptions = Static<typeof optionsSchema>;
export type Command = Static<typeof commandSchema>;

/**
 * The doubt rule runs recorded before ambiguity always resolved to the
 * smaller scope: read, never written.
 */
const doubtRuleSchema = Type.Union([
  Type.Literal("prefer-smaller-scope"),
  Type.Literal("prefer-complete"),
]);
/**
 * What a run's manifest records as its brief: the objective it builds
 * (`objectiveBrief`), or for a run from before objectives, the brief its
 * interview approved, whose doubt rule and checkpoint still read.
 */
export const contentSchema = Type.Object(
  {
    title: text,
    outcome: text,
    requirements: Type.Array(
      Type.Object({ id: identifier, text }, { additionalProperties: false }),
      { minItems: 1 },
    ),
    nonGoals: strings,
    direction: strings,
    inputs: strings,
    outputs: strings,
    constraints: strings,
    doubtRule: Type.Optional(doubtRuleSchema),
    checkpoint: Type.Optional(
      Type.Union([
        Type.Literal("straight-through"),
        Type.Literal("review-once"),
      ]),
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
    acceptance: Type.Array(commandSchema, { minItems: 1 }),
    integrationChecks: Type.Array(identifier, { minItems: 1 }),
  },
  { additionalProperties: false },
);
/**
 * The run brief's constraints and direction under positional IDs: C1, C2,
 * … and D1, D2, … in brief order. The brief is frozen in the manifest, so
 * the IDs are stable for the run's lifetime.
 */
export function briefCitations(brief: BriefContent): {
  constraints: Array<{ id: string; text: string }>;
  direction: Array<{ id: string; text: string }>;
} {
  return {
    constraints: brief.constraints.map((text, i) => ({
      id: `C${i + 1}`,
      text,
    })),
    direction: brief.direction.map((text, i) => ({ id: `D${i + 1}`, text })),
  };
}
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
 * decline of a critical or high one is put to the user. The user's, made at a loop's ruling, settles the finding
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
export const verificationSchema = Type.Object(
  {
    coverage: Type.Array(
      Type.Object({ briefId: identifier, met: Type.Boolean(), evidence: text }),
    ),
    blockers: strings,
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
const blocking = (f: Finding): boolean =>
  f.severity === "critical" || f.severity === "high";
const unfixed = (f: Finding): boolean =>
  blocking(f) && f.disposition !== "fixed";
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
  return review.findings.some(unfixed);
}
/**
 * Medium/low findings still open whose fix is local: worth one repair round,
 * then reported. One whose fix belongs elsewhere is only reported.
 */
export function reviewOpen(review: Review): Finding[] {
  return review.findings.filter(
    (f) =>
      !blocking(f) &&
      f.disposition === "open" &&
      fixLocation(f) === "local-code",
  );
}
/**
 * Blocking findings whose fix belongs outside the item: no repair round can
 * reach them, so they stop the item for a contract amendment instead.
 */
export function reviewEscalations(review: Review): Finding[] {
  return review.findings.filter(
    (f) => unfixed(f) && fixLocation(f) !== "local-code",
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
 * A review without the findings the user settled: one the user declined at a
 * ruling never gates again, never reaches a repair and is never put to the
 * user a second time, whatever the reviewer says of it since. A finding's ID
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
  const before = new Set(previous.findings.filter(unfixed).map((f) => f.id));
  const declined = new Set(declines.map((d) => d.finding));
  return review.findings.filter(
    (f) =>
      unfixed(f) &&
      before.has(f.id) &&
      !(declined.has(f.id) && f.rebuttal !== undefined),
  );
}

/**
 * A red check the user accepted, which gates no round from then on: for the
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
