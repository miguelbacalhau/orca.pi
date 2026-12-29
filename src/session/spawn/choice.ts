/**
 * What a `spawn_agent` call runs on: the harness, model and thinking level
 * it names, each judged by what is offered, and for whatever it leaves out
 * what the repository's default row comes to. It refuses rather than runs
 * on another model than the one that was named, and says the thinking level
 * that really runs.
 */
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CLAUDE_PROVIDER } from "../../core/claude-provider/api.ts";
import { wordsCapped } from "../../core/layout/api.ts";
import {
  type Harness,
  harnessAdapter,
  harnesses,
  isHarness,
  type ThinkingLevel,
} from "../../core/subagents/api.ts";
import {
  type Cell,
  canonicalModel,
  harnessModels,
  harnessThinking,
  ownModel,
  type RowChoice,
  thinkingLevels,
} from "../agents/api.ts";

/** What a call names; each may be left out. */
export interface Asked {
  model?: string;
  harness?: string;
  thinking?: string;
}

/**
 * What a call runs on: a model that is named, since the agent is held to
 * it, and on pi the provider it is one of. A `null` thinking level is the
 * harness's own: nothing supplies one.
 */
export type Chosen = { model: string; thinking: ThinkingLevel | null } & (
  | { harness: "pi"; provider: string }
  | { harness: Exclude<Harness, "pi"> }
);

/**
 * A call that gives no answer. `finding` is the line for the user, and the
 * message, for the model, goes on with what to do about it, or is `told`
 * where the two share no first sentence.
 */
export class Refusal extends Error {
  readonly finding: string;
  /** What more there is for the user, who opens the row: never the advice. */
  readonly more?: string;
  constructor(finding: string, advice: string, more?: string, told?: string) {
    super(told ?? `${finding} ${advice}`);
    this.finding = finding;
    if (more !== undefined) this.more = more;
  }
}

/** How a model of the Claude Code provider is named in a Pi session. */
const CLAUDE_MODELS = `${CLAUDE_PROVIDER}/`;

/** The most choices a refusal names, and the most characters of a name it repeats. */
export const NAMED = 8;
export const NAME_LIMIT = 200;

/** What a refusal ends with: the model can correct itself, or ask. */
const AGAIN =
  "Call again with one that is offered, or ask the user which they mean.";

/** What the call named, as a refusal repeats it: on one line, whatever it holds. */
const quoted = (name: string): string =>
  `"${wordsCapped(name.replace(/\s+/g, " ").trim(), 60)}"`;

/**
 * What the default row resolved to, with the cells that are stored as
 * something no longer offered (`defaultRow`): there the row has what an
 * unset cell would, which is not what the repository chose.
 */
export type Base = RowChoice & { ignored?: readonly Cell[] };

/** A call would run on what stands in for a stored `cell` that is not offered. */
function lost(cell: "harness" | "model", offers: string): Refusal {
  return new Refusal(
    `No agent was started: the ${cell} stored as the repository's default is not offered any more.`,
    `Name a ${cell}${offers}, or ask the user which the default is to be, and set it with orca_config.`,
  );
}

/** `all` as a refusal names them: those most like `asked` first, and how many more there are. */
export function likeliest(all: readonly string[], asked = ""): string {
  if (all.length === 0) return "none";
  const wanted = asked.toLowerCase();
  const words = wanted.split(/[^a-z0-9]+/).filter((word) => word.length > 1);
  const likeness = (name: string): number => {
    const lower = name.toLowerCase();
    if (wanted !== "" && lower.includes(wanted)) return words.length + 1;
    return words.filter((word) => lower.includes(word)).length;
  };
  // A stable sort: among the equally alike, the order they are offered in.
  const sorted = [...all].sort((a, b) => likeness(b) - likeness(a));
  const named = sorted.slice(0, NAMED).join(", ");
  return all.length > NAMED ? `${named} and ${all.length - NAMED} more` : named;
}

/** A model of the session's registry that an agent on pi can be given. */
type PiModel = ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>[0];
const nameOf = (model: PiModel): string => `${model.provider}/${model.id}`;

/** The registry's models as `harnessModels` offers them for pi, each with what it is. */
function piModels(ctx: ExtensionContext): PiModel[] {
  return ctx.modelRegistry
    .getAvailable()
    .filter((model) => model.provider !== CLAUDE_PROVIDER);
}

/** Whether `model` begins as the names of one of pi's providers do, usable in this session or not. */
function ofProvider(ctx: ExtensionContext, model: string): boolean {
  const names = [model, canonicalModel(model)];
  return ctx.modelRegistry
    .getAll()
    .some((one) => names.some((name) => name.startsWith(`${one.provider}/`)));
}

/**
 * The models `harness` offers that `model` names: the very one, the one a
 * renamed provider now has, or on pi, where a model is `provider/id`, every
 * one with that id, which may itself hold a slash. More than one is a name
 * that does not say which. A name that begins with a provider stays that
 * provider's: where the session has no such model, a gateway's model with
 * that text for an id is another provider's, and is named as such.
 */
function named(
  ctx: ExtensionContext,
  harness: Harness,
  model: string,
): string[] {
  const offered = harnessModels(ctx, harness);
  if (offered.includes(model)) return [model];
  if (harness !== "pi") return [];
  const renamed = canonicalModel(model);
  if (offered.includes(renamed)) return [renamed];
  if (ofProvider(ctx, model)) return [];
  return [
    ...new Set(
      piModels(ctx)
        .filter((one) => one.id === model)
        .map(nameOf),
    ),
  ];
}

/** A pi child has no Claude Code provider: what to say of a model that is its. */
function onlyOnClaude(ctx: ExtensionContext, what: string): Refusal {
  return new Refusal(
    `No agent was started: ${what} comes from Claude Code, which an agent on the pi harness cannot reach.`,
    `Leave the harness out or name claude, or name a model that pi offers: ${likeliest(harnessModels(ctx, "pi"))}.`,
  );
}

/**
 * What a call that names `asked` runs on, where `base` is what the default
 * row resolved to. Throws a `Refusal` when what it names is not offered.
 *
 * - Nothing named: `base`. A cell of it that the call would take, and that
 *   is stored as something no longer offered, is refused: the harness where
 *   the call names neither that nor a model, the model where it names none
 *   and runs on the row's harness. A thinking level is not: whatever level
 *   runs is said, and on pi it is the model's to narrow anyway.
 * - A harness alone: that harness, on the default row's model where it is
 *   the row's harness, and else on the harness's own (pi: the session's).
 * - A model alone: on the default row's harness when it offers that model,
 *   else on the one harness that does.
 * - Both: only when that harness offers that model.
 * - A thinking level: one the harness takes and, on pi, the model too. Left
 *   out, the default row's, and without one the session's where the harness
 *   takes it; on pi as the model takes it, which is what pi makes of it.
 *
 * A model on pi, named or not, is one the session's registry offers, and
 * comes with its provider.
 */
export function chosen(
  ctx: ExtensionContext,
  base: Base,
  asked: Asked,
): Chosen {
  const ignored = base.ignored ?? [];
  if (asked.harness !== undefined && !isHarness(asked.harness))
    throw new Refusal(
      `No agent was started: there is no harness called ${quoted(asked.harness)}.`,
      `The harnesses are: ${harnesses.join(", ")}. Leave \`harness\` out unless the user named one.`,
    );
  let harness: Harness | undefined = asked.harness;
  let wanted = asked.model?.trim();
  if (wanted === "")
    throw new Refusal(
      "No agent was started: the model's name is blank.",
      "Leave `model` out for the repository's default, or name one.",
    );
  if (wanted !== undefined && wanted.length > NAME_LIMIT)
    throw new Refusal(
      "No agent was started: that is no model's name.",
      `A name has ${NAME_LIMIT} characters at most. ${AGAIN}`,
    );
  if (wanted?.startsWith(CLAUDE_MODELS)) {
    if (harness === "pi")
      throw onlyOnClaude(ctx, `the model ${quoted(wanted)}`);
    wanted = wanted.slice(CLAUDE_MODELS.length);
    harness = "claude";
  }

  let model: string;
  if (wanted === undefined) {
    // What the repository chose and cannot have is never made up for here.
    if (harness === undefined && ignored.includes("harness"))
      throw lost("harness", ` (${harnesses.join(", ")}) or a model`);
    harness ??= base.harness;
    if (harness === base.harness && ignored.includes("model"))
      throw lost(
        "model",
        `: ${harness} offers ${likeliest(harnessModels(ctx, harness))}`,
      );
    const own = harness === base.harness ? base.model : ownModel(ctx, harness);
    if (harness === "pi" && own?.startsWith(CLAUDE_MODELS))
      throw onlyOnClaude(ctx, "this session's model");
    if (own === null)
      throw new Refusal(
        `No agent was started: nothing says which model the ${harness} harness would run.`,
        `Name a model. ${harness} offers: ${likeliest(harnessModels(ctx, harness))}.`,
      );
    // What nobody named is held to what is offered all the same, and as it
    // stands: a row's model is a whole name, never an id to look up.
    model = own;
    if (!harnessModels(ctx, harness).includes(model))
      throw new Refusal(
        `No agent was started: the ${harness} harness does not offer ${quoted(model)}, the model it would run on by default.`,
        `Name a model. ${harness} offers: ${likeliest(harnessModels(ctx, harness))}.`,
      );
  } else {
    const tried =
      harness === undefined
        ? [base.harness, ...harnesses.filter((one) => one !== base.harness)]
        : [harness];
    let found: { harness: Harness; models: string[] } | undefined;
    for (const one of tried) {
      const models = named(ctx, one, wanted);
      if (models.length === 0) continue;
      found = { harness: one, models };
      break;
    }
    if (found === undefined)
      throw new Refusal(
        harness === undefined
          ? `No agent was started: nothing offers a model called ${quoted(wanted)}.`
          : `No agent was started: the ${harness} harness offers no model called ${quoted(wanted)}.`,
        `${tried
          .map(
            (one) =>
              `${one} offers: ${likeliest(harnessModels(ctx, one), wanted)}.`,
          )
          .join(" ")} ${
          tried.includes("pi") && ofProvider(ctx, wanted)
            ? "A name that begins with a provider is that provider's model: one that another provider has under this name is called with its own provider first. "
            : ""
        }${AGAIN}`,
      );
    if (found.models.length > 1)
      throw new Refusal(
        `No agent was started: more than one model is called ${quoted(wanted)}.`,
        `They are: ${likeliest(found.models)}. Call again with one of them in full, or ask the user which they mean.`,
      );
    harness = found.harness;
    model = found.models[0] as string;
  }

  // On pi the model says what it takes, and pi clamps a level to that. The
  // name is the registry's by now, so the model is there, with its provider.
  const pi =
    harness === "pi"
      ? piModels(ctx).find((one) => nameOf(one) === model)
      : undefined;
  if (harness === "pi" && pi === undefined)
    throw new Refusal(
      `No agent was started: pi does not offer ${quoted(model)}.`,
      `pi offers: ${likeliest(harnessModels(ctx, "pi"), model)}. ${AGAIN}`,
    );
  const on = (thinking: ThinkingLevel | null): Chosen =>
    pi
      ? { harness: "pi", model, provider: pi.provider, thinking }
      : { harness: harness as Exclude<Harness, "pi">, model, thinking };
  // What a call may name: what a row offers and this model takes, the same
  // list for the judgement and for the refusal.
  const takes = thinkingLevels.filter((level) =>
    pi
      ? getSupportedThinkingLevels(pi).includes(level)
      : harnessThinking(harness).includes(level),
  );
  if (asked.thinking !== undefined) {
    const level = takes.find((one) => one === asked.thinking);
    if (level === undefined)
      throw new Refusal(
        `No agent was started: ${pi ? model : `the ${harness} harness`} takes no thinking level ${quoted(asked.thinking)} here.`,
        takes.length === 0
          ? "It takes none that can be named: leave `thinking` out, and it runs at its own level, or name another model."
          : `It takes: ${takes.join(", ")}. ${AGAIN}`,
      );
    return on(level);
  }
  // As the spawn inherits it: the row's, and else the session's own.
  const inherited = base.thinking ?? ctx.thinkingLevel;
  if (inherited === undefined) return on(null);
  if (pi) return on(clampThinkingLevel(pi, inherited));
  return on(
    harnessAdapter(harness).thinking.includes(inherited) ? inherited : null,
  );
}

/** What a choice runs on, in words: the model, where it is not Pi's the harness, and the thinking level. */
export function runsOn(choice: {
  harness: string;
  model: string;
  thinking?: string | null;
}): string {
  return [
    choice.harness === "claude"
      ? `${choice.model} on Claude Code`
      : choice.model,
    ...(choice.thinking ? [`${choice.thinking} thinking`] : []),
  ].join(", ");
}
