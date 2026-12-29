import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type MenuChoices,
  type MenuDefinition,
  type MenuOption,
  type MenuProperty,
  storedSettings,
} from "../../core/menu/api.ts";
import {
  DEFAULT_HARNESS,
  type Harness,
  harnesses,
  isHarness,
} from "../../core/subagents/api.ts";
import type { WorktreeSnapshot } from "../../core/worktree/api.ts";
import {
  type Cell,
  type CellChoices,
  DEFAULT_ROW,
  defaultKeys,
  HARNESS_DEFAULT,
  harnessChoices,
  harnessModels,
  INHERIT,
  modelChoices,
  type RowChoice,
  type RowKeys,
  resolveRow,
  rowKeys,
  SESSION,
  SETTINGS_FILE,
  settingsDirectory,
  thinkingChoices,
} from "../../session/agents/api.ts";
import { type Stage, type StageConfig, stages } from "./contracts.ts";
import type { Repository } from "./store.ts";

export {
  defaultKeys,
  HARNESS_DEFAULT,
  INHERIT,
  isThinking,
  SESSION,
  type Thinking,
  thinkingLevels,
} from "../../session/agents/api.ts";

/**
 * Agents outside the run contract that still take a configured row: one
 * each in `/orca config`, after the stages. Never part of `stages`, which
 * is the run contract itself (the frozen options, the preflight, the
 * stage-agent map).
 */
export const toolRows = ["setup", "spike", "health"] as const;
export type ToolRow = (typeof toolRows)[number];

/** The three settings keys of one stage or tool row. */
export function stageKeys(stage: Stage | ToolRow): RowKeys {
  return rowKeys(stage);
}

const CELLS: readonly Cell[] = ["harness", "model", "thinking"];

/**
 * Where the repository's orca settings live: beside `.orca/pi/`, under the
 * directory holding the bare repository's common dir, so every worktree of
 * the repository reads and writes the same file.
 */
export function configDirectory(repo: Repository): string {
  return settingsDirectory(repo.root);
}

/** Every model a row on `harness` may pin: pi's as the exact `provider/id`. */
export function availableModels(
  ctx: ExtensionContext,
  harness: Harness = DEFAULT_HARNESS,
): string[] {
  return harnessModels(ctx, harness);
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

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
 * config, shared with `/git worktree default`, so it is external to the menu's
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
    description: "new runs branch from its branch; also /git worktree default",
    options,
    default: current?.name ?? NONE,
    external: {
      value: current?.name ?? NONE,
      write: (value) => source.write(value === NONE ? null : value),
    },
  };
}

/** How many objectives may run the repository's checks at once. */
export const checksAtOnceKey = "checks.atOnce";
const AT_ONCE = ["1", "2", "3", "4"];
const checksAtOnceProperty: MenuProperty = {
  key: checksAtOnceKey,
  label: "Checks at once",
  description: "how many objectives may run the repository's checks together",
  options: AT_ONCE.map((value) => ({ value, label: value })),
  default: AT_ONCE[0],
};
/** That number as it is set now; one while it cannot be read. */
export function checksAtOnce(repo: Repository): number {
  try {
    const stored = storedSettings(repo.root, {
      file: SETTINGS_FILE,
      directory: configDirectory(repo),
    })[checksAtOnceKey];
    return Number(AT_ONCE.includes(stored) ? stored : AT_ONCE[0]);
  } catch {
    return 1;
  }
}

const descriptions: Readonly<Record<string, string>> = {
  [INHERIT]: "the default row's value",
  [SESSION]: "the session's current value",
  [HARNESS_DEFAULT]: "the harness's own default model",
};
function menuChoices(choices: CellChoices): MenuChoices {
  return {
    options: choices.options.map((value): MenuOption => {
      const description = descriptions[value];
      return { value, label: value, ...(description ? { description } : {}) };
    }),
    default: choices.default,
  };
}
/** Every option any of `variants` offers, once each, with the first's default. */
function union(variants: CellChoices[]): MenuChoices {
  return menuChoices({
    options: [...new Set(variants.flatMap((variant) => variant.options))],
    default: variants[0].default,
  });
}

/**
 * The `Orca config` menu. A General tab holding the default worktree, when
 * `worktree` is given, and how many checks run at once; and a Models tab: a
 * grid with a harness, a model and a thinking cell for the default row and each stage. Built per call
 * because the registries decide the option lists at open time: the harness
 * cells offer the registered adapters and nothing else, and a row's model
 * and thinking cells offer what its harness cell resolves to (the default
 * row's, when it inherits). Stage cells default to `inherit`; the default
 * row is pi on the session's model and thinking level.
 */
export function configDefinition(
  ctx: ExtensionContext,
  repo: Repository,
  worktree?: WorktreeSource,
): MenuDefinition {
  const cells = (
    label: string,
    keys: RowKeys,
    inherits: boolean,
  ): MenuProperty[] => {
    const harnessOf = (value: (key: string) => string): Harness => {
      const own = value(keys.harness);
      const cell = own === INHERIT ? value(defaultKeys.harness) : own;
      return isHarness(cell) ? cell : DEFAULT_HARNESS;
    };
    return [
      {
        key: keys.harness,
        label: `${label} harness`,
        ...menuChoices(harnessChoices(inherits)),
      },
      {
        key: keys.model,
        label: `${label} model`,
        ...union(harnesses.map((h) => modelChoices(ctx, h, inherits))),
        dynamic: (value) =>
          menuChoices(modelChoices(ctx, harnessOf(value), inherits)),
      },
      {
        key: keys.thinking,
        label: `${label} thinking`,
        ...union(harnesses.map((h) => thinkingChoices(h, inherits))),
        dynamic: (value) =>
          menuChoices(thinkingChoices(harnessOf(value), inherits)),
      },
    ];
  };
  const rows = [
    { label: "Default", keys: defaultKeys, inherits: false },
    ...[...stages, ...toolRows].map((stage) => ({
      label: capitalize(stage),
      keys: stageKeys(stage),
      inherits: true,
    })),
  ];
  const general = [
    ...(worktree ? [defaultWorktreeProperty(worktree)] : []),
    checksAtOnceProperty,
  ];
  return {
    title: "Orca config",
    file: SETTINGS_FILE,
    directory: configDirectory(repo),
    properties: [
      ...general,
      ...rows.flatMap((row) => cells(row.label, row.keys, row.inherits)),
    ],
    tabs: [
      { title: "General", keys: general.map((prop) => prop.key) },
      {
        title: "Models",
        columns: ["Harness", "Model", "Thinking"],
        rows: rows.map((row) => ({
          label: row.label,
          keys: [row.keys.harness, row.keys.model, row.keys.thinking],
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
 * One row's resolved choice. A `null` model or thinking level means nothing
 * supplies one: no session model is selected, the session's thinking level
 * is one a run contract does not accept, or the row's harness names no
 * default model.
 */
export type StageChoice = RowChoice;
export type StageChoices = Record<Stage, StageChoice>;

export interface ResolvedModels {
  /** The default row itself, which every other row inherits from. */
  defaults: StageChoice;
  /** One choice per run stage. */
  models: StageChoices;
  /** One choice per tool row, kept apart so it never leaks into a run contract. */
  tools: Record<ToolRow, StageChoice>;
  /** The harness each row is configured on, which decides what it may pin. */
  harnesses: Record<ConfigRow, Harness>;
  /** Keys whose stored value is not offered and so fell back. */
  fallbacks: string[];
  /**
   * The cells of each row that hold what stands in for such a value, its own
   * or the one it inherits: not what the repository chose.
   */
  ignored: Record<Stage | ToolRow, Cell[]>;
  /** The cells of each row that it does not take from the default row. */
  own: Record<Stage | ToolRow, Cell[]>;
}

/**
 * The rows research, planning and the executors start from, read fresh
 * from the settings file through the session layer's `resolveRow`, which
 * the commit and pull request drafters share for the default row. Each
 * row's harness resolves first. A stage row set to `inherit`, unset, or
 * holding a value its harness does not offer takes the default row; a
 * default row set to `session`, unset, or stale takes the parent session's
 * model and thinking level. Settings written before rows had a harness
 * hold no harness key, which reads as pi on the default row and `inherit`
 * elsewhere. Every key that held a value and lost it is named in
 * `fallbacks`, so the silent read stays visible in output.
 */
export function resolveModels(
  ctx: ExtensionContext,
  repo: Repository,
): ResolvedModels {
  const stored = storedSettings(ctx.cwd, {
    file: SETTINGS_FILE,
    directory: configDirectory(repo),
  });
  const defaults = resolveRow(ctx, stored, DEFAULT_ROW);
  const fallbacks = [...defaults.fallbacks];
  const on: Partial<Record<ConfigRow, Harness>> = {
    [DEFAULT_ROW]: defaults.configured.harness,
  };
  const ignored: Partial<ResolvedModels["ignored"]> = {};
  const own: Partial<ResolvedModels["own"]> = {};
  const row = (stage: Stage | ToolRow): StageChoice => {
    const resolved = resolveRow(ctx, stored, stage, defaults.configured);
    const keys = rowKeys(stage);
    const above = rowKeys(DEFAULT_ROW);
    const unset = (cell: Cell) =>
      [undefined, INHERIT].includes(stored[keys[cell]]);
    own[stage] = CELLS.filter(
      (cell) => !unset(cell) && !resolved.fallbacks.includes(keys[cell]),
    );
    ignored[stage] = CELLS.filter(
      (cell) =>
        resolved.fallbacks.includes(keys[cell]) ||
        (defaults.fallbacks.includes(above[cell]) &&
          unset(cell) &&
          // A model is inherited on the default row's harness only.
          (cell !== "model" ||
            resolved.configured.harness === defaults.configured.harness)),
    );
    on[stage] = resolved.configured.harness;
    fallbacks.push(...resolved.fallbacks);
    return resolved.choice;
  };
  const models = Object.fromEntries(
    stages.map((stage): [Stage, StageChoice] => [stage, row(stage)]),
  ) as StageChoices;
  const tools = Object.fromEntries(
    toolRows.map((tool): [ToolRow, StageChoice] => [tool, row(tool)]),
  ) as Record<ToolRow, StageChoice>;
  return {
    defaults: defaults.choice,
    models,
    tools,
    harnesses: on as Record<ConfigRow, Harness>,
    fallbacks,
    ignored: ignored as ResolvedModels["ignored"],
    own: own as ResolvedModels["own"],
  };
}

/** A row `/orca config` can name: the default row, a stage or a tool. */
export type ConfigRow = Stage | ToolRow | typeof DEFAULT_ROW;

/**
 * The model and thinking values every one of `rows` accepts, each row
 * judged on `harness` when one is given and on the harness it is stored on
 * otherwise: what an edit of all of them at once can set. With `repo`
 * unknown, or its settings unreadable, each row counts as on pi.
 */
export function rowChoices(
  ctx: ExtensionContext,
  repo: Repository | undefined,
  rows: readonly ConfigRow[],
  harness?: Harness,
): { models: string[]; thinking: string[] } {
  let resolved: ResolvedModels | undefined;
  if (harness === undefined && repo !== undefined)
    try {
      resolved = resolveModels(ctx, repo);
    } catch {
      // Completion only: an unreadable file is the command's to report.
    }
  const common = (lists: string[][]): string[] =>
    (lists[0] ?? []).filter((value) =>
      lists.every((list) => list.includes(value)),
    );
  const per = rows.map((row) => {
    const on =
      harness ?? (resolved ? resolved.harnesses[row] : DEFAULT_HARNESS);
    const inherits = row !== DEFAULT_ROW;
    return {
      models: modelChoices(ctx, on, inherits).options,
      thinking: thinkingChoices(on, inherits).options,
    };
  });
  return {
    models: common(per.map((row) => row.models)),
    thinking: common(per.map((row) => row.thinking)),
  };
}

/**
 * `choice` as an attempt freezes it: all three fields concrete. A row with
 * no model or thinking level to run on cannot start an attempt.
 */
export function concreteChoice(row: string, choice: StageChoice): StageConfig {
  const { harness, model, thinking } = choice;
  if (model === null || thinking === null)
    throw new Error(
      `No ${row} ${model === null ? "model" : "thinking level"} on ${harness}: choose one with /orca config`,
    );
  return { harness, model, thinking };
}

/**
 * The resolved table as `/orca config` prints it: one line per stage and
 * tool row, then the keys that fell back, if any.
 */
export function renderModels(resolved: ResolvedModels): string {
  const rows: Array<[string, StageChoice]> = [
    ...stages.map((stage): [string, StageChoice] => [
      stage,
      resolved.models[stage],
    ]),
    ...toolRows.map((tool): [string, StageChoice] => [
      tool,
      resolved.tools[tool],
    ]),
  ];
  const width = Math.max(...rows.map(([name]) => name.length));
  const lines = rows.map(([name, { harness, model, thinking }]) => {
    const none = harness === "pi" ? "session" : "default";
    return `${name.padEnd(width)}  ${harness} · ${model ?? `(no ${none} model)`} · ${thinking ?? "(no session thinking)"}`;
  });
  if (resolved.fallbacks.length)
    lines.push(
      `Ignored stored values no longer offered: ${resolved.fallbacks.join(", ")}`,
    );
  return lines.join("\n");
}
