import { Type } from "typebox";
import {
  constraintId,
  type Decision,
  type DesignPoint,
  decisionId,
  designId,
  idNumber,
  type Objective,
  objectiveKeySchema,
  requirementId,
  spikeId,
} from "./objective.ts";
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
        `Nothing was saved: ${stale.join(", ")}. Read again with obj_update {read: "objective"}, apply your change to the lists it returns, and write them with its \`revisions\``,
      );
    return updateObjective(repo, key, change);
  });
}

/** Entries of one list named with their text; past these, their ids alone. */
const NAMED = 3;
/** The most of an entry's text a row of the conversation shows. */
const ROW_CHARS = 160;

const LISTS = {
  requirements: "Requirements",
  constraints: "Constraints",
  design: "Design points",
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

/** What a write made of `prior`, a line for each change, for its row in the conversation. */
export function objectiveChanges(prior: Objective, saved: Objective): string {
  const row = (label: string, text: string) => {
    const flat = text.replace(/\s+/g, " ").trim();
    return `${label} · ${flat.length > ROW_CHARS ? `${flat.slice(0, ROW_CHARS - 1).trimEnd()}…` : flat}`;
  };
  const lines: string[] = [];
  for (const [field, name] of [
    ["title", "Title"],
    ["outcome", "Outcome"],
  ] as const)
    if (prior[field] !== saved[field])
      lines.push(row(name, saved[field] || "cleared"));
  const told = (entries: { id: string; text: string }[], verb: string) => {
    if (entries.length > NAMED)
      lines.push(`${entries.map(({ id }) => id).join(", ")} ${verb}`);
    else
      lines.push(...entries.map(({ id, text }) => row(`${id} ${verb}`, text)));
  };
  for (const list of ["requirements", "constraints", "design"] as const) {
    const entries = (objective: Objective) =>
      objective[list].map((entry) => ({
        id: entry.id,
        text: "title" in entry ? entry.title : entry.text,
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
    told(
      after.filter(({ id }) => !was.has(id)),
      "added",
    );
    told(
      after.filter(({ id, whole }) => was.has(id) && was.get(id) !== whole),
      "changed",
    );
    told(
      before.filter(({ id }) => !kept.has(id)),
      "removed",
    );
    const stayed = after.filter(({ id }) => was.has(id)).map(({ id }) => id);
    if (
      moved(
        before.map(({ id }) => id).filter((id) => kept.has(id)),
        stayed,
      )
    )
      lines.push(row(`${LISTS[list]} reordered`, stayed.join(", ")));
  }
  const now = compared(saved.nonGoals, prior.nonGoals);
  const then = compared(prior.nonGoals, saved.nonGoals);
  for (const [changed, verb] of [
    [now.own, "added"],
    [then.own, "removed"],
  ] as const) {
    if (changed.length > NAMED)
      lines.push(`${changed.length} non-goals ${verb}`);
    else lines.push(...changed.map((goal) => row(`Non-goal ${verb}`, goal)));
  }
  if (moved(then.kept, now.kept)) lines.push("Non-goals reordered");
  return lines.join("\n") || "Nothing changed";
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
    const prior =
      input.id === undefined
        ? undefined
        : loadDecisions(repo, key).find((d) => d.id === input.id);
    if (input.id !== undefined && !prior)
      throw new Error(`Unknown decision ${input.id}`);
    const question = input.question ?? prior?.question;
    if (!question) throw new Error("A new decision needs its question");
    const decision =
      input.decision ??
      (input.state === "decided" ? prior?.decision : undefined);
    if (input.state === "decided" && !decision)
      throw new Error("A decided decision needs its decision");
    // Once it says something else it is not Orca's own any more, nor is why.
    const own =
      prior?.decision === decision && prior?.state === input.state
        ? prior.own
        : undefined;
    const why = input.why ?? (prior?.own && !own ? undefined : prior?.why);
    const next: DecisionInput = {
      ...(input.id !== undefined ? { id: input.id } : {}),
      question,
      state: input.state,
      source: input.source ?? prior?.source ?? "discussion",
      options: input.options ?? prior?.options ?? [],
      ...(decision !== undefined ? { decision } : {}),
      ...(why !== undefined ? { why } : {}),
      ...((input.evidence ?? prior?.evidence)?.length
        ? { evidence: input.evidence ?? prior?.evidence }
        : {}),
      ...(prior?.answer !== undefined ? { answer: prior.answer } : {}),
      ...(own ? { own } : {}),
    };
    return saveDecision(repo, key, next);
  });
}
