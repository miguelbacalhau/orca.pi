import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { timeStamp } from "./objective.ts";

/**
 * The conversations of an objective: each session of its orchestrator is a Pi
 * session file of its own in the log root, beside the recordings of its
 * agents, `<key>-<YYYYMMDD-HHMMSS>.jsonl` by when it began (UTC). Pi alone
 * writes one. The latest by that name is the objective's conversation, which
 * opening it continues; the others stay where they are, for whoever reads
 * sessions. The name alone says whose a file is: no record names one, so
 * deleting them all leaves an objective that begins a new one.
 */

/** A file that may be a conversation: the key is all before the last time. */
const NAMED = /^(.+)-(\d{8})-(\d{6})\.jsonl$/;
/** How a Pi session file begins; a recording begins with `session.start`. */
const HEADER = Buffer.from('{"type":"session"');

/**
 * A directory's time may be as coarse as this: one that changed so shortly
 * before it was listed is listed again, since a later change may not move it.
 */
const QUIET_MS = 2000;

interface Listing {
  logs: string;
  /** How the directory stood, and whether that was long enough before. */
  stamp: string;
  settled: boolean;
  /** The names of each key's files, oldest first. */
  byKey: Map<string, string[]>;
}
/**
 * The log root as it was last listed. It holds every recording of the
 * repository, so it is listed only when it changed: a look costs one stat.
 */
let listing: Listing | undefined;

function listed(logs: string): Map<string, string[]> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(logs);
  } catch {
    listing = undefined;
    return new Map();
  }
  const stamp = `${stat.dev}:${stat.ino}:${stat.mtimeMs}`;
  if (listing?.logs === logs && listing.settled && listing.stamp === stamp)
    return listing.byKey;
  const byKey = new Map<string, string[]>();
  let names: string[] | undefined;
  try {
    names = fs.readdirSync(logs);
  } catch {
    // Taken as empty, and never as settled: the next look lists it again.
  }
  for (const name of (names ?? []).sort()) {
    const key = NAMED.exec(name)?.[1];
    if (key === undefined) continue;
    const files = byKey.get(key) ?? [];
    files.push(name);
    byKey.set(key, files);
  }
  listing = {
    logs,
    stamp,
    settled: names !== undefined && Date.now() - stat.mtimeMs > QUIET_MS,
    byKey,
  };
  return byKey;
}

/** The files that were seen to be Pi's sessions, which they stay. */
const sessions = new Set<string>();
/** How many of them are remembered. */
const KNOWN = 256;

/** Whether `file` is a session of Pi's: a recording of that name is none. */
function isSession(file: string): boolean {
  if (sessions.has(file)) return true;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const start = Buffer.alloc(HEADER.length);
    fs.readSync(fd, start, 0, start.length, 0);
    if (!start.equals(HEADER)) return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  sessions.add(file);
  for (const old of [...sessions].slice(0, -KNOWN)) sessions.delete(old);
  return true;
}

/** Every conversation of objective `key` under the log root `logs`, oldest first. */
export function conversationsOf(logs: string, key: string): string[] {
  return (listed(logs).get(key) ?? [])
    .map((name) => path.join(logs, name))
    .filter(isSession);
}

/**
 * The conversation of objective `key`: its latest session under the log root
 * `logs`, or undefined when it has none, or there is no log root.
 */
export function conversationFile(
  logs: string | undefined,
  key: string,
): string | undefined {
  if (logs === undefined) return undefined;
  const names = listed(logs).get(key) ?? [];
  for (let at = names.length - 1; at >= 0; at--) {
    const file = path.join(logs, names[at] as string);
    if (isSession(file)) return file;
  }
  return undefined;
}

/** How many names a new conversation tries: one a second from its time on. */
const NAMES = 60;

/**
 * Makes a new conversation of objective `key`, whose session runs in
 * `worktree`, and returns its file: the latest of the objective from then on,
 * whatever the clock says. Pi creates a session's file only with the first
 * message, and what is kept in it before, like the discuss switch, would be
 * gone when the session is opened again; so it is made here, by Pi, which
 * writes the header into an empty file. It gets its name by a link, which
 * fails where one is: two made in one second are two files.
 */
export function newConversation(
  logs: string,
  key: string,
  worktree: string,
  now: Date = new Date(),
): string {
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 });
  listing = undefined;
  const [, , day, time] = NAMED.exec(listed(logs).get(key)?.at(-1) ?? "") ?? [];
  const last =
    day === undefined || time === undefined
      ? Number.NEGATIVE_INFINITY
      : Date.UTC(
          Number(day.slice(0, 4)),
          Number(day.slice(4, 6)) - 1,
          Number(day.slice(6)),
          Number(time.slice(0, 2)),
          Number(time.slice(2, 4)),
          Number(time.slice(4)),
        );
  const from = Math.max(now.getTime(), last + 1000);
  const draft = path.join(logs, `${key}.${randomUUID()}.tmp`);
  fs.writeFileSync(draft, "", { flag: "wx", mode: 0o600 });
  try {
    SessionManager.open(draft, undefined, worktree);
    for (let n = 0; n < NAMES; n++) {
      const file = path.join(
        logs,
        `${key}-${timeStamp(new Date(from + n * 1000))}.jsonl`,
      );
      try {
        fs.linkSync(draft, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      return file;
    }
    throw new Error(`No name is free for a new conversation of ${key}`);
  } finally {
    fs.rmSync(draft, { force: true });
    listing = undefined;
  }
}
