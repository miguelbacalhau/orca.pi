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
export type InvestigationRecord = Static<typeof investigationRecordSchema>;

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
    checks: Type.Array(commandSchema, { minItems: 1 }),
    finalChecks: Type.Array(commandSchema),
    setup: Type.Array(commandSchema),
    cleanup: Type.Array(commandSchema),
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
    direction: strings,
    inputs: strings,
    outputs: strings,
    constraints: strings,
    doubtRule: Type.Union([
      Type.Literal("prefer-smaller-scope"),
      Type.Literal("prefer-complete"),
    ]),
    checkpoint: Type.Union([
      Type.Literal("straight-through"),
      Type.Literal("review-once"),
    ]),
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

export const itemSchema = Type.Object(
  {
    id: Type.String({ pattern: "^W[1-9][0-9]{0,8}$" }),
    title: text,
    dependencies: Type.Array(identifier),
    files: nonempty,
    requirements: Type.Array(identifier, { minItems: 1 }),
    acceptance: Type.Array(commandSchema, { minItems: 1 }),
    integrationChecks: Type.Array(identifier, { minItems: 1 }),
  },
  { additionalProperties: false },
);
export const specSchema = Type.Object(
  {
    requirements: Type.Array(
      Type.Object({
        id: identifier,
        briefIds: Type.Array(identifier, { minItems: 1 }),
        text,
        acceptanceIds: Type.Array(identifier, { minItems: 1 }),
      }),
      { minItems: 1 },
    ),
    nonGoals: strings,
    assumptions: strings,
    interfaces: strings,
    risks: strings,
    items: Type.Array(itemSchema, { minItems: 1 }),
    finalAcceptance: Type.Array(commandSchema, { minItems: 1 }),
  },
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
export const assessmentSchema = Type.Object(
  {
    coverage: Type.Array(
      Type.Object({
        briefId: identifier,
        preserved: Type.Boolean(),
        evidence: text,
      }),
    ),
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
/** A finding the repair stage rejected, and why: the next review weighs the reason. */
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
export function validateSpec(
  value: unknown,
  brief: BriefContent,
  options: RunOptions,
): Spec {
  const spec = validate(specSchema, value, "spec");
  unique(
    brief.requirements.map((r) => r.id),
    "brief requirements",
  );
  unique(
    spec.requirements.map((r) => r.id),
    "spec requirements",
  );
  unique(
    spec.items.map((i) => i.id),
    "items",
  );
  const checks = [
    ...spec.finalAcceptance,
    ...spec.items.flatMap((i) => i.acceptance),
  ];
  unique(
    checks.map((c) => c.id),
    "acceptance checks",
  );
  const briefIds = new Set(brief.requirements.map((r) => r.id));
  const requirements = new Set(spec.requirements.map((r) => r.id));
  const allChecks = new Set(checks.map((c) => c.id));
  for (const requirement of spec.requirements) {
    if (
      requirement.briefIds.some((id) => !briefIds.has(id)) ||
      requirement.acceptanceIds.some((id) => !allChecks.has(id))
    )
      throw new Error(
        `Unknown requirement/acceptance mapping: ${requirement.id}`,
      );
    if (!spec.items.some((item) => item.requirements.includes(requirement.id)))
      throw new Error(`Unimplemented requirement ${requirement.id}`);
    const evidence = new Set([
      ...spec.finalAcceptance.map((c) => c.id),
      ...spec.items
        .filter((item) => item.requirements.includes(requirement.id))
        .flatMap((item) => item.acceptance.map((c) => c.id)),
    ]);
    if (requirement.acceptanceIds.some((id) => !evidence.has(id)))
      throw new Error(
        `Acceptance mapping belongs to another requirement: ${requirement.id}`,
      );
  }
  for (const requirement of brief.requirements)
    if (!spec.requirements.some((r) => r.briefIds.includes(requirement.id)))
      throw new Error(`Omitted approved requirement ${requirement.id}`);
  const owners: Array<{ file: string; id: string }> = [];
  const nodes = new Map(spec.items.map((item) => [item.id, item]));
  const visited = new Set<string>();
  function visit(id: string, visiting = new Set<string>()) {
    if (visiting.has(id)) throw new Error(`Dependency cycle: ${id}`);
    if (visited.has(id)) return;
    const item = nodes.get(id);
    if (!item) throw new Error(`Unknown dependency ${id}`);
    for (const dependency of item.dependencies)
      visit(dependency, new Set([...visiting, id]));
    visited.add(id);
  }
  for (const item of spec.items) {
    visit(item.id);
    unique(item.files, "item files");
    unique(item.dependencies, "dependencies");
    if (item.requirements.some((id) => !requirements.has(id)))
      throw new Error(`Unknown requirement in ${item.id}`);
    if (
      item.integrationChecks.some(
        (id) => !options.checks.some((c) => c.id === id),
      )
    )
      throw new Error(`Unknown integration check in ${item.id}`);
    for (const file of item.files) {
      if (!safeFile(file)) throw new Error(`Unsafe ownership path ${file}`);
      // Exact file ownership only. Shared files must be consolidated before freezing the graph.
      const overlap = owners.find(
        (owner) =>
          owner.file === file ||
          owner.file.startsWith(`${file}/`) ||
          file.startsWith(`${owner.file}/`),
      );
      if (overlap)
        throw new Error(
          `Overlapping ownership: ${file} (${overlap.id}, ${item.id})`,
        );
      owners.push({ file, id: item.id });
    }
  }
  return spec;
}
export function assertAssessment(
  value: Static<typeof assessmentSchema>,
  brief: BriefContent,
): void {
  unique(
    value.coverage.map((c) => c.briefId),
    "coverage",
  );
  if (
    value.blockers.length ||
    brief.requirements.some(
      (r) => !value.coverage.some((c) => c.briefId === r.id && c.preserved),
    )
  )
    throw new Error(
      `Approved scope or intermediate integration contract not preserved: ${JSON.stringify(value)}`,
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
