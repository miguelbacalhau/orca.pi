import * as fs from "node:fs";
import * as path from "node:path";
import { defineStore } from "../../core/state/api.ts";
import { objectiveDir, readableRecords } from "./objective-store.ts";
import type { Repository } from "./store.ts";

interface Selection {
  repository: string;
  /** The loaded objective's key. */
  objective: string | null;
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
        };
  selection.set({ ...base, ...patch });
}
/**
 * Loads objective `key` into this session. Refuses one whose records do not
 * all read (`readableRecords`), leaving the selection as it was.
 */
export function selectObjective(repo: Repository, key: string | null): void {
  if (key) readableRecords(repo, key);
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
        ? `Objective ${key} is not the one loaded in this session (${loaded}); refresh with obj_context`
        : `Objective ${key} is not loaded in this session; the user works on it in its own, with /obj open`,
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
