import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PickItem } from "../../core/picker/api.ts";
import {
  archived,
  loadManifest,
  loadPreparation,
  type Manifest,
  manifests,
  preparationLaunch,
  type Repository,
  view,
} from "./store.ts";

type Target = { repository: string; id: string | null; at: string };
const selectionType = "orca:active-run";
const preparationType = "orca:preparation";
function target(ctx: ExtensionContext, type: string): Target | undefined {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast(
      (entry) =>
        (entry.type === "custom" || entry.type === "custom_message") &&
        entry.customType === type,
    );
  if (entry?.type !== "custom" && entry?.type !== "custom_message")
    return undefined;
  const data = (entry.type === "custom" ? entry.data : entry.details) as
    | Target
    | undefined;
  return data &&
    typeof data.repository === "string" &&
    (typeof data.id === "string" || data.id === null) &&
    typeof data.at === "string"
    ? data
    : undefined;
}
function persist(
  pi: ExtensionAPI,
  repo: Repository,
  type: string,
  id: string | null,
): void {
  pi.appendEntry(type, {
    repository: repo.commonDir,
    id,
    at: new Date().toISOString(),
  });
}
export function selectRun(
  pi: ExtensionAPI,
  repo: Repository,
  id: string | null,
): void {
  if (id && archived(loadManifest(repo, id)))
    throw new Error("Run is archived");
  persist(pi, repo, selectionType, id);
}
/** A replacement context can persist messages without using the outgoing extension's stale API. */
export function runSelectionMessage(repo: Repository, id: string) {
  if (archived(loadManifest(repo, id))) throw new Error("Run is archived");
  return {
    customType: selectionType,
    content: `Active Orca run: ${id}. Selection does not authorize execution.`,
    display: false,
    details: { repository: repo.commonDir, id, at: new Date().toISOString() },
  };
}
export function selectPreparation(
  pi: ExtensionAPI,
  repo: Repository,
  id: string | null,
): void {
  if (id) loadPreparation(repo, id);
  persist(pi, repo, preparationType, id);
}
export function activeRun(
  ctx: ExtensionContext,
  repo: Repository,
): Manifest | undefined {
  const saved = target(ctx, selectionType);
  if (!saved?.id || saved.repository !== repo.commonDir) return undefined;
  // Missing or archived targets never remain actionable. Corruption still fails closed.
  const manifest = manifests(repo).find((run) => run.id === saved.id);
  return manifest && !archived(manifest)
    ? loadManifest(repo, manifest.id)
    : undefined;
}
export function currentPreparation(ctx: ExtensionContext, repo: Repository) {
  const saved = target(ctx, preparationType);
  if (!saved?.id || saved.repository !== repo.commonDir) return undefined;
  return loadPreparation(repo, saved.id);
}
export function requirePreparation(
  ctx: ExtensionContext,
  repo: Repository,
  id: string,
) {
  const preparation = currentPreparation(ctx, repo);
  if (!preparation || preparation.id !== id)
    throw new Error(
      "Preparation is not the current conversation target; use /orca new <description>",
    );
  return preparation;
}
export function restoreTargets(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  repo: Repository,
) {
  const preparation = currentPreparation(ctx, repo);
  const launched = preparation && preparationLaunch(repo, preparation.id);
  const selected = target(ctx, selectionType);
  // Repair an interruption between the launch commit and session activation.
  if (launched) {
    if ((!selected || selected.at <= launched.createdAt) && !archived(launched))
      selectRun(pi, repo, launched.id);
    selectPreparation(pi, repo, null);
  }
  const active = activeRun(ctx, repo);
  if (selected?.id && !active) selectRun(pi, repo, null);
  return { active, preparation: launched ? undefined : preparation };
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
const phaseLabels: Record<string, string> = {
  Preflight: "preflight",
  Specification: "spec",
  Planning: "plan",
  Implementation: "build",
  Verification: "verify",
};
const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
/** The footer's short indicator for the run this session is executing. */
export function runIndicator(
  state: ReturnType<typeof view>,
  frame: number,
): string {
  if (state.resolutions.length) return "! orca needs you";
  if (state.cancellation === "cancelling" || state.cancellation === "requested")
    return "✕ orca cancelling";
  const label = phaseLabels[state.phase] ?? state.phase.toLowerCase();
  const progress =
    state.phase === "Implementation" && state.items.length
      ? ` ${state.items.filter((item) => item.stage === "succeeded").length}/${state.items.length}`
      : "";
  return `${spinner[frame % spinner.length]} orca ${label}${progress}`;
}
