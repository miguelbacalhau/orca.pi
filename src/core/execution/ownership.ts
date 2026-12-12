import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { durableDirectory, syncDirectory } from "./durable.ts";
import { bootId, ownStart, pidExists, sameValue, startOf } from "./identity.ts";

/** How often a held lock's `owner.json` is touched. */
export const BEAT_MS = 2000;
/** How old a beat must be before a lock whose owner is gone is stale. */
export const STALE_MS = 15_000;

/** A lock's single file, `<dir>/owner.json`. */
export interface OwnerRecord {
  v: 2;
  token: string;
  pid: number;
  start: string | null;
  boot: string | null;
  host: string;
  at: string;
}

/**
 * `free`: no lock. `held`: its owner beats, or may still be alive.
 * `stale`: its beat is old and its owner is gone, so anything it started has
 * stopped. `legacy`: a lock without `owner.json`, from an older build.
 */
export type Verdict = "free" | "held" | "stale" | "legacy";
export interface Probe {
  verdict: Verdict;
  reason: string;
  owner?: OwnerRecord;
  /** Whether `owner.json` was touched within `STALE_MS`. */
  beating: boolean;
}

export interface Ownership {
  readonly directory: string;
  readonly token: string;
  /** The previous owner, when this acquisition took over its stale lock. */
  readonly reclaimed?: OwnerRecord;
  /** Call only after all callbacks and child process groups are drained. */
  release(): void;
}

/** A lock that is held, or left by an older build; it is never taken. */
export class OwnershipUnavailable extends Error {
  constructor(
    readonly directory: string,
    readonly probe: Probe,
    message = probe.verdict === "legacy"
      ? `lock ${directory} was left by an older Orca build; take it over from /orca doctor`
      : `lock ${directory} is held: ${probe.reason}`,
  ) {
    super(message);
    this.name = "OwnershipUnavailable";
  }
}

/**
 * Whether a directory entry is one of a lock's own artifacts rather than a
 * lock: a temp directory being installed, one being released or reclaimed,
 * a kept legacy lock, or a reclaim mutex. Every one ends in `.lock`.
 */
export function lockArtifact(name: string): boolean {
  return /\.(?:[0-9a-f-]{36}(?:\.released|\.stale)?|legacy-[0-9TZ]+|reclaim-.+-\d+)\.lock$/.test(
    name,
  );
}

// ---- the beat ------------------------------------------------------------

/**
 * Every `owner.json` this module instance holds, touched together each
 * `BEAT_MS`, so every lock of one process goes stale at the same time.
 * Process state, like the live-agent registry: after `/reload` the old
 * instance's timer keeps beating the locks it still holds.
 */
const beating = new Set<string>();
let timer: ReturnType<typeof setInterval> | undefined;
function beat(): void {
  const now = new Date();
  for (const file of beating) {
    try {
      fs.utimesSync(file, now, now);
    } catch {
      /* a lock that moved with its records beats nowhere */
    }
  }
}
function join(file: string): void {
  beating.add(file);
  if (timer) return;
  timer = setInterval(beat, BEAT_MS);
  timer.unref?.();
}
function leave(file: string): void {
  beating.delete(file);
  if (beating.size > 0 || !timer) return;
  clearInterval(timer);
  timer = undefined;
}

// ---- probing -------------------------------------------------------------

function ownerRecord(value: unknown): OwnerRecord | undefined {
  const record = value as Partial<OwnerRecord> | null;
  if (
    typeof record !== "object" ||
    record === null ||
    record.v !== 2 ||
    typeof record.token !== "string" ||
    !Number.isInteger(record.pid) ||
    (record.pid as number) <= 0
  )
    return undefined;
  return record as OwnerRecord;
}

/** `owner.json` and its mtime, or undefined when it cannot be read. */
function readOwner(
  directory: string,
): { owner: OwnerRecord; mtimeMs: number } | undefined {
  const file = path.join(directory, "owner.json");
  try {
    const { mtimeMs } = fs.statSync(file);
    const owner = ownerRecord(JSON.parse(fs.readFileSync(file, "utf8")));
    return owner ? { owner, mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

function exists(entry: string): boolean {
  return identity(entry) !== undefined;
}

/** Which directory entry `entry` is, its device and inode; undefined when absent. */
function identity(entry: string): string | undefined {
  try {
    const { dev, ino } = fs.lstatSync(entry);
    return `${dev}:${ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Why an owner is gone, or undefined while it may be alive. */
function gone(owner: {
  pid: number;
  start: string | null;
  boot: string | null;
}): string | undefined {
  if (sameValue(owner.boot, bootId()) === false) return "machine restarted";
  if (!pidExists(owner.pid)) return `pid ${owner.pid} is gone`;
  if (sameValue(owner.start, startOf(owner.pid)) === false)
    return `pid ${owner.pid} was reused`;
  return undefined;
}

/** A dead owner never comes back, so its token's verdict is kept for good. */
const staleTokens = new Map<string, string>();

/** How many times a probe reads a lock that changes hands under it. */
const PROBE_READS = 5;

/**
 * What holds `directory`, read without spawning in a running session: an
 * `lstat`, a small read and a `stat`. Only a lock whose beat is old reads
 * its owner's process, and only a live pid's start can take a spawn.
 */
export function probeOwnership(directory: string): Probe {
  for (let attempt = 0; attempt < PROBE_READS; attempt++) {
    const before = identity(directory);
    if (before === undefined)
      return { verdict: "free", reason: "no lock", beating: false };
    const read = readOwner(directory);
    if (read) return ownedProbe(read.owner, read.mtimeMs);
    // Released, reclaimed, or replaced by a new lock between the lstat and
    // the read. A lock has its record from the moment it is in place until
    // it leaves, so a directory without one that was in place, the same
    // one, both before and after that was looked for is one an older build
    // left. Anything else changed hands under the probe: look again.
    const recordless = !exists(path.join(directory, "owner.json"));
    const after = identity(directory);
    if (after === undefined)
      return { verdict: "free", reason: "no lock", beating: false };
    if (after === before && recordless)
      return {
        verdict: "legacy",
        reason: "left by an older Orca build",
        beating: false,
      };
  }
  return {
    verdict: "held",
    reason: "its owner record cannot be read",
    beating: false,
  };
}

/** The verdict on a lock whose owner record was read. */
function ownedProbe(owner: OwnerRecord, mtimeMs: number): Probe {
  const age = Date.now() - mtimeMs;
  if (age < STALE_MS)
    return {
      verdict: "held",
      reason: `held by pid ${owner.pid} on ${owner.host}`,
      owner,
      beating: true,
    };
  const known = staleTokens.get(owner.token);
  const why = known ?? gone(owner);
  if (why !== undefined) {
    staleTokens.set(owner.token, why);
    return { verdict: "stale", reason: why, owner, beating: false };
  }
  return {
    verdict: "held",
    reason: `pid ${owner.pid} is alive but has not beaten for ${Math.round(age / 1000)} s`,
    owner,
    beating: false,
  };
}

// ---- reclaiming ----------------------------------------------------------

interface Holder {
  pid: number;
  start: string | null;
  boot: string | null;
}

/**
 * Runs `fn` holding the reclaim mutex of `directory`'s generation
 * `generation`: the exclusive `link` of `<dir>.reclaim-<generation>-<k>.lock`,
 * one past the highest whose holder is gone. Serializing reclaimers of one
 * dead generation turns "rename if it is still that generation" into a
 * compare-and-swap. Every mutex file of the generation is removed after.
 */
function underReclaimMutex<T>(
  directory: string,
  generation: string,
  probe: Probe,
  fn: () => T,
): T {
  const parent = path.dirname(directory);
  const prefix = `${path.basename(directory)}.reclaim-${generation}-`;
  const mutexes = () =>
    fs
      .readdirSync(parent)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".lock"));
  const busy = (holder: Holder | undefined) =>
    new OwnershipUnavailable(
      directory,
      probe,
      `lock ${directory} is being reclaimed by pid ${holder?.pid ?? "unknown"}`,
    );
  const numbers = mutexes()
    .map((name) => Number(name.slice(prefix.length, -".lock".length)))
    .filter(Number.isInteger);
  const k = numbers.length ? Math.max(...numbers) : -1;
  if (k >= 0) {
    let holder: Holder | undefined;
    try {
      holder = JSON.parse(
        fs.readFileSync(path.join(parent, `${prefix}${k}.lock`), "utf8"),
      );
    } catch {
      holder = undefined;
    }
    // A holder in this process is a leftover: reclaiming is synchronous.
    if (
      holder &&
      !(
        holder.pid === process.pid &&
        sameValue(holder.start, ownStart()) !== false
      ) &&
      gone(holder) === undefined
    )
      throw busy(holder);
  }
  const mine = path.join(parent, `${prefix}${k + 1}.lock`);
  const temporary = path.join(parent, `${prefix}${randomUUID()}.tmp`);
  const holder: Holder = {
    pid: process.pid,
    start: ownStart(),
    boot: bootId(),
  };
  fs.writeFileSync(temporary, JSON.stringify(holder), { mode: 0o600 });
  try {
    fs.linkSync(temporary, mine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw busy(undefined);
    throw error;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  try {
    return fn();
  } finally {
    for (const name of mutexes())
      fs.rmSync(path.join(parent, name), { force: true });
  }
}

/** Renames `directory` to `destination` and makes that durable. */
function moveAway(directory: string, destination: string): void {
  fs.renameSync(directory, destination);
  syncDirectory(path.dirname(directory));
}

/**
 * Takes a stale lock away: under its generation's mutex, re-probes, and
 * only while `directory` still holds that same stale token renames it
 * aside and removes it. Returns whether it did.
 */
function reclaim(directory: string, probe: Probe): boolean {
  const token = probe.owner?.token;
  if (probe.verdict !== "stale" || token === undefined) return false;
  return underReclaimMutex(directory, token, probe, () => {
    const again = probeOwnership(directory);
    if (again.verdict !== "stale" || again.owner?.token !== token) return false;
    const aside = `${directory}.${token}.stale.lock`;
    moveAway(directory, aside);
    fs.rmSync(aside, { recursive: true, force: true });
    return true;
  });
}

// ---- acquiring -----------------------------------------------------------

/**
 * Builds the lock complete in `<dir>.<token>.lock/` and renames it into
 * place, so a lock is never visible without its owner record. Returns
 * false when another owner got there first.
 */
function install(directory: string, token: string): boolean {
  const parent = path.dirname(directory);
  const temporary = `${directory}.${token}.lock`;
  fs.mkdirSync(temporary);
  try {
    const record: OwnerRecord = {
      v: 2,
      token,
      pid: process.pid,
      start: ownStart(),
      boot: bootId(),
      host: os.hostname(),
      at: new Date().toISOString(),
    };
    const fd = fs.openSync(path.join(temporary, "owner.json"), "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(record));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    syncDirectory(temporary);
    // Refuses a non-empty directory; the probe before it found none.
    fs.renameSync(temporary, directory);
  } catch (error) {
    fs.rmSync(temporary, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTEMPTY" || code === "EEXIST") return false;
    throw error;
  }
  syncDirectory(parent);
  return true;
}

const ATTEMPTS = 4;

/**
 * Takes the lock at `directory`, a directory holding `owner.json`, and
 * beats it until release. A stale lock (its beat is `STALE_MS` old and its
 * owner is gone) is taken over without asking, and `reclaimed` names the
 * previous owner. When acquirers race, the one that takes the lock may not
 * be the one that moved the stale lock aside, and then no acquisition names
 * it. A held or legacy lock throws `OwnershipUnavailable`. A
 * live owner on this host is never taken over, whatever its beat says, and
 * nothing is killed on the strength of a recorded pid. Local filesystems
 * only; these locks coordinate cooperative Orca callers, not arbitrary
 * processes.
 */
export function acquireOwnership(directory: string): Ownership {
  durableDirectory(path.dirname(directory));
  let reclaimed: OwnerRecord | undefined;
  let probe = probeOwnership(directory);
  for (let attempt = 1; ; attempt++) {
    if (probe.verdict === "free") {
      const token = randomUUID();
      if (install(directory, token)) return owned(directory, token, reclaimed);
    } else if (probe.verdict === "stale") {
      if (reclaim(directory, probe)) reclaimed = probe.owner;
    } else throw new OwnershipUnavailable(directory, probe);
    probe = probeOwnership(directory);
    if (attempt >= ATTEMPTS && probe.verdict !== "free")
      throw new OwnershipUnavailable(directory, probe);
  }
}

function owned(
  directory: string,
  token: string,
  reclaimed: OwnerRecord | undefined,
): Ownership {
  const file = path.join(directory, "owner.json");
  join(file);
  let released = false;
  return {
    directory,
    token,
    ...(reclaimed ? { reclaimed } : {}),
    release() {
      if (released) return;
      released = true;
      leave(file);
      // A lock that moved with its records, or is no longer ours, stays.
      if (readOwner(directory)?.owner.token !== token) return;
      const aside = `${directory}.${token}.released.lock`;
      moveAway(directory, aside);
      fs.rmSync(aside, { recursive: true, force: true });
    },
  };
}

// ---- locks left by older builds -----------------------------------------

/** What a legacy lock's `owner.jsonl` recorded, as far as its first line reads. */
export interface LegacyOwner {
  pid?: number;
  host?: string;
  /** Whether that pid runs on this host now; undefined when unknowable. */
  running?: boolean;
}
export function describeLegacy(directory: string): LegacyOwner {
  let first: { pid?: unknown; host?: unknown } = {};
  try {
    first = JSON.parse(
      fs
        .readFileSync(path.join(directory, "owner.jsonl"), "utf8")
        .split("\n")[0],
    );
  } catch {
    /* an empty lock directory records nothing */
  }
  const pid =
    Number.isInteger(first?.pid) && (first.pid as number) > 0
      ? (first.pid as number)
      : undefined;
  const host = typeof first?.host === "string" ? first.host : undefined;
  const running =
    pid === undefined || host === undefined
      ? undefined
      : host === os.hostname()
        ? pidExists(pid)
        : undefined;
  return {
    ...(pid !== undefined ? { pid } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(running !== undefined ? { running } : {}),
  };
}

/**
 * Takes over a lock an older build left, on the user's confirmation: its
 * children were not gated, so nothing proves them stopped. Under the
 * reclaim mutex of generation `legacy-<inode>` it re-probes and renames the
 * directory to `<dir>.legacy-<utc>.lock`, where it is kept as evidence (and
 * its inode cannot be reused while the takeover is decided). Returns
 * whether this call moved it.
 */
export function takeOverLegacy(directory: string): boolean {
  const probe = probeOwnership(directory);
  if (probe.verdict !== "legacy") return false;
  const inode = fs.lstatSync(directory).ino;
  return underReclaimMutex(directory, `legacy-${inode}`, probe, () => {
    if (probeOwnership(directory).verdict !== "legacy") return false;
    if (fs.lstatSync(directory).ino !== inode) return false;
    const stamp = new Date().toISOString().replace(/[-:.]/g, "");
    moveAway(directory, `${directory}.legacy-${stamp}.lock`);
    return true;
  });
}
