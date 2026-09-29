import type { PickItem } from "../../core/picker/api.ts";
import { defineStore } from "../../core/state/api.ts";
import type { Brief } from "./contracts.ts";
import {
  archived,
  loadManifest,
  loadPreparation,
  type Manifest,
  manifests,
  type Repository,
  view,
} from "./store.ts";

/**
 * Which run and which preparation this session is working on. A pointer, not
 * a fact: everything it points at is durable under `.orca/pi/`, and the
 * pointer itself deliberately is not. It lives exactly as long as this
 * session instance, like the runs the instance executes, so `session_start`
 * clears it and every session replacement (`/worktree switch`, `/new`,
 * `/resume`, `/fork`, `/reload`) or quitting Pi loses it. `/orca list`
 * selects a run again; an interview is redone with `/orca new`. A session
 * has one cwd and so one repository; `repository` guards against a
 * mismatch rather than keying a map.
 */
interface Selection {
  repository: string;
  run: string | null;
  preparation: string | null;
}
export const selection = defineStore<Selection | undefined>(undefined);

function update(repo: Repository, patch: Partial<Selection>): void {
  const current = selection.get();
  const base =
    current?.repository === repo.commonDir
      ? current
      : { repository: repo.commonDir, run: null, preparation: null };
  selection.set({ ...base, ...patch });
}
export function selectRun(repo: Repository, id: string | null): void {
  if (id && archived(loadManifest(repo, id)))
    throw new Error("Run is archived");
  update(repo, { run: id });
}
export function selectPreparation(repo: Repository, id: string | null): void {
  if (id) loadPreparation(repo, id);
  update(repo, { preparation: id });
}
export function clearSelection(): void {
  selection.set(undefined);
}
function selected(repo: Repository): Selection | undefined {
  const current = selection.get();
  return current?.repository === repo.commonDir ? current : undefined;
}
export function activeRun(repo: Repository): Manifest | undefined {
  const id = selected(repo)?.run;
  if (!id) return undefined;
  // Missing or archived targets never remain actionable. Corruption still fails closed.
  const manifest = manifests(repo).find((run) => run.id === id);
  return manifest && !archived(manifest)
    ? loadManifest(repo, manifest.id)
    : undefined;
}
export function currentPreparation(repo: Repository): Brief | undefined {
  const id = selected(repo)?.preparation;
  return id ? loadPreparation(repo, id) : undefined;
}
export function requirePreparation(repo: Repository, id: string): Brief {
  const preparation = currentPreparation(repo);
  if (!preparation || preparation.id !== id)
    throw new Error(
      "Preparation is not selected in this session; start again with /orca new <description>",
    );
  return preparation;
}
export function runChoices(repo: Repository, activeId?: string): PickItem[] {
  const runs = manifests(repo)
    .filter((run) => !archived(run))
    .map((manifest) => ({ manifest, state: view(manifest) }));
  const attention = (run: (typeof runs)[number]) =>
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
  return runs.map(({ manifest, state }) => ({
    value: manifest.id,
    label: `${manifest.id === activeId ? "● " : ""}${manifest.brief.content.title}${runs.filter((run) => run.manifest.brief.content.title === manifest.brief.content.title).length > 1 ? ` [${manifest.id.slice(-8)}]` : ""}`,
    description: `${(state.outcome as { status?: string } | undefined)?.status ?? state.status} · ${state.phase}`,
  }));
}
