import {
  convertToLlm,
  type ExtensionContext,
  serializeConversation,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import type { Exec } from "../../core/execution/api.ts";
import {
  defaultChoice,
  ensureLogRoot,
  spawnChoice,
} from "../../session/agents/api.ts";
import { validate } from "./contracts.ts";
import { renderSpec } from "./documents.ts";
import type { Objective } from "./objective.ts";
import { loadObjective, withRecords } from "./objective-store.ts";
import {
  contentChange,
  listRevisions,
  type ObjectiveWrite,
  objectiveWrite,
  writeObjective,
} from "./objective-tools.ts";
import { readTools, type StageRunner } from "./stage-runner.ts";
import { digest, type Repository } from "./store.ts";

/**
 * `/obj draft`: what the conversation arrived at, written up by the
 * `objective-drafter` agent as the idea of a new objective or as edits to the
 * loaded one's spec. Nothing here writes a record but `saveSpecDraft`, which
 * the command calls once the user confirmed what they were shown.
 */

const ideaSchema = Type.Object(
  {
    /** What `/obj new` takes; empty when the conversation holds no idea. */
    idea: Type.String(),
  },
  { additionalProperties: false },
);

export interface DraftDeps {
  exec: Exec;
  ctx: ExtensionContext;
  agent: StageRunner;
}

/** The conversation as the model has it, without what extensions put into it. */
function conversation(ctx: ExtensionContext): string {
  return serializeConversation(
    convertToLlm(
      ctx.sessionManager
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "custom" && m.role !== "system"),
    ),
  );
}

async function draft<T extends TSchema>(
  { exec, ctx, agent }: DraftDeps,
  task: string,
  context: Record<string, unknown>,
  schema: T,
): Promise<Static<T>> {
  const text = conversation(ctx);
  if (text.trim() === "")
    throw new Error("There is no conversation to draft from yet");
  const prompt = [
    task,
    ...Object.entries(context).map(
      ([name, value]) => `## ${name}\n\n${JSON.stringify(value, null, 2)}`,
    ),
    `## Conversation\n\n${text}`,
  ].join("\n\n");
  await ensureLogRoot(exec, ctx.cwd);
  return validate(
    schema,
    await agent({
      stage: "drafter",
      schema,
      prompt,
      options: {
        // The drafter belongs to no stage: it runs on the default row.
        ...spawnChoice(await defaultChoice(exec, ctx)),
        prompt,
        cwd: ctx.cwd,
        tools: readTools,
        noExtensions: true,
      },
    }),
    "draft",
  );
}

/** The idea of a new objective; undefined when the conversation holds none. */
export async function draftIdea(deps: DraftDeps): Promise<string | undefined> {
  const { idea } = await draft(
    deps,
    "Draft the idea of one new objective from the conversation: what to build and why, in one to three plain sentences without Markdown, starting with the thing to build. It names the branch and is what research starts from. Answer an empty idea when the user settled on nothing to build.",
    {},
    ideaSchema,
  );
  return idea.trim() || undefined;
}

export interface SpecDraft {
  write: ObjectiveWrite;
  /** The objective the draft was made from. */
  prior: Objective;
  /** What changes, as Markdown. */
  summary: string;
  /** The whole spec as it would be, as Markdown. */
  spec: string;
}

/** Edits to `key`'s spec; undefined when the conversation holds none. */
export async function draftSpec(
  deps: DraftDeps,
  repo: Repository,
  key: string,
): Promise<SpecDraft | undefined> {
  const prior = loadObjective(repo, key);
  const { title, outcome, requirements, nonGoals, constraints, design } = prior;
  const write = await draft(
    deps,
    "Draft the edits to the objective's spec that the conversation settled. Give only the fields that change. A list replaces the stored one whole: repeat every entry that stays, with its id and its text as they are, omit the id of a new entry, and drop an entry only when the user dropped it. Answer an empty object when nothing changes.",
    { Spec: { title, outcome, requirements, nonGoals, constraints, design } },
    objectiveWrite,
  );
  const next = { ...prior, ...contentChange(prior, write) };
  const summary = specChanges(prior, next);
  return summary === ""
    ? undefined
    : { write, prior, summary, spec: renderSpec(next) };
}

/** Writes a confirmed draft, unless the objective changed since it was made. */
export function saveSpecDraft(
  repo: Repository,
  key: string,
  { write, prior }: SpecDraft,
): Objective {
  return withRecords(repo, key, () => {
    if (digest(loadObjective(repo, key)) !== digest(prior))
      throw new Error(
        "The objective changed since the draft was made. Run /obj draft again.",
      );
    return writeObjective(repo, key, write, listRevisions(prior));
  });
}

/**
 * Every difference between two specs, a list's new order included; empty
 * when there is none. What the user confirms, so it leaves nothing out.
 */
export function specChanges(prior: Objective, next: Objective): string {
  const lines: string[] = [];
  const line = (state: string, name: string, text: string) =>
    lines.push(`- **${name}** (${state}): ${text}`);
  /** One list, each entry as what identifies it and what it says. */
  const list = (
    name: string,
    was: [id: string, text: string][],
    is: [id: string, text: string][],
    label = (id: string) => id,
  ) => {
    const before = new Map(was);
    const after = new Map(is);
    for (const [id, text] of after)
      if (before.get(id) !== text)
        line(before.has(id) ? "changed" : "new", label(id), text);
    for (const [id, text] of before)
      if (!after.has(id)) line("removed", label(id), text);
    // What the lines above say by themselves: new entries come last.
    const told = [
      ...was.map(([id]) => id).filter((id) => after.has(id)),
      ...[...after.keys()].filter((id) => !before.has(id)),
    ];
    const order = is.map(([id]) => id);
    if (JSON.stringify(order) !== JSON.stringify(told))
      line("new order", name, order.join(" · "));
  };
  if (prior.title !== next.title) line("changed", "Title", next.title);
  if (prior.outcome !== next.outcome) line("changed", "Outcome", next.outcome);
  const plain = (entries: Objective["requirements"]) =>
    entries.map((e): [string, string] => [e.id, e.text]);
  list("Requirements", plain(prior.requirements), plain(next.requirements));
  const itself = (texts: string[]) =>
    texts.map((text): [string, string] => [text, text]);
  list(
    "Non-goals",
    itself(prior.nonGoals),
    itself(next.nonGoals),
    () => "Non-goal",
  );
  list("Constraints", plain(prior.constraints), plain(next.constraints));
  const points = (design: Objective["design"]) =>
    design.map((g): [string, string] => [
      g.id,
      `“${g.title}”: ${g.text}${g.evidence?.length ? ` (evidence: ${g.evidence.join(", ")})` : ""}`,
    ]);
  list("Design", points(prior.design), points(next.design));
  return lines.join("\n");
}
