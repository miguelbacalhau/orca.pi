import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  acquireOwnership,
  type ExecutionScope,
  GATE_GRACE_MS,
  type OwnerRecord,
  type Ownership,
  probeOwnership,
} from "../../core/execution/api.ts";
import { plainText } from "../../core/layout/api.ts";
import { checksAtOnce } from "./config.ts";
import { loadObjective } from "./objective-store.ts";
import type { Repository } from "./store.ts";

/**
 * Whose turn it is to run the repository's checks. Objectives build at the
 * same time in processes of their own, and suites that ran together would
 * collide on ports and databases, or time out, and be read as failed checks.
 *
 * It is a queue of locks in the repository's records, one per place, named
 * `<number>-<who>`. A place runs while fewer than `checksAtOnce` others run or
 * are before it, so there is no lock to win and nobody starves. A place whose
 * process lives keeps its turn, whether it answers or not. One whose process
 * died goes stale as every lock does: it counts no more, or, if it ran, once
 * what it ran is gone too.
 */
const queueDir = (repo: Repository) => path.join(repo.storage, "checks");
const PLACE = /^([0-9]{9})-([a-z0-9-]+)$/;
/** In a place's lock once its turn came. */
const RUNNING = "running";
const POLL_MS = 250;
/**
 * How long a dead process's checks may go on, with a margin: their gate ends
 * them only once it died, which a stale beat does not date.
 */
const ENDING_MS = GATE_GRACE_MS + 1000;
/** When this process first saw a running place stale, by its lock's token. */
const deadSince = new Map<string, number>();

/** Who the doctor queues as: no objective's key. */
export const DOCTOR = "doctor";

interface Place {
  name: string;
  who: string;
  running: boolean;
  /** What is wrong with the process that holds it. */
  trouble?: string;
}

function placeNames(repo: Repository): string[] {
  try {
    return fs
      .readdirSync(queueDir(repo))
      .filter((name) => PLACE.test(name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Whether what the dead `owner` of a running place ran may still be ending. */
function ending({ token }: OwnerRecord): boolean {
  const now = performance.now();
  const since = deadSince.get(token) ?? now;
  deadSince.set(token, since);
  return now - since < ENDING_MS;
}

/**
 * One look at the queue: the places that count now, first come first, and the
 * locks of dead processes that count no more, by name.
 */
function look(repo: Repository): {
  places: Place[];
  over: Map<string, string>;
} {
  const places: Place[] = [];
  const over = new Map<string, string>();
  for (const name of placeNames(repo)) {
    const lock = path.join(queueDir(repo), name);
    const { verdict, beating, owner } = probeOwnership(lock);
    const running = fs.existsSync(path.join(lock, RUNNING));
    const dead = verdict === "stale";
    if (dead && owner && !(running && ending(owner))) {
      over.set(name, owner.token);
      continue;
    }
    if (!dead && verdict !== "held") continue;
    const pid = beating ? undefined : owner?.pid;
    places.push({
      name,
      who: PLACE.exec(name)?.[2] ?? "",
      running,
      ...(pid === undefined
        ? {}
        : { trouble: `pid ${pid} ${dead ? "is gone" : "does not answer"}` }),
    });
  }
  return { places, over };
}
const places = (repo: Repository): Place[] => look(repo).places;

/**
 * Takes the last place. Two that arrive together may take their places in
 * the other order than their numbers', and the later one may be running by
 * then: so a place that finds one behind it as it arrives is given up for a
 * new one. Whoever is behind at a later look has seen this one.
 */
function enter(repo: Repository, who: string): Ownership & { name: string } {
  for (;;) {
    const highest = Number.parseInt(placeNames(repo).at(-1) ?? "0", 10);
    const name = `${String(highest + 1).padStart(9, "0")}-${who}`;
    const place = acquireOwnership(path.join(queueDir(repo), name));
    let isLast = false;
    try {
      isLast = !places(repo).some((other) => other.name > name);
    } finally {
      if (!isLast) place.release();
    }
    if (isLast) return { ...place, name };
  }
}

/** Removes what one look found to be over, and nothing that came since. */
function sweep(repo: Repository): void {
  for (const [name, token] of look(repo).over) {
    const lock = path.join(queueDir(repo), name);
    if (probeOwnership(lock).owner?.token !== token) continue;
    try {
      acquireOwnership(lock).release();
    } catch {
      // Another process is at it.
    }
  }
}

/** Whom the place `name` lets go first: whoever runs, and whoever is before it. */
const aheadOf = (repo: Repository, name: string): Place[] =>
  places(repo).filter(
    (place) => place.name !== name && (place.running || place.name < name),
  );

/** The objective, or the doctor, that `place` is of, as `asking` is told it. */
function nameOf(
  repo: Repository,
  { who, trouble }: Place,
  asking: string,
): string {
  let name = who === DOCTOR ? "/health setup" : who;
  try {
    if (who !== DOCTOR)
      name = plainText(loadObjective(repo, who).title).replace(/\s+/g, " ");
  } catch {
    // Its key names it.
  }
  if (name.length > 32) name = `${name.slice(0, 31)}…`;
  if (who === asking) name = "an earlier run of its own that has not ended";
  return trouble ? `${name} (${trouble})` : name;
}

/** Of the places `ahead` of `who`: whoever runs, else whose turn comes first. */
function inTheWay(repo: Repository, ahead: Place[], who: string): string {
  const running = ahead.filter((place) => place.running);
  return (running.length ? running : ahead)
    .map((place) => nameOf(repo, place, who))
    .join(" and ");
}

/** Whose checks `who` waits for; undefined when it waits for none. */
export function checksAwaited(
  repo: Repository,
  who: string,
): string | undefined {
  const mine = places(repo).findLast((place) => place.who === who);
  if (!mine || mine.running) return undefined;
  return inTheWay(repo, aheadOf(repo, mine.name), who) || undefined;
}

/**
 * Waits for the turn of `who`, and returns what ends it: call that once every
 * process it ran is gone (`endTurn`). `onWait` is told, once, whose checks it
 * has to wait for. An abort of `signal` gives the place up and rejects at once.
 */
export async function takeCheckSlot(
  repo: Repository,
  who: string,
  signal: AbortSignal,
  onWait?: (whose: string) => void,
): Promise<() => void> {
  signal.throwIfAborted();
  sweep(repo);
  const place = enter(repo, who);
  const mark = path.join(place.directory, RUNNING);
  try {
    for (let first = true; ; first = false) {
      let ahead = aheadOf(repo, place.name);
      if (ahead.length < checksAtOnce(repo)) {
        fs.writeFileSync(mark, "");
        // Looked at again now that the others see it: the number may have
        // changed between their look and this one.
        ahead = aheadOf(repo, place.name);
        if (ahead.length < checksAtOnce(repo)) return () => place.release();
        fs.rmSync(mark);
      }
      if (first) onWait?.(inTheWay(repo, ahead, who));
      await delay(POLL_MS, undefined, { signal });
      sweep(repo);
    }
  } catch (error) {
    place.release();
    throw error;
  }
}

/**
 * Ends a turn whose processes `scope` owns, with its `release`. When they
 * cannot be ended this throws, and the turn is kept until they are gone.
 */
export async function endTurn(
  scope: ExecutionScope,
  release: () => void,
): Promise<void> {
  const end = async () => {
    await scope.drain();
    release();
  };
  scope.close();
  try {
    await end();
  } catch (error) {
    void (async () => {
      for (;;) {
        await delay(POLL_MS, undefined, { ref: false });
        if (
          await end().then(
            () => true,
            () => false,
          )
        )
          return;
      }
    })();
    throw error;
  }
}
