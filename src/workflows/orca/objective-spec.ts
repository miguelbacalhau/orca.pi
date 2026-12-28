import { type RepoCheck, toCommand } from "./checks.ts";
import { type Brief, type Item, type Spec, VERSION } from "./contracts.ts";
import {
  countedAcceptance,
  type Decision,
  type DesignPoint,
  type InstalledPlan,
  keptPhases,
  type Objective,
  type Phase,
} from "./objective.ts";

/**
 * An objective and its installed plan read through the run's contract
 * shapes, so the per-item pipeline's planners, implementers, reviewers,
 * repair and verification read an objective the way they read a run: the
 * spec type is kept, built from objective + plan. Pure.
 */

/** A design point as direction: its title and text, under its own id. */
const designEntry = (g: DesignPoint) => ({
  id: g.id,
  text: `${g.title}: ${g.text}`,
});

/** What a cited design point reads as once the spec no longer has it. */
export const DESIGN_REMOVED =
  "Not in the spec: removed since the plan. It binds nothing.";
/**
 * A phase as the pipeline's work item: its own acceptance, gated by every
 * phase check too, and the text of each design point it cites, from
 * `design`, the objective's.
 */
export function phaseItem(
  phase: Phase,
  checks: readonly RepoCheck[],
  design: readonly DesignPoint[],
): Item & { goal: string } {
  return {
    id: phase.id,
    title: phase.title,
    goal: phase.goal,
    dependencies: [...phase.dependencies],
    files: [...phase.files],
    requirements: [...phase.requirements],
    design: phase.design.map((id) => {
      const point = design.find((g) => g.id === id);
      return point ? designEntry(point) : { id, text: DESIGN_REMOVED };
    }),
    acceptance: phase.acceptance.map((command) => ({ ...command })),
    integrationChecks: checks
      .filter((check) => check.gate === "phase")
      .map((check) => check.id),
  };
}

/**
 * The objective as the run's brief: what verification judges the delivery
 * against, with the ids the objective gave, which the spec cites.
 */
export function objectiveBrief(objective: Objective): Brief {
  return {
    version: VERSION,
    id: `objective-${objective.slug}`,
    revision: 1,
    createdAt: objective.createdAt,
    updatedAt: objective.updatedAt,
    content: {
      title: objective.title,
      outcome: objective.outcome,
      requirements: objective.requirements.map((r) => ({ ...r })),
      nonGoals: [...objective.nonGoals],
      direction: objective.design.map(designEntry),
      inputs: [],
      outputs: [],
      constraints: objective.constraints.map((c) => ({ ...c })),
    },
  };
}

/**
 * The spec an objective's phases are built against: the objective's
 * outcome, requirements and constraints, its decided decisions as binding
 * direction, the plan's interfaces, assumptions, risks and
 * restated constraints and direction, and the phases still to build as
 * items (done ones are in the code already). A requirement is proven by the
 * phases that count, and by none that was dropped.
 */
export function objectiveSpec(
  objective: Objective,
  decisions: readonly Decision[],
  plan: InstalledPlan,
  checks: readonly RepoCheck[],
): Spec {
  const items = plan.phases
    .filter((phase) => phase.state !== "done")
    .map((phase) => phaseItem(phase, checks, objective.design));
  const commands = checks.map(toCommand);
  const finalIds = plan.finalAcceptance.map((c) => c.id);
  return {
    outcome: objective.outcome,
    inputs: [],
    outputs: [],
    requirements: objective.requirements.map((requirement) => {
      const evidence = keptPhases(plan)
        .filter((phase) => phase.requirements.includes(requirement.id))
        .flatMap((phase) => countedAcceptance(plan, phase, commands))
        .map((c) => c.id);
      return {
        id: requirement.id,
        briefIds: [requirement.id],
        text: requirement.text,
        acceptanceIds: evidence.length ? evidence : finalIds,
      };
    }),
    constraints: [
      ...objective.constraints.map((c) => ({ briefIds: [c.id], text: c.text })),
      ...plan.constraints.map((c) => ({
        briefIds: [...c.cites],
        text: c.text,
      })),
    ],
    direction: [
      ...plan.direction.map((d) => ({ briefIds: [...d.cites], text: d.text })),
      ...decisions
        .filter((d) => d.state === "decided" && d.decision)
        .map((d) => ({
          briefIds: [d.id],
          text: `${d.question} → ${d.decision}${d.why ? ` (${d.why})` : ""}`,
        })),
    ],
    nonGoals: [...objective.nonGoals],
    assumptions: [...plan.assumptions],
    interfaces: [...plan.interfaces],
    risks: [...plan.risks],
    items,
    finalAcceptance: plan.finalAcceptance.map((c) => ({ ...c })),
  };
}

/**
 * Verification covers the complete delivery, including fixes and ad hoc
 * work, and so the whole design: every point is binding direction here,
 * where a phase is bound only by the points its item cites. A phase that was
 * dropped is no part of the delivery.
 */
export function verificationSpec(
  objective: Objective,
  decisions: readonly Decision[],
  plan: InstalledPlan,
  checks: readonly RepoCheck[],
): Spec {
  const spec = objectiveSpec(objective, decisions, plan, checks);
  return {
    ...spec,
    direction: [
      ...objective.design.map(designEntry).map((g) => ({
        briefIds: [g.id],
        text: g.text,
      })),
      ...spec.direction,
    ],
    items: keptPhases(plan).map((p) => ({
      ...phaseItem(
        {
          ...p,
          acceptance: countedAcceptance(plan, p, checks.map(toCommand)),
        },
        checks,
        objective.design,
      ),
      source: p.source,
    })),
  };
}
