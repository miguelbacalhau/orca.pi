import * as fs from "node:fs";
import * as path from "node:path";
import type { PickItem } from "../../core/picker/api.ts";
import { defineStore } from "../../core/state/api.ts";
import { loadObjective, objectiveDir } from "./objective-store.ts";
import { phaseName, statusText } from "./status.ts";
import {
  type BrokenRecord,
  type Manifest,
  type Repository,
  type RunRecord,
  runEntries,
  runEntry,
} from "./store.ts";

/**
 * Which objective this session works on, or which legacy run it reads. A
 * pointer, not a fact: everything it points at is durable under
 * `.orca/pi/`, and the pointer itself deliberately is not. It lives exactly
 * as long as this session instance, like the executors the instance runs,
 * so `session_start` clears it and every session replacement
 * (`/worktree switch`, `/new`, `/resume`, `/fork`, `/reload`) or quitting
 * Pi loses it. `/orca open` loads an objective again (and `session_start`
 * loads the one whose worktree is the session's cwd), or opens a legacy run
 * read-only. A session has one cwd and so one repository; `repository`
 * guards against a mismatch rather than keying a map.
 */
interface Selection {
  repository: string;
  /** The loaded objective's key. */
  objective: string | null;
  /** The legacy run opened for reading, launched before objectives. */
  run: string | null;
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
        };
  selection.set({ ...base, ...patch });
}
/** Opens legacy run `id` for reading; refuses an archived run and one whose records are broken. */
export function selectRun(repo: Repository, id: string | null): void {
  if (id) {
    const entry = runEntry(repo, id);
    if (entry.kind === "broken")
      throw new Error(`Run ${id} is unreadable: ${entry.reason}`);
    if (entry.archived) throw new Error("Run is archived");
  }
  update(repo, { run: id });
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
 * The legacy run opened for reading, while it can be read. A missing,
 * archived, or broken target is no run.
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
/** A broken row's description: the reason, and how to drop it. */
export function brokenDescription(entry: BrokenRecord): string {
  return `${entry.reason.split("\n")[0]} · remove .orca/pi/runs/${entry.key} to drop it`;
}
function isRun(entry: RunRecord | BrokenRecord): entry is RunRecord {
  return entry.kind === "run";
}
/**
 * The legacy runs the `o` view lists, each row's value its run id:
 * attention first, then the newest, and every broken entry last as a `✕`
 * row whose value is its key.
 */
export function runChoices(repo: Repository, activeId?: string): PickItem[] {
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
      value: entry.key,
      label: `✕ ${entry.title}`,
      description: brokenDescription(entry),
    })),
  ];
}
