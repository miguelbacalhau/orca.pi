import * as fs from "node:fs";
import * as path from "node:path";
import type { PickItem } from "../../core/picker/api.ts";
import { defineStore } from "../../core/state/api.ts";
import type { Brief } from "./contracts.ts";
import { loadObjective, objectiveDir } from "./objective-store.ts";
import { phaseName, statusText } from "./status.ts";
import {
  type BrokenRecord,
  legacyLocks,
  loadManifest,
  loadPreparation,
  type Manifest,
  type Repository,
  type RunRecord,
  runEntries,
  runEntry,
} from "./store.ts";

/**
 * Which objective, run and preparation this session is working on. A pointer, not
 * a fact: everything it points at is durable under `.orca/pi/`, and the
 * pointer itself deliberately is not. It lives exactly as long as this
 * session instance, like the runs the instance executes, so `session_start`
 * clears it and every session replacement (`/worktree switch`, `/new`,
 * `/resume`, `/fork`, `/reload`) or quitting Pi loses it. `/orca open`
 * loads an objective again (and `session_start` loads the one whose
 * worktree is the session's cwd), `/orca list` selects a run again, and an
 * interview is redone with `/orca prepare`. A session
 * has one cwd and so one repository; `repository` guards against a
 * mismatch rather than keying a map.
 */
interface Selection {
  repository: string;
  /** The loaded objective's key. */
  objective: string | null;
  run: string | null;
  preparation: string | null;
}
export const selection = defineStore<Selection | undefined>(undefined);

function update(repo: Repository, patch: Partial<Selection>): void {
  const current = selection.get();
  const base =
    current?.repository === repo.commonDir
      ? current
      : {
          repository: repo.commonDir,
          objective: null,
          run: null,
          preparation: null,
        };
  selection.set({ ...base, ...patch });
}
/** Refuses an archived run and one whose records are broken. */
export function selectRun(repo: Repository, id: string | null): void {
  if (id) {
    const entry = runEntry(repo, id);
    if (entry.kind === "broken")
      throw new Error(`Run ${id} is unreadable: ${entry.reason}`);
    if (entry.archived) throw new Error("Run is archived");
  }
  update(repo, { run: id });
}
export function selectPreparation(repo: Repository, id: string | null): void {
  if (id) loadPreparation(repo, id);
  update(repo, { preparation: id });
}
/** Loads objective `key` into this session; refuses one whose records do not read. */
export function selectObjective(repo: Repository, key: string | null): void {
  if (key) loadObjective(repo, key);
  update(repo, { objective: key });
}
/** The loaded objective's key, while its records are still on disk. */
export function loadedObjective(repo: Repository): string | undefined {
  const key = selected(repo)?.objective;
  if (!key) return undefined;
  try {
    return fs.existsSync(path.join(objectiveDir(repo, key), "objective.json"))
      ? key
      : undefined;
  } catch {
    return undefined;
  }
}
/**
 * The loaded objective's key, when it is `key`: a conversation tool names
 * the objective it means, so one loaded since never takes its writes.
 */
export function requireObjective(repo: Repository, key: string): string {
  const loaded = loadedObjective(repo);
  if (loaded !== key)
    throw new Error(
      loaded
        ? `Objective ${key} is not the one loaded in this session (${loaded}); refresh with orca_context`
        : `Objective ${key} is not loaded in this session; load it with /orca open`,
    );
  return loaded;
}
export function clearSelection(): void {
  selection.set(undefined);
}
function selected(repo: Repository): Selection | undefined {
  const current = selection.get();
  return current?.repository === repo.commonDir ? current : undefined;
}
/**
 * The selected run, when it can be acted on. A missing, archived, or broken
 * target is no active run; the pointer is kept, so `selectedRunProblem`
 * can still say what is wrong with it.
 */
export function activeRun(repo: Repository): Manifest | undefined {
  const id = selected(repo)?.run;
  if (!id) return undefined;
  try {
    const entry = runEntry(repo, id);
    return entry.kind === "run" && !entry.archived ? entry.manifest : undefined;
  } catch {
    return undefined;
  }
}
/** Why the selected run cannot be loaded, when one is selected and it cannot. */
export function selectedRunProblem(repo: Repository): string | undefined {
  const id = selected(repo)?.run;
  if (!id) return undefined;
  try {
    loadManifest(repo, id);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
export function currentPreparation(repo: Repository): Brief | undefined {
  const id = selected(repo)?.preparation;
  return id ? loadPreparation(repo, id) : undefined;
}
export function requirePreparation(repo: Repository, id: string): Brief {
  const preparation = currentPreparation(repo);
  if (!preparation || preparation.id !== id)
    throw new Error(
      "Preparation is not selected in this session; start again with /orca prepare <description>",
    );
  return preparation;
}
/** The picker value of a broken row: its key behind this prefix. */
export const BROKEN = "broken:";
/** The picker value of the row that takes over locks older builds left. */
export const LEGACY = "legacy-locks";
function isRun(entry: RunRecord | BrokenRecord): entry is RunRecord {
  return entry.kind === "run";
}
/** A broken row's picker description: the reason, and why it cannot be dismissed. */
export function brokenDescription(entry: BrokenRecord): string {
  const reason = entry.reason.split("\n")[0];
  return entry.owned ? `${reason} · owned; not dismissable` : reason;
}
/**
 * The runs to pick from: attention first, then the newest, and every broken
 * entry last as a `✕` row whose value is `broken:<key>`. With `legacy`,
 * which only `/orca list` asks for since it scans every lock location, one
 * more `✕` row offers to take over the locks older builds left.
 */
export function runChoices(
  repo: Repository,
  activeId?: string,
  options: { legacy?: boolean } = {},
): PickItem[] {
  const entries = runEntries(repo);
  const runs = entries.filter(isRun).filter((run) => !run.archived);
  const attention = (run: RunRecord) =>
    ["awaiting-resolution", "interrupted", "owned-or-uncertain"].includes(
      run.state.status,
    ) ||
    (run.state.outcome as { status?: string } | undefined)?.status === "blocked"
      ? 0
      : 1;
  runs.sort(
    (a, b) =>
      attention(a) - attention(b) ||
      (b.state.latest.at(-1)?.at ?? b.manifest.createdAt).localeCompare(
        a.state.latest.at(-1)?.at ?? a.manifest.createdAt,
      ) ||
      a.manifest.id.localeCompare(b.manifest.id),
  );
  const broken = entries
    .filter((entry): entry is BrokenRecord => entry.kind === "broken")
    .sort((a, b) => a.key.localeCompare(b.key));
  return [
    ...runs.map(({ manifest, state }) => ({
      value: manifest.id,
      label: `${manifest.id === activeId ? "● " : ""}${manifest.brief.content.title}${runs.filter((run) => run.manifest.brief.content.title === manifest.brief.content.title).length > 1 ? ` [${manifest.id.slice(-8)}]` : ""}`,
      description: `${statusText(state)} · ${phaseName(state.phase)}`,
    })),
    ...broken.map((entry) => ({
      value: `${BROKEN}${entry.key}`,
      label: `✕ ${entry.title}`,
      description: brokenDescription(entry),
    })),
    ...legacyChoice(repo, options.legacy === true),
  ];
}
function legacyChoice(repo: Repository, scan: boolean): PickItem[] {
  const count = scan ? legacyLocks(repo).length : 0;
  if (count === 0) return [];
  return [
    {
      value: LEGACY,
      label: `✕ ${count} lock${count === 1 ? "" : "s"} left by an older Orca build`,
      description: "review and take them over",
    },
  ];
}
