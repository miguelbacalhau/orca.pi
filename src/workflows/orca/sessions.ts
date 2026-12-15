import * as fs from "node:fs";
import * as path from "node:path";
import {
  type RecordingSummary,
  readRecordings,
  type SpawnScope,
} from "../../core/subagents/api.ts";
import { readJournal } from "../../core/workflow/api.ts";
import { journal, journalEvents, objectiveDir } from "./objective-store.ts";
import type { Repository } from "./store.ts";

/**
 * Which sessions an objective ran, as its journals name them. A journal
 * stores a session's id and nothing else of it: the recording is found under
 * the session's log root when something shows it or sums it. An attempt's
 * sessions are the `agent` records of its workflow journals; research,
 * investigations and planning run outside a workflow, so theirs are `agent`
 * events of the objective's own journal.
 */

interface CachedJournal {
  size: number;
  mtimeMs: number;
  sessions: string[];
}

/** Each workflow journal's session ids, good while its size and mtime stand. */
const journals = new Map<string, CachedJournal>();

function journalSessions(file: string): string[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    journals.delete(file);
    return [];
  }
  const known = journals.get(file);
  if (known?.size === stat.size && known.mtimeMs === stat.mtimeMs)
    return known.sessions;
  const sessions = readJournal(file).flatMap((entry) =>
    entry.type === "agent" && typeof entry.sessionId === "string"
      ? [entry.sessionId]
      : [],
  );
  journals.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, sessions });
  return sessions;
}

/** The workflow journals of the attempt at `directory`, oldest first. */
export function attemptJournals(directory: string): string[] {
  const root = path.join(directory, "workflow");
  try {
    return fs
      .readdirSync(root)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .map((name) => path.join(root, name));
  } catch {
    return [];
  }
}

/**
 * The sessions of the attempt at `directory`, in spawn order, each once: a
 * journal that resumes another may name a session its predecessor named.
 */
export function attemptSessions(directory: string): string[] {
  return [...new Set(attemptJournals(directory).flatMap(journalSessions))];
}

function subdirectories(root: string): string[] {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    return [];
  }
}

/** The sessions the objective's own journal names: research, investigations, planning. */
export function discussionSessions(repo: Repository, key: string): string[] {
  let events: ReturnType<typeof journalEvents>;
  try {
    events = journalEvents(repo, key);
  } catch {
    return [];
  }
  return events.flatMap((entry) =>
    entry.type === "agent"
      ? [(entry.data as { sessionId: string }).sessionId]
      : [],
  );
}

/**
 * Every session the objective ran, each once: its discussion's, and those of
 * every attempt of every phase and of every final acceptance.
 */
export function objectiveSessions(repo: Repository, key: string): string[] {
  const loop = path.join(objectiveDir(repo, key), "loop");
  // `<loop>/<phase>/<n>` and `<loop>/final/<tip>-<n>` alike.
  const attempts = subdirectories(loop).flatMap(subdirectories);
  return [
    ...new Set([
      ...discussionSessions(repo, key),
      ...attempts.flatMap(attemptSessions),
    ]),
  ];
}

/**
 * The recordings `sessions` name under the log root `logs`, newest first,
 * each once. A session's own (main) recording is never one of an
 * objective's agents; without a log root there is nothing to read.
 */
export function recordedAgents(
  logs: string | undefined,
  sessions: Iterable<string>,
): RecordingSummary[] {
  if (logs === undefined) return [];
  return readRecordings(logs, sessions).filter((agent) => !agent.main);
}

/**
 * The spawn scope of an objective's agents outside any workflow: each spawn
 * is journaled to the objective as a reference to its session.
 */
export function objectiveSpawns(
  repo: Repository,
  key: string,
  stage: string,
): SpawnScope {
  return {
    runId: key,
    phase: stage,
    onSpawn: (handle, definition) =>
      journal(repo, key, "agent", {
        sessionId: handle.id,
        name: definition.name,
        stage,
      }),
  };
}
