import { plainText } from "../../core/layout/api.ts";
import type { LiveIssue } from "./health-live.ts";
import {
  type About,
  type Decided,
  type Entry,
  type readRecords,
  type Signal,
  timesSeen,
  type Unread,
} from "./health-store.ts";

/**
 * Health as one list from two sources: the live issues, computed, and what
 * is stored: the entries of this repository, those about Orca, and the
 * signals a validator has not confirmed. Pure over what it is given: it
 * reads nothing and decides nothing but the order and the words.
 */

export type HealthState =
  /** A live issue, by its level. */
  | "blocking"
  | "warning"
  /** A confirmed entry nobody decided about, or one seen again since it was done. */
  | "open"
  | "seen-again"
  /** A signal no validator has answered yet: one works on it, or it waits for one. */
  | "validating"
  /** What the user decided. */
  | "done"
  | "dismissed"
  /** What a validator answered of a signal it did not confirm. */
  | "not-a-problem"
  | "cannot-tell"
  | "too-early";

export interface HealthItem {
  id: string;
  kind: "live" | "entry" | "signal";
  state: HealthState;
  /** It is counted as open: something is wrong and nobody decided about it. */
  open: boolean;
  /** One line. */
  title: string;
  /**
   * Whose it is to fix, in the words of `WHOSE`: what every surface says it
   * by. None for a signal, which nobody confirmed.
   */
  whose?: string;
  /**
   * Where the fix belongs. Of a signal it is only what the type needs:
   * nobody said whose it is, so nothing shows or goes by it (`whose`).
   */
  about: About;
  /** The directory its record and its mark are in. */
  dir: string;
  live?: LiveIssue;
  entry?: Entry;
  signal?: Signal;
  /** What the user decided, also when it no longer holds. */
  decided?: Decided;
  /** How often an entry's cause was seen. */
  seen?: number;
  /** When an entry's cause was last seen: written, merged into, or a signal of it counted again. */
  last?: string;
}

export interface HealthListing {
  items: HealthItem[];
  /** How many are open, and how many of those stop a build. */
  open: number;
  blocking: number;
  /** Files that did not read, by directory: of another version of Orca, and broken ones. */
  unread: ({ dir: string } & Unread)[];
}

type Records = ReturnType<typeof readRecords>;

export interface HealthSources {
  /** The live issues; none where no repository is, or they could not be worked out. */
  live: readonly LiveIssue[];
  /** This repository's health directory and what it holds. */
  project: { dir: string; records: Records };
  /** Where the entries about Orca are, when that is another directory. */
  orca?: { dir: string; records: Records };
}

/** How many signals a validator did not confirm are listed, the newest. */
export const ANSWERED_SHOWN = 30;

/**
 * Whose an item is to fix. The one set of words for it: the list, its
 * preview, the details and the notifications say it by these and no others.
 */
export const WHOSE: Record<About, string> = {
  orca: "Orca itself",
  project: "your project",
  environment: "this machine",
  user: "how Orca is used",
};
/** What is said in the place of whose it is, of a signal nobody confirmed. */
export const UNCONFIRMED = "not confirmed";

/** One line of what a model may have written, without what a terminal would obey. */
const oneLine = (value: string): string =>
  plainText(value).replace(/\s+/g, " ").trim();

/** Whether the cause of `entry` was seen after `at`: merged into, or a signal of it counted again. */
function seenSince(entry: Entry, signals: readonly Signal[], at: string) {
  // At the very time of the mark counts as since: better shown once too often.
  if (entry.updated >= at) return true;
  return entry.seen.some((seen) => {
    const signal = signals.find((one) => one.id === seen.signal);
    return signal !== undefined && signal.last >= at;
  });
}

function entryItem(
  entry: Entry,
  dir: string,
  decided: Decided | undefined,
  signals: readonly Signal[],
): HealthItem {
  const state: HealthState =
    decided === undefined
      ? "open"
      : decided.state === "dismissed"
        ? "dismissed"
        : seenSince(entry, signals, decided.at)
          ? "seen-again"
          : "done";
  return {
    id: entry.id,
    kind: "entry",
    state,
    open: state === "open" || state === "seen-again",
    title: oneLine(entry.title),
    whose: WHOSE[entry.about],
    about: entry.about,
    dir,
    entry,
    ...(decided ? { decided } : {}),
    seen: timesSeen(entry, signals),
    last: entry.seen.reduce((latest, seen) => {
      const last = signals.find((one) => one.id === seen.signal)?.last;
      return last !== undefined && last > latest ? last : latest;
    }, entry.updated),
  };
}

function signalItem(signal: Signal, dir: string): HealthItem | undefined {
  const verdict = signal.result?.verdict;
  // A confirmed one is its entry.
  if (verdict === "confirmed") return undefined;
  return {
    id: signal.id,
    kind: "signal",
    state: verdict ?? "validating",
    open: false,
    title: oneLine(signal.what),
    // Nobody confirmed it, so it is nobody's yet: no `whose`.
    about: "project",
    dir,
    signal,
  };
}

function liveItem(
  issue: LiveIssue,
  dir: string,
  decided: Decided | undefined,
): HealthItem {
  // A dismissal holds for the state it was made for, and for no other.
  const dismissed =
    decided?.state === "dismissed" && decided.bound === issue.state;
  return {
    id: issue.id,
    kind: "live",
    state: dismissed ? "dismissed" : issue.level,
    open: !dismissed,
    title: issue.title,
    // The setup, the checks and the locks are the repository's own.
    whose: WHOSE.project,
    about: "project",
    dir,
    live: issue,
    ...(dismissed && decided ? { decided } : {}),
  };
}

/**
 * The list: what stops a build, what warns, the open entries newest first,
 * the signals in validation, and then what is settled: done, dismissed, and
 * last what a validator did not confirm.
 */
export function listHealth(sources: HealthSources): HealthListing {
  const { project, orca } = sources;
  const signals = project.records.signals;
  const live = sources.live.map((issue) =>
    liveItem(issue, project.dir, project.records.marks.get(issue.id)?.decided),
  );
  const entries = [project, ...(orca ? [orca] : [])]
    .flatMap(({ dir, records }) =>
      records.entries.map((entry) =>
        entryItem(entry, dir, records.marks.get(entry.id)?.decided, signals),
      ),
    )
    .sort((a, b) =>
      (b.entry?.updated ?? "").localeCompare(a.entry?.updated ?? ""),
    );
  const noted = signals
    .map((signal) => signalItem(signal, project.dir))
    .filter((item) => item !== undefined)
    .reverse();
  const pending = noted.filter((item) => item.state === "validating");
  const answered = noted
    .filter((item) => !pending.includes(item))
    .slice(0, ANSWERED_SHOWN);
  const decided = [...live, ...entries].filter((item) => !item.open);
  const items = [
    ...live.filter((item) => item.state === "blocking"),
    ...live.filter((item) => item.state === "warning"),
    ...entries.filter((item) => item.open),
    ...pending,
    ...decided.filter((item) => item.state === "done"),
    ...decided.filter((item) => item.state === "dismissed"),
    ...answered,
  ];
  return {
    items,
    open: items.filter((item) => item.open).length,
    blocking: items.filter((item) => item.state === "blocking").length,
    unread: [project, ...(orca ? [orca] : [])]
      .filter(
        ({ records }) => records.unread.version + records.unread.broken > 0,
      )
      .map(({ dir, records }) => ({ dir, ...records.unread })),
  };
}

/** Whether an item is settled, and so drawn dim: nothing about it is open or under way. */
export function settled(item: HealthItem): boolean {
  return !item.open && item.state !== "validating";
}
