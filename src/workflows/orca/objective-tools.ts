import { Type } from "typebox";
import {
  constraintId,
  type Decision,
  decisionId,
  nextId,
  type Objective,
  objectiveKeySchema,
  requirementId,
} from "./objective.ts";
import {
  type DecisionInput,
  loadDecisions,
  loadInvestigations,
  loadObjective,
  loadRecords,
  loadResearch,
  type ObjectiveContent,
  saveDecision,
  updateObjective,
} from "./objective-store.ts";
import type { Repository } from "./store.ts";

/**
 * The discussion's two writing tools over the loaded objective:
 * `orca_objective` reads the digest or one section and writes the
 * objective's content, `orca_decide` adds or updates one decision.
 * Parameter schemas and the work behind them; `index.ts` registers them.
 */

const text = Type.String({ minLength: 1 });
const entryInput = (id: ReturnType<typeof Type.String>) =>
  Type.Object({ id: Type.Optional(id), text }, { additionalProperties: false });

export const sections = [
  "digest",
  "objective",
  "decisions",
  "phases",
  "report",
  "research",
  "investigations",
] as const;
export type Section = (typeof sections)[number];

export const objectiveParameters = Type.Object(
  {
    objective: objectiveKeySchema,
    read: Type.Optional(
      Type.Union(sections.map((section) => Type.Literal(section))),
    ),
    write: Type.Optional(
      Type.Object(
        {
          title: Type.Optional(text),
          outcome: Type.Optional(text),
          requirements: Type.Optional(Type.Array(entryInput(requirementId))),
          nonGoals: Type.Optional(Type.Array(text)),
          constraints: Type.Optional(Type.Array(entryInput(constraintId))),
          direction: Type.Optional(Type.Array(text)),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export interface EntryInput {
  id?: string;
  text: string;
}
export interface ObjectiveWrite {
  title?: string;
  outcome?: string;
  requirements?: EntryInput[];
  nonGoals?: string[];
  constraints?: EntryInput[];
  direction?: string[];
}

/**
 * `entries` with an id on each: a given id is kept, a missing one takes the
 * next past every id the list has held or holds, so a removed id is never
 * given to another entry in the same write.
 */
export function numberEntries(
  prefix: "R" | "C",
  prior: readonly { id: string; text: string }[],
  entries: readonly EntryInput[],
): Array<{ id: string; text: string }> {
  const taken = [
    ...prior.map((e) => e.id),
    ...entries.flatMap((e) => (e.id ? [e.id] : [])),
  ];
  return entries.map((entry) => {
    if (entry.id) return { id: entry.id, text: entry.text };
    const id = nextId(prefix, taken);
    taken.push(id);
    return { id, text: entry.text };
  });
}

/**
 * Applies the discussion's write: each field given replaces the objective's,
 * lists whole. Refuses an archived objective and an empty write.
 */
export function writeObjective(
  repo: Repository,
  key: string,
  write: ObjectiveWrite,
): Objective {
  const prior = loadObjective(repo, key);
  if (prior.archive) throw new Error(`Objective ${key} is archived`);
  const change: Partial<ObjectiveContent> = {
    ...(write.title !== undefined ? { title: write.title } : {}),
    ...(write.outcome !== undefined ? { outcome: write.outcome } : {}),
    ...(write.requirements !== undefined
      ? {
          requirements: numberEntries(
            "R",
            prior.requirements,
            write.requirements,
          ),
        }
      : {}),
    ...(write.nonGoals !== undefined ? { nonGoals: write.nonGoals } : {}),
    ...(write.constraints !== undefined
      ? {
          constraints: numberEntries("C", prior.constraints, write.constraints),
        }
      : {}),
    ...(write.direction !== undefined ? { direction: write.direction } : {}),
  };
  if (Object.keys(change).length === 0)
    throw new Error("Nothing to write: give at least one field");
  return updateObjective(repo, key, change);
}

/** One section of the objective, as the conversation reads it. */
export function readSection(
  repo: Repository,
  key: string,
  section: Exclude<Section, "digest">,
): unknown {
  switch (section) {
    case "objective":
      return loadObjective(repo, key);
    case "decisions":
      return loadDecisions(repo, key);
    case "phases": {
      const records = loadRecords(repo, key);
      return {
        plan: records.plan ?? null,
        proposal: records.proposal ?? null,
      };
    }
    case "report":
      return loadRecords(repo, key).report;
    case "research":
      return loadResearch(repo, key) ?? null;
    case "investigations":
      return loadInvestigations(repo, key);
  }
}

export const decideParameters = Type.Object(
  {
    objective: objectiveKeySchema,
    id: Type.Optional(decisionId),
    question: Type.Optional(text),
    state: Type.Union([
      Type.Literal("open"),
      Type.Literal("decided"),
      Type.Literal("deferred"),
    ]),
    source: Type.Optional(text),
    options: Type.Optional(Type.Array(text)),
    decision: Type.Optional(text),
    why: Type.Optional(text),
  },
  { additionalProperties: false },
);
export interface DecideInput {
  id?: string;
  question?: string;
  state: Decision["state"];
  source?: string;
  options?: string[];
  decision?: string;
  why?: string;
}
/**
 * Adds a decision (no id: the next `D<n>`, a question required) or updates
 * one (its id: the fields given replace its own). A decision that is not
 * `decided` carries no decision text unless one is given again.
 */
export function decide(
  repo: Repository,
  key: string,
  input: DecideInput,
): Decision {
  if (loadObjective(repo, key).archive)
    throw new Error(`Objective ${key} is archived`);
  const prior =
    input.id === undefined
      ? undefined
      : loadDecisions(repo, key).find((d) => d.id === input.id);
  if (input.id !== undefined && !prior)
    throw new Error(`Unknown decision ${input.id}`);
  const question = input.question ?? prior?.question;
  if (!question) throw new Error("A new decision needs its question");
  const decision =
    input.decision ?? (input.state === "decided" ? prior?.decision : undefined);
  if (input.state === "decided" && !decision)
    throw new Error("A decided decision needs its decision");
  const next: DecisionInput = {
    ...(input.id !== undefined ? { id: input.id } : {}),
    question,
    state: input.state,
    source: input.source ?? prior?.source ?? "discussion",
    options: input.options ?? prior?.options ?? [],
    ...(decision !== undefined ? { decision } : {}),
    ...((input.why ?? prior?.why) !== undefined
      ? { why: input.why ?? prior?.why }
      : {}),
  };
  return saveDecision(repo, key, next);
}
