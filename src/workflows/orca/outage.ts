import { setTimeout as delay } from "node:timers/promises";
import type { OrcaEvent } from "./store.ts";

/** Waits `ms`, or rejects as soon as `signal` aborts. */
export type Pause = (ms: number, signal: AbortSignal) => Promise<void>;

/** How often a pause looks at the clocks. */
const LOOK_MS = 1000;

/**
 * A pause that a sleep of the machine does not prolong: its timer may stand
 * still meanwhile, but the time of day does not, and whichever clock gets there
 * first ends it.
 */
export const pause: Pause = async (ms, signal) => {
  signal.throwIfAborted();
  const day = Date.now() + ms;
  const own = performance.now() + ms;
  for (;;) {
    const left = Math.min(day - Date.now(), own - performance.now());
    if (left <= 0) return;
    await delay(Math.min(left, LOOK_MS), undefined, { signal });
  }
};

/** A pause of `ms` that the machine is awake for: a sleep spends none of it. */
export const awake: Pause = async (ms, signal) => {
  for (let left = ms; left > 0; left -= LOOK_MS)
    await delay(Math.min(left, LOOK_MS), undefined, { signal });
};

const FIRST_PAUSE_MS = 15_000;
/** What the pauses of an outage grow to. */
export const LONGEST_PAUSE_MS = 5 * 60_000;

/**
 * How long to wait for the provider once it was waited for `waits` times in a
 * row. The harness has repeated the request some times by then, seconds apart.
 */
export const outagePause = (waits: number): number =>
  Math.min(FIRST_PAUSE_MS * 2 ** waits, LONGEST_PAUSE_MS);

/**
 * How many times in a row a step waits for its provider: some 12 hours, a night.
 * They are counted, not timed, since a sleep of the machine takes the time and
 * asks nobody. No failure that is taken for an outage and is none lasts longer.
 */
export const OUTAGE_WAITS = 150;
/** How many of them may be for what is doubtful to pass: some 25 minutes. */
export const DOUBTFUL_WAITS = 8;

/**
 * An agent that ran for longer than any harness takes to give up on a provider
 * was served, or slept through: the outage after it is told as a new one, and
 * its pauses begin small. It grants no more waits.
 */
export const SERVED_MS = 30 * 60_000;

/** A build's wait for the provider, in ISO-8601. */
export interface Outage {
  /** When the provider was first found missing. */
  since: string;
  /** When it is asked again. */
  until: string;
}

/** The wait for the provider that the attempt with the journal `history` is in now, if any. */
export function outageOf(history: readonly OrcaEvent[]): Outage | undefined {
  const last = history.findLast(({ type }) =>
    ["workflow", "stage", "outage"].includes(type),
  );
  if (last?.type !== "outage") return undefined;
  const { since, until } = last.data as Outage;
  return Date.now() < Date.parse(until) ? { since, until } : undefined;
}
