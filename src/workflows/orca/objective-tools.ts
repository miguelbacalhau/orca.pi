import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { wordsCapped } from "../../core/layout/api.ts";
import {
  constraintId,
  type Decision,
  type DesignPoint,
  decisionId,
  designId,
  holdsNow,
  idNumber,
  type Objective,
  objectiveKeySchema,
  requirementId,
  spikeId,
} from "./objective.ts";
import { planReviewed } from "./objective-planning.ts";
import {
  type DecisionInput,
  loadDecisions,
  loadInvestigations,
  loadObjective,
  loadRecords,
  loadResearch,
  loadSpikes,
  type ObjectiveContent,
  saveDecision,
  updateObjective,
  withRecords,
} from "./objective-store.ts";
import { advice } from "./refusals.ts";
import { digest, type Repository } from "./store.ts";

/**
 * The discussion's two writing tools over the loaded objective:
 * `obj_update` reads the digest or one section and writes the
 * objective's content, `obj_decide` adds or updates one decision.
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
  "spikes",
] as const;
export type Section = (typeof sections)[number];

/** What `obj_update` writes: each field given replaces the stored one. */
const objectiveWrite = Type.Object(
  {
    title: Type.Optional(text),
    outcome: Type.Optional(text),
    requirements: Type.Optional(Type.Array(entryInput(requirementId))),
    nonGoals: Type.Optional(Type.Array(text)),
    constraints: Type.Optional(Type.Array(entryInput(constraintId))),
    design: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.Optional(designId),
            title: text,
            text,
            evidence: Type.Optional(Type.Array(spikeId)),
          },
          { additionalProperties: false },
        ),
      ),
    ),
  },
  { additionalProperties: false },
);
/** The lists a write replaces whole. */
const lists = ["requirements", "nonGoals", "constraints", "design"] as const;
/** Digests of lists as they were read: a write that replaces one names it. */
export type ListRevisions = Partial<Record<(typeof lists)[number], string>>;
/** The revision of every list of `objective`, or of those `write` replaces. */
export function listRevisions(
  objective: Objective,
  write?: ObjectiveWrite,
): ListRevisions {
  return Object.fromEntries(
    lists
      .filter((list) => write === undefined || write[list] !== undefined)
      .map((list) => [list, digest(objective[list]).slice(0, 12)]),
  );
}
const revision = Type.Optional(Type.String());

export const objectiveParameters = Type.Object(
  {
    objective: objectiveKeySchema,
    read: Type.Optional(
      Type.Union(sections.map((section) => Type.Literal(section))),
    ),
    write: Type.Optional(objectiveWrite),
    revisions: Type.Optional(
      Type.Object(
        {
          requirements: revision,
          nonGoals: revision,
          constraints: revision,
          design: revision,
        } satisfies Record<(typeof lists)[number], typeof revision>,
        {
          additionalProperties: false,
          description:
            "For each list in `write`, the revision the read you started from returned for it. Leave out one that was empty.",
        },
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
  design?: DesignInput[];
}
export type DesignInput = Omit<DesignPoint, "id"> & { id?: string };

/**
 * `entries` with an id on each: a given id is kept, a missing one takes the
 * next past `sequence`, the highest number the list has ever given, and past
 * every id given here, so a removed id is never given to another entry.
 */
export function numberEntries<T extends { id?: string }>(
  prefix: "R" | "C" | "G",
  sequence: number,
  entries: readonly T[],
): Array<T & { id: string }> {
  let last = Math.max(
    sequence,
    ...entries.flatMap((e) => (e.id ? [idNumber(e.id)] : [])),
  );
  return entries.map((entry) => ({
    ...entry,
    id: entry.id ?? `${prefix}${++last}`,
  }));
}

/** What `write` makes of `prior`'s content, new entries numbered. */
function contentChange(
  prior: Objective,
  write: ObjectiveWrite,
): Partial<ObjectiveContent> {
  return {
    ...(write.title !== undefined ? { title: write.title } : {}),
    ...(write.outcome !== undefined ? { outcome: write.outcome } : {}),
    ...(write.requirements !== undefined
      ? {
          requirements: numberEntries(
            "R",
            prior.requirementSequence,
            write.requirements,
          ),
        }
      : {}),
    ...(write.nonGoals !== undefined ? { nonGoals: write.nonGoals } : {}),
    ...(write.constraints !== undefined
      ? {
          constraints: numberEntries(
            "C",
            prior.constraintSequence,
            write.constraints,
          ),
        }
      : {}),
    ...(write.design !== undefined
      ? {
          design: numberEntries("G", prior.designSequence, write.design),
        }
      : {}),
  };
}

/**
 * Applies the discussion's write: each field given replaces the objective's,
 * lists whole. Refuses an archived objective, an empty write, and a list that
 * replaces another than the one `revisions` says it was based on.
 */
export function writeObjective(
  repo: Repository,
  key: string,
  write: ObjectiveWrite,
  revisions: ListRevisions = {},
): Objective {
  return withRecords(repo, key, () => {
    const prior = loadObjective(repo, key);
    if (prior.archive) throw new Error(`Objective ${key} is archived`);
    const change = contentChange(prior, write);
    if (Object.keys(change).length === 0)
      throw new Error("Nothing to write: give at least one field");
    const stale = Object.entries(listRevisions(prior, write)).flatMap(
      ([name, stored]) => {
        const list = name as keyof ListRevisions;
        const based = revisions[list];
        if (based === stored || (based === undefined && !prior[list].length))
          return [];
        return `${list} ${based === undefined ? "came without its revision" : "changed since you read it"}`;
      },
    );
    if (stale.length)
      throw new Error(
        `Nothing was saved: ${stale.join(", ")}${advice.readAgain}, apply your change to the lists it returns, and write them with its \`revisions\``,
      );
    return updateObjective(repo, key, change);
  });
}

/** The most of a decision's text a row of the conversation shows. */
const ROW_CHARS = 160;
/** `text` on one line, cut to what a row shows. */
const rowText = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return wordsCapped(flat, ROW_CHARS);
};

const LISTS = {
  requirements: "requirements",
  constraints: "constraints",
  design: "design points",
} as const;
/** What of `list` is in `others` too, each matched once: a non-goal has no id, and may repeat. */
const compared = (list: string[], others: string[]) => {
  const left = [...others];
  const kept: string[] = [];
  const own: string[] = [];
  for (const entry of list) {
    const at = left.indexOf(entry);
    if (at >= 0) left.splice(at, 1);
    (at < 0 ? own : kept).push(entry);
  }
  return { kept, own };
};
/** Whether the same entries come in another order, which is part of the intent. */
const moved = (before: string[], after: string[]): boolean =>
  before.join("\0") !== after.join("\0");

/**
 * What a write made of `prior`, as the one line of its row in the
 * conversation: what changed, by id, without the text, which the spec shows.
 */
export function objectiveChanges(prior: Objective, saved: Objective): string {
  const parts: string[] = [];
  for (const field of ["title", "outcome"] as const)
    if (prior[field] !== saved[field])
      parts.push(`${field} ${saved[field] ? "changed" : "cleared"}`);
  const told = (ids: string[], verb: string) => {
    if (ids.length) parts.push(`${ids.join(", ")} ${verb}`);
  };
  for (const list of ["requirements", "constraints", "design"] as const) {
    const entries = (objective: Objective) =>
      objective[list].map((entry) => ({
        id: entry.id,
        // In a fixed order: a stored entry's keys and a written one's differ in it.
        whole: JSON.stringify(
          "title" in entry
            ? [entry.title, entry.text, entry.evidence ?? []]
            : entry.text,
        ),
      }));
    const [before, after] = [entries(prior), entries(saved)];
    const was = new Map(before.map((entry) => [entry.id, entry.whole]));
    const kept = new Set(after.map(({ id }) => id));
    const ids = (of: { id: string }[]) => of.map(({ id }) => id);
    told(ids(after.filter(({ id }) => !was.has(id))), "added");
    told(
      ids(
        after.filter(({ id, whole }) => was.has(id) && was.get(id) !== whole),
      ),
      "changed",
    );
    told(ids(before.filter(({ id }) => !kept.has(id))), "removed");
    if (
      moved(
        ids(before).filter((id) => kept.has(id)),
        ids(after).filter((id) => was.has(id)),
      )
    )
      parts.push(`${LISTS[list]} reordered`);
  }
  const now = compared(saved.nonGoals, prior.nonGoals);
  const then = compared(prior.nonGoals, saved.nonGoals);
  for (const [count, verb] of [
    [now.own.length, "added"],
    [then.own.length, "removed"],
  ] as const)
    if (count) parts.push(`${count} non-goal${count === 1 ? "" : "s"} ${verb}`);
  if (moved(then.kept, now.kept)) parts.push("non-goals reordered");
  return `Spec · ${parts.join(" · ") || "nothing changed"}`;
}

/**
 * The ids a write gave to new entries, by list: what the model has to keep
 * in its next write of that list, and cannot work out once an entry was
 * removed, since an id is never given twice.
 */
export function assignedIds(
  prior: Objective,
  saved: Objective,
): Partial<Record<"requirements" | "constraints" | "design", string[]>> {
  const assigned: ReturnType<typeof assignedIds> = {};
  for (const list of ["requirements", "constraints", "design"] as const) {
    const was = new Set(prior[list].map(({ id }) => id));
    const added = saved[list].map(({ id }) => id).filter((id) => !was.has(id));
    if (added.length) assigned[list] = added;
  }
  return assigned;
}

/** A decision as the one line of its row: what was decided, or else what it asks. */
export const decisionRow = (decision: Decision): string =>
  `${decision.id} ${decision.state} · ${rowText(
    (decision.state === "decided" && decision.decision) || decision.question,
  )}`;

/** The report, with the decision by which each phase that was dropped was. */
function withDropped({
  report,
  plan,
}: Pick<ReturnType<typeof loadRecords>, "report" | "plan">) {
  const by = new Map(plan?.phases.map((p) => [p.id, p.dropped]));
  return {
    ...report,
    phases: report.phases.map((p) => {
      const dropped = by.get(p.id);
      return dropped ? { ...p, dropped } : p;
    }),
  };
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
        review: planReviewed(repo, key, records) ?? null,
      };
    }
    case "report":
      // With what the record leaves to the plan: of which phases what it says
      // is of work that is no part of the delivery any more.
      return withDropped(loadRecords(repo, key));
    case "research":
      return loadResearch(repo, key) ?? null;
    case "investigations":
      return loadInvestigations(repo, key);
    case "spikes":
      return loadSpikes(repo, key);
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
    evidence: Type.Optional(Type.Array(spikeId)),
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
  /** The spikes the decision rests on; `[]` clears them. */
  evidence?: string[];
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
  return withRecords(repo, key, () => {
    if (loadObjective(repo, key).archive)
      throw new Error(`Objective ${key} is archived`);
    const decisions = loadDecisions(repo, key);
    const prior = decisions.find((d) => d.id === input.id);
    if (input.id !== undefined && !prior)
      throw new Error(`Unknown decision ${input.id}`);
    if (prior?.own?.replaced)
      throw new Error(
        `${prior.id} holds no more: ${holdsNow(decisions, prior).id} took its place. Change that one`,
      );
    const question = input.question ?? prior?.question;
    if (!question) throw new Error("A new decision needs its question");
    const decision =
      input.decision ??
      (input.state === "decided" ? prior?.decision : undefined);
    if (input.state === "decided" && !decision)
      throw new Error("A decided decision needs its decision");
    // Once it says something else it is not Orca's own any more, nor is why.
    const stays = prior?.decision === decision && prior?.state === input.state;
    const why = input.why ?? (prior?.own && !stays ? undefined : prior?.why);
    const evidence = input.evidence ?? prior?.evidence;
    const next: DecisionInput = {
      ...(input.id !== undefined ? { id: input.id } : {}),
      question,
      state: input.state,
      source: input.source ?? prior?.source ?? "discussion",
      options: input.options ?? prior?.options ?? [],
      ...(decision !== undefined ? { decision } : {}),
      ...(why !== undefined ? { why } : {}),
      ...(evidence?.length ? { evidence } : {}),
      ...(prior?.answer !== undefined ? { answer: prior.answer } : {}),
      ...(prior?.taken ? { taken: prior.taken } : {}),
    };
    if (prior?.own) {
      const { own, ...said } = prior;
      // Nor is what an agent decided once they changed anything of it: that
      // agent may replace what is still its own.
      if (own.by === "agent" ? isDeepStrictEqual(next, said) : stays)
        next.own = own;
      else if (own.by === "agent") next.taken = true;
    }
    return saveDecision(repo, key, next);
  });
}
