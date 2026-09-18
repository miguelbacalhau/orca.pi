import * as fs from "node:fs";
import * as path from "node:path";
import type {
  WorktreeEntry,
  WorktreeSnapshot,
} from "../../core/worktree/api.ts";
import { events, type Manifest } from "./store.ts";

/** The retained base is the run's shared workspace; item worktrees belong to individual agents. */
export function runWorktree(
  manifest: Manifest,
  snapshot: WorktreeSnapshot,
): WorktreeEntry | undefined {
  if (fs.realpathSync(snapshot.commonDir) !== manifest.repository)
    throw new Error("Run worktree belongs to another repository");
  const recorded = events(manifest.directory).findLast(
    (entry) =>
      entry.type === "retained-worktree" &&
      (entry.data as { key: string }).key === "base",
  )?.data as { cwd: string; commit: string; branch: string | null } | undefined;
  // Launch/startup failures can precede worktree creation. They remain selectable for recovery.
  if (!recorded) return undefined;
  if (recorded.commit !== manifest.baseCommit || recorded.branch !== null)
    throw new Error("Run base worktree identity changed");
  const entry = snapshot.entries.find(
    (entry) => path.resolve(entry.path) === path.resolve(recorded.cwd),
  );
  if (!entry || !fs.existsSync(entry.path))
    throw new Error(`Run worktree is missing or unregistered: ${recorded.cwd}`);
  if (entry.branch !== undefined || entry.head !== recorded.commit)
    throw new Error(
      `Run base worktree branch or commit changed: ${recorded.cwd}`,
    );
  return entry;
}
