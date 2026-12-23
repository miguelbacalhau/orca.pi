import * as fs from "node:fs";
import { probeOwnership } from "../../core/execution/api.ts";
import {
  type Decision,
  isVerifyRuling,
  type Objective,
  type Phase,
} from "./objective.ts";
import { executorRefusal } from "./objective-owner.ts";
import {
  executorLock,
  loadRecords,
  readableRecords,
  withRecords,
} from "./objective-store.ts";
import { type ListRevisions, listRevisions } from "./objective-tools.ts";
import type { Repository } from "./store.ts";

/**
 * The spec interview: a walk of the objective's spec by the conversation
 * itself. This module decides whether one may start (never beside a phase
 * being built), and hands over its instructions with the spec as it stands.
 * Every answer is written through the discussion's own tools, so nothing
 * here writes.
 */

/** The parts of the spec an interview can be narrowed to. */
export const interviewSections = [
  "outcome",
  "requirements",
  "non-goals",
  "constraints",
  "design",
  "decisions",
] as const;
export type InterviewSection = (typeof interviewSections)[number];

/** What an interview starts from. */
export interface InterviewBrief {
  objective: string;
  /** The one section to walk (a section's name, or a design point's id), or `all`. */
  section: string;
  /** What the user asked for, as given: the scope every answer is weighed against. */
  idea: string;
  /** The objective's own checkout, where its code is read. */
  worktree: string;
  branch: string;
  spec: Pick<
    Objective,
    "outcome" | "requirements" | "nonGoals" | "constraints" | "design"
  >;
  /** Each list's revision, for the write that replaces it. */
  revisions: ListRevisions;
  /** The open decisions: questions already raised. */
  open: Decision[];
  /**
   * The decided and deferred ones, with their rationale: what the spec must
   * not contradict, and what is never asked again.
   */
  settled: Pick<Decision, "id" | "state" | "question" | "decision" | "why">[];
  /** The phases still to build, and what each cites: a plan rests on those. */
  phases: Pick<
    Phase,
    "id" | "state" | "requirements" | "decisions" | "design"
  >[];
}

/** The interview's instructions, as every interview turn carries them. */
export function interviewInstructions(): string {
  return fs
    .readFileSync(new URL("./interview.md", import.meta.url), "utf8")
    .trim();
}

/**
 * What an interview of objective `key` starts from, or the refusal: an
 * archived objective, a spec with no outcome (there is no draft yet), a
 * phase being built (it is held to the spec as its attempt froze it, and
 * what that leaves open is the loop's to rule on), or a section the spec
 * does not have.
 */
export function interviewBrief(
  repo: Repository,
  key: string,
  section?: string,
): InterviewBrief {
  return withRecords(repo, key, () => {
    readableRecords(repo, key);
    const { objective, decisions, plan } = loadRecords(repo, key);
    if (objective.archive) throw new Error(`Objective ${key} is archived`);
    const active = plan?.phases.find((p) => p.state === "active");
    if (active)
      throw new Error(
        `${active.id} is being built against the spec; interview once it is done or blocked`,
      );
    // No phase is active while a loop judges the delivery, and it judges
    // the spec as it stood too.
    if (probeOwnership(executorLock(repo, key)).verdict === "held")
      throw new Error(
        executorRefusal(
          repo,
          key,
          "A build is running against the spec; interview once it has stopped",
        ),
      );
    if (!objective.outcome.trim())
      throw new Error(
        "There is no draft to interview: the outcome is not written yet",
      );
    if (
      section !== undefined &&
      !(interviewSections as readonly string[]).includes(section) &&
      !objective.design.some((g) => g.id === section)
    )
      throw new Error(
        `Unknown section ${section}: one of ${interviewSections.join(", ")}${objective.design.length ? `, or a design point (${objective.design.map((g) => g.id).join(", ")})` : ""}`,
      );
    const phases = plan?.phases ?? [];
    return {
      objective: key,
      section: section ?? "all",
      idea: objective.idea,
      worktree: objective.worktree,
      branch: objective.branch,
      spec: {
        outcome: objective.outcome,
        requirements: objective.requirements,
        nonGoals: objective.nonGoals,
        constraints: objective.constraints,
        design: objective.design,
      },
      revisions: listRevisions(objective),
      open: decisions.filter((d) => d.state === "open"),
      // A ruling on a failed final acceptance says what was accepted of a
      // delivery, nothing about what the spec should say.
      settled: decisions
        .filter((d) => d.state !== "open" && !isVerifyRuling(d))
        .map(({ id, state, question, decision, why }) => ({
          id,
          state,
          question,
          ...(decision === undefined ? {} : { decision }),
          ...(why === undefined ? {} : { why }),
        })),
      phases: phases
        .filter((p) => p.state !== "done")
        .map(({ id, state, requirements, decisions: cited, design }) => ({
          id,
          state,
          requirements,
          decisions: cited,
          design,
        })),
    };
  });
}

/** The interview as one message: its instructions over the brief. */
export function interviewMessage(brief: InterviewBrief): string {
  return `${interviewInstructions()}\n\n## Interview data\n\n${JSON.stringify(brief, null, 2)}`;
}
