import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  getSetting,
  type MenuDefinition,
  type MenuOption,
  type MenuProperty,
  storedSetting,
} from "../../core/menu/api.ts";
import type { WorktreeSnapshot } from "../../core/worktree/api.ts";
import { canonicalModel, type Stage, stages } from "./contracts.ts";
import type { Repository } from "./store.ts";

/** The thinking levels a run contract accepts: `modelSchema.thinking`'s literals. */
export const thinkingLevels = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;
export type Thinking = (typeof thinkingLevels)[number];

/** A stage row's default: take the default row's value. */
export const INHERIT = "inherit";
/** The default row's default: take the parent session's value. */
export const SESSION = "session";

/**
 * Agents outside the run contract that still take a configured model: a
 * row each in `/orca config`, after the stages. Never part of `stages`,
 * which is the run contract itself (the frozen options, model probes, the
 * stage-agent map).
 */
export const toolRows = ["doctor"] as const;
export type ToolRow = (typeof toolRows)[number];

/** The two settings keys of one stage or tool row. */
export function stageKeys(stage: Stage | ToolRow): {
  model: string;
  thinking: string;
} {
  return { model: `${stage}.model`, thinking: `${stage}.thinking` };
}
/** The two settings keys every stage inherits from. */
export const defaultKeys = {
  model: "default.model",
  thinking: "default.thinking",
} as const;

/**
 * Where the repository's orca settings live: beside `.orca/pi/`, under the
 * directory holding the bare repository's common dir, so every worktree of
 * the repository reads and writes the same file.
 */
export function configDirectory(repo: Repository): string {
  return path.join(repo.root, ".orca", "configs");
}

/** Every available model as the exact `provider/id` a run contract pins. */
export function availableModels(ctx: ExtensionContext): string[] {
  return [
    ...new Set(
      ctx.modelRegistry
        .getAvailable()
        .map((model) => `${model.provider}/${model.id}`),
    ),
  ];
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

const thinkingOptions: MenuOption[] = thinkingLevels.map((level) => ({
  value: level,
  label: level,
}));

/** The General tab's row: the repository's default worktree. */
export const defaultWorktreeKey = "worktree.default";
/** The default-worktree option standing for none set. */
export const NONE = "none";

/**
 * Where the default-worktree row reads and writes: the worktree layout it
 * offers names from, and a writer for `orca.defaultWorktree` (`null` clears
 * it) that refreshes the layout afterwards.
 */
export interface WorktreeSource {
  snapshot: WorktreeSnapshot;
  write: (name: string | null) => Promise<void>;
}

/**
 * The default worktree as a menu property. Its home is the repository's git
 * config, shared with `/worktree default`, so it is external to the menu's
 * settings file. `none` is offered only when the menu opens with none set,
 * so an existing default is replaced rather than cleared by a stray cycle.
 */
function defaultWorktreeProperty(source: WorktreeSource): MenuProperty {
  const current = source.snapshot.entries.find(
    (entry) => entry.path === source.snapshot.default,
  );
  const options: MenuOption[] = source.snapshot.entries.map((entry) => ({
    value: entry.name,
    label: entry.name,
    description: entry.branch ?? "detached",
  }));
  if (current === undefined)
    options.unshift({
      value: NONE,
      label: NONE,
      description: "no default worktree",
    });
  return {
    key: defaultWorktreeKey,
    label: "Default worktree",
    description: "new runs branch from its branch; also /worktree default",
    options,
    default: current?.name ?? NONE,
    external: {
      value: current?.name ?? NONE,
      write: (value) => source.write(value === NONE ? null : value),
    },
  };
}

/**
 * The `Orca config` menu. A General tab holding the default worktree, when
 * `worktree` is given, and a Models tab: a grid with a model and a thinking
 * cell for the default row and each stage. Built per call because the
 * registry decides the model option lists at open time. Stage cells default
 * to `inherit`; default cells default to `session`.
 */
export function configDefinition(
  ctx: ExtensionContext,
  repo: Repository,
  worktree?: WorktreeSource,
): MenuDefinition {
  const modelOptions: MenuOption[] = availableModels(ctx).map((model) => ({
    value: model,
    label: model,
  }));
  const cells = (
    label: string,
    keys: { model: string; thinking: string },
    fallback: MenuOption,
  ): MenuProperty[] => [
    {
      key: keys.model,
      label: `${label} model`,
      options: [fallback, ...modelOptions],
      default: fallback.value,
    },
    {
      key: keys.thinking,
      label: `${label} thinking`,
      options: [fallback, ...thinkingOptions],
      default: fallback.value,
    },
  ];
  const session: MenuOption = {
    value: SESSION,
    label: SESSION,
    description: "the session's current value",
  };
  const inherit: MenuOption = {
    value: INHERIT,
    label: INHERIT,
    description: "the default row's value",
  };
  const rows = [
    { label: "Default", keys: defaultKeys, fallback: session },
    ...[...stages, ...toolRows].map((stage) => ({
      label: capitalize(stage),
      keys: stageKeys(stage),
      fallback: inherit,
    })),
  ];
  const general = worktree ? [defaultWorktreeProperty(worktree)] : [];
  return {
    title: "Orca config",
    file: "orca",
    directory: configDirectory(repo),
    properties: [
      ...general,
      ...rows.flatMap((row) => cells(row.label, row.keys, row.fallback)),
    ],
    tabs: [
      ...(general.length
        ? [{ title: "General", keys: general.map((prop) => prop.key) }]
        : []),
      {
        title: "Models",
        columns: ["Model", "Thinking"],
        rows: rows.map((row) => ({
          label: row.label,
          keys: [row.keys.model, row.keys.thinking],
        })),
      },
    ],
  };
}

/**
 * The branch new runs start from: the default worktree's, or `null` when
 * none is set or it is detached, leaving the session's `HEAD`.
 */
export function defaultBase(
  snapshot: WorktreeSnapshot | undefined,
): string | null {
  return (
    snapshot?.entries.find((entry) => entry.path === snapshot.default)
      ?.branch ?? null
  );
}

/**
 * One stage's resolved choice. `null` means the session supplies nothing
 * usable: no model is selected, or its thinking level is one the run
 * contract does not accept.
 */
export interface StageModel {
  model: string | null;
  thinking: Thinking | null;
}
export type StageModels = Record<Stage, StageModel>;

export interface ResolvedModels {
  /** One choice per run stage: exactly the shape a run contract pins. */
  models: StageModels;
  /** One choice per tool row, kept apart so it never leaks into a run contract. */
  tools: Record<ToolRow, StageModel>;
  /** Rows whose stored value was no longer an option and so fell back. */
  fallbacks: string[];
}

/**
 * The per-stage defaults research, planning and the executors start from,
 * read fresh from the settings file. A stage row set to `inherit`, unset,
 * or holding a value that is no longer an option takes the default row; a
 * default row set to `session`, unset, or stale takes the parent session's
 * model and thinking level. Every row that held a value and lost it is
 * named in `fallbacks`, so the silent read stays visible in output.
 */
export function resolveModels(
  ctx: ExtensionContext,
  repo: Repository,
): ResolvedModels {
  const def = configDefinition(ctx, repo);
  const fallbacks: string[] = [];
  const read = (key: string): string => {
    const stored = storedSetting(ctx.cwd, def, key);
    const effective = getSetting(ctx.cwd, def, key);
    if (stored === undefined || stored === effective) return effective;
    // A model saved under a provider's old name is still that model.
    const renamed = canonicalModel(stored);
    if (
      renamed !== stored &&
      def.properties
        .find((property) => property.key === key)
        ?.options.some((option) => option.value === renamed)
    )
      return renamed;
    fallbacks.push(key);
    return effective;
  };
  const sessionThinking = ctx.thinkingLevel;
  const defaults: StageModel = {
    model: fromSession(
      read(defaultKeys.model),
      ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
    ),
    thinking: fromSession(
      read(defaultKeys.thinking),
      isThinking(sessionThinking) ? sessionThinking : null,
    ) as Thinking | null,
  };
  const row = (stage: Stage | ToolRow): StageModel => {
    const keys = stageKeys(stage);
    const model = read(keys.model);
    const thinking = read(keys.thinking);
    return {
      model: model === INHERIT ? defaults.model : model,
      thinking:
        thinking === INHERIT ? defaults.thinking : (thinking as Thinking),
    };
  };
  const models = Object.fromEntries(
    stages.map((stage): [Stage, StageModel] => [stage, row(stage)]),
  ) as StageModels;
  const tools = Object.fromEntries(
    toolRows.map((tool): [ToolRow, StageModel] => [tool, row(tool)]),
  ) as Record<ToolRow, StageModel>;
  return { models, tools, fallbacks };
}

function fromSession<T extends string>(
  value: string,
  session: T | null,
): T | null {
  return value === SESSION ? session : (value as T);
}

export function isThinking(value: unknown): value is Thinking {
  return (thinkingLevels as readonly unknown[]).includes(value);
}

/**
 * The resolved table as `/orca config` prints it: one line per stage and
 * tool row, then the rows that fell back, if any.
 */
export function renderModels(resolved: ResolvedModels): string {
  const rows: Array<[string, StageModel]> = [
    ...stages.map((stage): [string, StageModel] => [
      stage,
      resolved.models[stage],
    ]),
    ...toolRows.map((tool): [string, StageModel] => [
      tool,
      resolved.tools[tool],
    ]),
  ];
  const width = Math.max(...rows.map(([name]) => name.length));
  const lines = rows.map(([name, { model, thinking }]) => {
    return `${name.padEnd(width)}  ${model ?? "(no session model)"} · ${thinking ?? "(no session thinking)"}`;
  });
  if (resolved.fallbacks.length)
    lines.push(
      `Ignored stored values no longer offered: ${resolved.fallbacks.join(", ")}`,
    );
  return lines.join("\n");
}
