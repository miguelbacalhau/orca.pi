/**
 * The configured choice of harness, model and thinking level a spawn runs
 * on: what each cell of a `/orca config` row offers and how a stored row
 * resolves. The session layer owns it so that whatever spawns from a
 * session, a workflow stage or a commit drafter, reads the default row the
 * same way.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CLAUDE_PROVIDER } from "../../core/claude-provider/api.ts";
import type { Exec } from "../../core/execution/api.ts";
import { storedSettings } from "../../core/menu/api.ts";
import {
  DEFAULT_HARNESS,
  type Harness,
  harnessAdapter,
  harnesses,
  isHarness,
  type SpawnOptions,
} from "../../core/subagents/api.ts";
import { locateRepo } from "../../core/worktree/api.ts";

/** The thinking levels a configured row accepts. */
export const thinkingLevels = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;
export type Thinking = (typeof thinkingLevels)[number];

export function isThinking(value: unknown): value is Thinking {
  return (thinkingLevels as readonly unknown[]).includes(value);
}

/** A stage row's default: take the default row's value. */
export const INHERIT = "inherit";
/** The default row's default: take the parent session's value. */
export const SESSION = "session";
/**
 * The default row's model on a harness other than pi: the harness's own
 * default model. Only a row on pi takes the interactive session's model.
 */
export const HARNESS_DEFAULT = "default";

/** The settings file every row is stored in, and where it lives under a repository's root. */
export const SETTINGS_FILE = "orca";
export function settingsDirectory(root: string): string {
  return path.join(root, ".orca", "configs");
}

/** The three settings keys of one row. */
export interface RowKeys {
  harness: string;
  model: string;
  thinking: string;
}
export function rowKeys(row: string): RowKeys {
  return {
    harness: `${row}.harness`,
    model: `${row}.model`,
    thinking: `${row}.thinking`,
  };
}
/** The row every other row inherits from. */
export const DEFAULT_ROW = "default";
export const defaultKeys: RowKeys = rowKeys(DEFAULT_ROW);

/** Providers Pi renamed, old name to new: a pin saved before the rename still names the old one. */
const renamedProviders: Readonly<Record<string, string>> = {
  "azure-openai-responses": "azure",
};

/**
 * A pinned pi `provider/id` under the provider's current name. Pins stay as
 * written in configs and manifests; every reader resolves them through this.
 */
export function canonicalModel(model: string): string {
  const slash = model.indexOf("/");
  const renamed = renamedProviders[model.slice(0, slash)];
  return slash > 0 && renamed !== undefined
    ? `${renamed}${model.slice(slash)}`
    : model;
}

/** Whether rows on `harness` can run on the interactive session's model. */
function sessionModels(harness: Harness): boolean {
  return harness === "pi";
}

/**
 * The models a row on `harness` may pin: the session registry's available
 * models as exact `provider/id` for pi, the adapter's own list otherwise.
 * The Claude Code provider's are left out: a pi child loads no extension,
 * so it has no such provider, and the `claude` harness offers the same.
 */
export function harnessModels(
  ctx: ExtensionContext,
  harness: Harness,
): string[] {
  if (!sessionModels(harness))
    return [...new Set(harnessAdapter(harness).models ?? [])];
  return [
    ...new Set(
      ctx.modelRegistry
        .getAvailable()
        .filter((model) => model.provider !== CLAUDE_PROVIDER)
        .map((model) => `${model.provider}/${model.id}`),
    ),
  ];
}

/** The thinking levels a row on `harness` may pin. */
export function harnessThinking(harness: Harness): Thinking[] {
  const supported: readonly string[] = harnessAdapter(harness).thinking;
  return thinkingLevels.filter((level) => supported.includes(level));
}

/** What one cell offers: option values, the first of them its default. */
export interface CellChoices {
  options: string[];
  default: string;
}

/**
 * The harness cell: every registered harness, and nothing else. A stage row
 * (`inherits`) can also take the default row's.
 */
export function harnessChoices(inherits: boolean): CellChoices {
  return inherits
    ? { options: [INHERIT, ...harnesses], default: INHERIT }
    : { options: [...harnesses], default: DEFAULT_HARNESS };
}

/** The value a model cell holds when it pins nothing. */
function unpinnedModel(harness: Harness, inherits: boolean): string {
  return inherits
    ? INHERIT
    : sessionModels(harness)
      ? SESSION
      : HARNESS_DEFAULT;
}

/** The model cell of a row whose harness resolved to `harness`. */
export function modelChoices(
  ctx: ExtensionContext,
  harness: Harness,
  inherits: boolean,
): CellChoices {
  const unpinned = unpinnedModel(harness, inherits);
  return {
    options: [unpinned, ...harnessModels(ctx, harness)],
    default: unpinned,
  };
}

/** The thinking cell of a row whose harness resolved to `harness`. */
export function thinkingChoices(
  harness: Harness,
  inherits: boolean,
): CellChoices {
  const unpinned = inherits ? INHERIT : SESSION;
  return {
    options: [unpinned, ...harnessThinking(harness)],
    default: unpinned,
  };
}

/**
 * One row's resolved choice. A `null` model or thinking level means nothing
 * supplies one: the session has no model selected or a thinking level a
 * row does not accept, or the harness names no default model.
 */
export interface RowChoice {
  harness: Harness;
  model: string | null;
  thinking: Thinking | null;
}

export interface ResolvedRow {
  /** What the row runs on. */
  choice: RowChoice;
  /**
   * What its cells say, which is what other rows inherit and what an edit
   * of it is judged by. It differs from `choice` only as `onClaude` says.
   */
  configured: RowChoice;
  /** The row's keys whose stored value is not offered and so was ignored. */
  fallbacks: string[];
}

/** The model a row on `harness` runs on when it and its parent pin none. */
export function ownModel(
  ctx: ExtensionContext,
  harness: Harness,
): string | null {
  if (sessionModels(harness))
    return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null;
  return harnessAdapter(harness).defaultModel ?? null;
}

const CLAUDE_MODELS = `${CLAUDE_PROVIDER}/`;

/**
 * A pi row that took the model of a session on the Claude Code provider
 * runs on the `claude` harness with that same model: a pi child could not
 * reach it. No row can pin such a model on pi, so only that one gets here.
 */
function onClaude(choice: RowChoice): RowChoice {
  const { harness, model } = choice;
  return sessionModels(harness) && model?.startsWith(CLAUDE_MODELS)
    ? { ...choice, harness: "claude", model: model.slice(CLAUDE_MODELS.length) }
    : choice;
}

/**
 * Resolves `row` from the raw `stored` settings. Without `parent` it is the
 * default row: an unset harness is pi, and an unset model or thinking level
 * is the session's (on a harness other than pi, the model is the harness's
 * own default). With `parent`, the default row as configured, it is one that
 * inherits: each unset cell takes the parent's value, except that a model
 * is inherited only on the parent's harness, since another harness does not
 * offer it; there the row runs on its harness's own default.
 *
 * The harness resolves first, and the model and thinking level are judged
 * by what that harness offers. A stored value it does not offer counts as
 * unset and its key is named in `fallbacks`; the file is left as written.
 */
export function resolveRow(
  ctx: ExtensionContext,
  stored: Readonly<Record<string, string>>,
  row: string,
  parent?: RowChoice,
): ResolvedRow {
  const keys = rowKeys(row);
  const inherits = parent !== undefined;
  const fallbacks: string[] = [];
  // `fallback` is what the cell holds unset; the option list is built only
  // for a stored value, since listing a harness's models can be costly.
  const read = (
    key: string,
    fallback: string,
    choices: () => CellChoices,
    renamed?: (value: string) => string,
  ): string => {
    const value = Object.hasOwn(stored, key) ? stored[key] : undefined;
    if (value === undefined) return fallback;
    const { options } = choices();
    if (options.includes(value)) return value;
    // A model saved under a provider's old name is still that model.
    const current = renamed?.(value);
    if (current !== undefined && options.includes(current)) return current;
    fallbacks.push(key);
    return fallback;
  };

  const harnessCell = read(keys.harness, harnessChoices(inherits).default, () =>
    harnessChoices(inherits),
  );
  const harness =
    harnessCell === INHERIT || !isHarness(harnessCell)
      ? (parent?.harness ?? DEFAULT_HARNESS)
      : harnessCell;

  const noModel = unpinnedModel(harness, inherits);
  const modelCell = read(
    keys.model,
    noModel,
    () => modelChoices(ctx, harness, inherits),
    sessionModels(harness) ? canonicalModel : undefined,
  );
  const model =
    modelCell !== noModel
      ? modelCell
      : parent !== undefined && parent.harness === harness
        ? parent.model
        : ownModel(ctx, harness);

  const supported = harnessThinking(harness);
  const noThinking = inherits ? INHERIT : SESSION;
  const thinkingCell = read(keys.thinking, noThinking, () =>
    thinkingChoices(harness, inherits),
  );
  const unpinnedThinking = parent ? parent.thinking : ctx.thinkingLevel;
  const thinking =
    thinkingCell !== noThinking
      ? (thinkingCell as Thinking)
      : isThinking(unpinnedThinking) && supported.includes(unpinnedThinking)
        ? unpinnedThinking
        : null;

  const configured = { harness, model, thinking };
  return { choice: onClaude(configured), configured, fallbacks };
}

/** A cell of a row. */
export type Cell = keyof RowChoice;

/**
 * The default row as stored for the repository `ctx.cwd` is in, and which
 * of its cells are stored as something that is not offered, so that
 * `choice` has there what an unset cell would. Outside a bare-repository
 * layout nothing is stored.
 */
export async function defaultRow(
  exec: Exec,
  ctx: ExtensionContext,
): Promise<{ choice: RowChoice; ignored: Cell[] }> {
  const location = await locateRepo(exec, ctx.cwd);
  let stored: Readonly<Record<string, string>> = {};
  if (location.kind !== "none") {
    // The workflow stores under the real path of the common directory's parent.
    let commonDir = location.commonDir;
    try {
      commonDir = fs.realpathSync(commonDir);
    } catch {
      // Gone since git named it: nothing is stored under what does not exist.
    }
    stored = storedSettings(ctx.cwd, {
      file: SETTINGS_FILE,
      directory: settingsDirectory(path.dirname(commonDir)),
    });
  }
  const { choice, fallbacks } = resolveRow(ctx, stored, DEFAULT_ROW);
  const cells: Cell[] = ["harness", "model", "thinking"];
  return {
    choice,
    ignored: cells.filter((cell) => fallbacks.includes(defaultKeys[cell])),
  };
}

/**
 * What a spawn that belongs to no stage runs on, such as the commit and
 * pull request drafters: the default row, which without anything stored is
 * pi on the session's model and thinking level.
 */
export async function defaultChoice(
  exec: Exec,
  ctx: ExtensionContext,
): Promise<RowChoice> {
  return (await defaultRow(exec, ctx)).choice;
}

/**
 * `choice` as spawn options. A cell nothing supplies is left out, so the
 * child takes the harness's own default there.
 */
export function spawnChoice(
  choice: RowChoice,
): Pick<SpawnOptions, "harness" | "model" | "thinking"> {
  return {
    harness: choice.harness,
    ...(choice.model === null ? {} : { model: choice.model }),
    ...(choice.thinking === null ? {} : { thinking: choice.thinking }),
  };
}
