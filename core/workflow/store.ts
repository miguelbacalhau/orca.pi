/**
 * The on-disk record of workflow runs: `<parentCwd>/.pi/workflows/<id>.jsonl`
 * holds a run's journal and `<id>.json` its sidecar. Ids, reservation, and
 * the atomic sidecar write follow `core/subagents`'s store byte for byte, so
 * a viewer over this directory is the subagents viewer over another path.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { durableAppend, durableDirectory } from "../execution/api.ts";
import type { JournalEvent, WorkflowMetadata } from "./types.ts";

/** The project-local directory holding every run's journal and sidecar. */
export function workflowsDir(parentCwd: string): string {
  return path.join(parentCwd, ".pi", "workflows");
}

function sanitizeName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned === "" ? "workflow" : cleaned;
}

function timestampSlug(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

/** How many random suffixes an allocation tries before giving up. */
const ID_ALLOCATION_ATTEMPTS = 8;

/** Atomically claim `file` by creating it empty; false when it already exists. */
function reserveFile(file: string): boolean {
  try {
    fs.closeSync(fs.openSync(file, "wx"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Allocate the id and the paired file paths for one run, reserving the
 * journal so the id is taken the moment it is handed out. Concurrent
 * same-name, same-second runs therefore cannot share files.
 */
export function createRunPaths(
  dir: string,
  name: string,
  now?: Date,
): { id: string; journalFile: string; metadataFile: string } {
  durableDirectory(dir);
  const prefix = `${timestampSlug(now ?? new Date())}-${sanitizeName(name)}`;

  for (let attempt = 0; attempt < ID_ALLOCATION_ATTEMPTS; attempt++) {
    const id = `${prefix}-${randomBytes(3).toString("hex")}`;
    const journalFile = path.join(dir, `${id}.jsonl`);
    const metadataFile = path.join(dir, `${id}.json`);
    if (fs.existsSync(metadataFile)) continue;
    if (reserveFile(journalFile)) return { id, journalFile, metadataFile };
  }

  throw new Error(
    `could not allocate a free workflow id for "${name}" in ${dir} after ${ID_ALLOCATION_ATTEMPTS} attempts`,
  );
}

let tempFileCounter = 0;

/**
 * Write a sidecar whole via a same-directory temp file plus rename, so a
 * reader polling the directory sees either the previous sidecar or the new
 * one, never a truncated one.
 */
export function writeMetadata(file: string, meta: WorkflowMetadata): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Not a `*.json` name, so a concurrent listRuns never picks it up.
  const tempFile = `${file}.${process.pid}.${tempFileCounter++}.tmp`;
  try {
    fs.writeFileSync(tempFile, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    fs.renameSync(tempFile, file);
  } catch (error) {
    fs.rmSync(tempFile, { force: true });
    throw error;
  }
}

/** Appends one event to the journal as a single JSON line. */
export function appendJournal(file: string, event: JournalEvent): void {
  durableAppend(file, event);
}

/** Every event in a journal, in order; a malformed line is skipped. */
export function readJournal(file: string): JournalEvent[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const events: JournalEvent[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      events.push(JSON.parse(line) as JournalEvent);
    } catch {
      // a partial last line while the run is writing, or a corrupt one: skip
    }
  }
  return events;
}

/** All readable sidecars in `dir`, newest first; unparseable ones are skipped. */
export function listRuns(dir: string): WorkflowMetadata[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return []; // nothing has ever run here
  }

  const runs: WorkflowMetadata[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(path.join(dir, entry), "utf8"),
      );
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        continue;
      }
      runs.push(parsed as WorkflowMetadata);
    } catch {
      // unreadable or malformed sidecar: skip it, never throw
    }
  }

  runs.sort((a, b) =>
    String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")),
  );
  return runs;
}
