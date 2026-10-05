import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMetadata } from "./types.ts";

/** The project-local directory holding every spawn's output file and sidecar. */
export function subagentsDir(parentCwd: string): string {
  return path.join(parentCwd, ".pi", "subagents");
}

function sanitizeName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned === "" ? "agent" : cleaned;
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

/**
 * Atomically claim `file` by creating it empty; false when it already exists.
 * The exclusive-create flag makes the claim a single filesystem operation, so
 * two processes racing on the same candidate id cannot both win.
 */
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
 * Allocate the id and the paired file paths for one spawn, reserving the
 * output file so the id is taken the moment it is handed out. Concurrent
 * same-name, same-second spawns therefore cannot share files: a loser of the
 * race simply draws another random suffix.
 */
export function createAgentPaths(
  dir: string,
  name: string,
  now?: Date,
): { id: string; outputFile: string; metadataFile: string } {
  fs.mkdirSync(dir, { recursive: true });
  const prefix = `${timestampSlug(now ?? new Date())}-${sanitizeName(name)}`;

  for (let attempt = 0; attempt < ID_ALLOCATION_ATTEMPTS; attempt++) {
    const id = `${prefix}-${randomBytes(3).toString("hex")}`;
    const outputFile = path.join(dir, `${id}.txt`);
    const metadataFile = path.join(dir, `${id}.json`);
    if (fs.existsSync(metadataFile)) continue;
    if (reserveFile(outputFile)) return { id, outputFile, metadataFile };
  }

  throw new Error(
    `could not allocate a free subagent id for "${name}" in ${dir} after ${ID_ALLOCATION_ATTEMPTS} attempts`,
  );
}

let tempFileCounter = 0;

/**
 * Write a sidecar whole, creating the subagents directory on first use. The
 * replacement lands via a same-directory temp file plus rename, so a reader
 * polling the directory sees either the previous sidecar or the new one, never
 * a truncated one.
 */
export function writeMetadata(file: string, meta: AgentMetadata): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Not a `*.json` name, so a concurrent listAgents never picks it up.
  const tempFile = `${file}.${process.pid}.${tempFileCounter++}.tmp`;
  try {
    fs.writeFileSync(tempFile, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    fs.renameSync(tempFile, file);
  } catch (error) {
    fs.rmSync(tempFile, { force: true });
    throw error;
  }
}

const statuses: readonly unknown[] = [
  "running",
  "completed",
  "failed",
  "aborted",
] satisfies AgentMetadata["status"][];

/**
 * Whether a parsed sidecar has every field a reader relies on, each of its
 * type: a sidecar is a file anyone can edit, and one bad file must not take
 * down whatever lists the agents.
 */
function isAgentMetadata(value: unknown): value is AgentMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const meta = value as Record<string, unknown>;
  const string = (key: string) => typeof meta[key] === "string";
  const optional = (key: string, check: (field: unknown) => boolean) =>
    meta[key] === undefined || check(meta[key]);
  const workflow = meta.workflow as Record<string, unknown> | null | undefined;
  return (
    string("id") &&
    string("name") &&
    string("description") &&
    string("cwd") &&
    string("startedAt") &&
    statuses.includes(meta.status) &&
    (meta.pid === null || typeof meta.pid === "number") &&
    (meta.model === null || typeof meta.model === "string") &&
    optional("endedAt", (field) => typeof field === "string") &&
    optional("outputFile", (field) => typeof field === "string") &&
    optional(
      "workflow",
      () =>
        typeof workflow === "object" &&
        workflow !== null &&
        typeof workflow.runId === "string" &&
        typeof workflow.phase === "string",
    )
  );
}

/**
 * All readable sidecars in `dir`, newest first; one that does not parse, or
 * is not a sidecar's shape, is skipped on its own.
 */
export function listAgents(dir: string): AgentMetadata[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return []; // nothing has ever spawned here
  }

  const agents: AgentMetadata[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(path.join(dir, entry), "utf8"),
      );
      if (isAgentMetadata(parsed)) agents.push(parsed);
    } catch {
      // unreadable or malformed sidecar: skip it, never throw
    }
  }

  // ISO-8601 timestamps sort lexicographically.
  agents.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return agents;
}
