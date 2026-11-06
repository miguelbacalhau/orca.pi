import { type Static, Type } from "typebox";
import { type ChecksFile, checksFileSchema } from "./checks.ts";
import { commandSchema, type Spec, validate } from "./contracts.ts";
import {
  type Decision,
  decisionSchema,
  type InstalledPlan,
  type Objective,
  objectiveSchema,
  type Phase,
  phaseSchema,
} from "./objective.ts";
import { objectiveSpec } from "./objective-spec.ts";
import { digest, type Manifest } from "./store.ts";

/**
 * What an objective's run freezes into its manifest when it starts, so a
 * mid-run edit of the objective, its decisions, its plan or
 * `.orca/checks.json` never changes a running run's inputs or gates: the
 * objective as it read, the decisions the chosen phases cite, the plan's
 * shared entries, the chosen phases, and the checks file with its digest.
 * Pure.
 */
const strings = Type.Array(Type.String());
const citedSchema = Type.Object({
  cites: Type.Array(Type.String()),
  text: Type.String(),
});
export const runSnapshotSchema = Type.Object(
  {
    objective: objectiveSchema,
    decisions: Type.Array(decisionSchema),
    plan: Type.Object(
      {
        interfaces: strings,
        assumptions: strings,
        risks: strings,
        constraints: Type.Array(citedSchema),
        direction: Type.Array(citedSchema),
        finalAcceptance: Type.Array(commandSchema, { minItems: 1 }),
      },
      { additionalProperties: false },
    ),
    phases: Type.Array(phaseSchema, { minItems: 1 }),
    checks: checksFileSchema,
    checksDigest: Type.String({ minLength: 1 }),
    /**
     * Every phase the run did not choose was done when it started: once the
     * chosen ones are delivered the plan is complete, so the run's drain
     * runs the objective's final acceptance.
     */
    completes: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type RunSnapshot = Static<typeof runSnapshotSchema>;

/** The snapshot of `phases` (ids, in plan order) as the records stand now. */
export function freezeSnapshot(
  objective: Objective,
  decisions: readonly Decision[],
  plan: InstalledPlan,
  phases: readonly string[],
  checks: ChecksFile,
): RunSnapshot {
  const chosen = plan.phases.filter((p) => phases.includes(p.id));
  const cited = new Set(chosen.flatMap((p) => p.decisions));
  return {
    objective: structuredClone(objective),
    decisions: decisions
      .filter((d) => cited.has(d.id))
      .map((d) => structuredClone(d)),
    plan: {
      interfaces: [...plan.interfaces],
      assumptions: [...plan.assumptions],
      risks: [...plan.risks],
      constraints: plan.constraints.map((c) => structuredClone(c)),
      direction: plan.direction.map((d) => structuredClone(d)),
      finalAcceptance: plan.finalAcceptance.map((c) => ({ ...c })),
    },
    phases: chosen.map((p) => structuredClone(p)),
    checks: structuredClone(checks),
    checksDigest: digest(checks),
    completes: plan.phases.every(
      (p) => p.state === "done" || phases.includes(p.id),
    ),
  };
}

/** The validated snapshot of an objective's run; undefined for a legacy run's. */
export function runSnapshot(
  manifest: Pick<Manifest, "objective">,
): RunSnapshot | undefined {
  if (!manifest.objective) return undefined;
  const snapshot = validate(
    runSnapshotSchema,
    manifest.objective.snapshot,
    "run snapshot",
  );
  if (digest(snapshot.checks) !== snapshot.checksDigest)
    throw new Error("The run's frozen checks differ from their digest");
  return snapshot;
}

/**
 * The spec the run's phases are built against, built from the snapshot the
 * way the loop builds it from the records: the objective, the cited
 * decisions as binding direction, the plan's shared entries, and the chosen
 * phases as items. Each item depends only on chosen phases: a done one is
 * already in the integration branch the run was cut from.
 */
export function snapshotSpec(snapshot: RunSnapshot): Spec {
  const chosen = new Set(snapshot.phases.map((p) => p.id));
  const phases: Phase[] = snapshot.phases.map((p) => ({
    ...p,
    dependencies: p.dependencies.filter((id) => chosen.has(id)),
  }));
  const plan = {
    ...snapshot.plan,
    phases,
  } as unknown as InstalledPlan;
  return objectiveSpec(
    snapshot.objective,
    snapshot.decisions,
    plan,
    snapshot.checks.checks,
  );
}
