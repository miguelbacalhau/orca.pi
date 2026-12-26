import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import {
  acquireOwnership,
  type Ownership,
  OwnershipUnavailable,
} from "../../core/execution/api.ts";
import { plainText } from "../../core/layout/api.ts";
import {
  errorMessage,
  type NoticeLevel,
  type NoticeSource,
} from "../../core/notice/api.ts";
import { HEALTH_COLOR } from "../../core/theme/api.ts";
import { atWords } from "./doctor-words.ts";
import {
  type About,
  countFailure,
  type Entry,
  markTold,
  mergeEntry,
  putOff,
  readEntries,
  readSignals,
  type Signal,
  setVerdict,
  takeUp,
  timesSeen,
  validatorLock,
  waiting,
  writeEntry,
} from "./health-store.ts";

/**
 * The one validator of a health directory. Whoever holds its lock looks at
 * the signals once a second, validates those that wait, one at a time and at
 * once, records what came of each and says both in its chat. It keeps
 * nothing that is not on disk: stopped at any point, the signal it worked on
 * still waits, and the next holder validates it again.
 */

/** The voice of health in the chat, in a color of its own. */
export const HEALTH: NoticeSource = { name: "health", color: HEALTH_COLOR };
/** The entry type of a health pill. */
export const HEALTH_NOTICE = "health:notice";

/** The tool every session has to note a possible problem. */
export const HEALTH_TOOL = "health_signal";

/** The key of health's count in the footer of an objective's room. */
export const HEALTH_STATUS = "health";

/** What a validator answers. */
export const healthAnswerSchema = Type.Object(
  {
    verdict: Type.Union([
      Type.Literal("confirmed"),
      Type.Literal("not_a_problem"),
      Type.Literal("cannot_tell"),
      Type.Literal("too_early"),
    ]),
    owner: Type.Union([
      Type.Literal("orca"),
      Type.Literal("project"),
      Type.Literal("environment"),
      Type.Literal("user"),
      Type.Literal("none"),
    ]),
    /** What goes wrong for the user, in a plain sentence: the line every surface shows. */
    title: Type.String({ minLength: 1 }),
    cause: Type.String(),
    improvement: Type.String(),
    size: Type.Union([
      Type.Literal("small"),
      Type.Literal("medium"),
      Type.Literal("large"),
      Type.Literal("none"),
    ]),
    evidence: Type.Array(Type.String()),
    confidence: Type.Number(),
    guess: Type.Union([
      Type.Literal("yes"),
      Type.Literal("partly"),
      Type.Literal("no"),
      Type.Literal("no_guess"),
    ]),
    same_as: Type.String(),
    /** `setup` when the cause is `.orca/setup` or `.orca/checks.json`. */
    fix: Type.Union([Type.Literal("setup"), Type.Literal("none")]),
  },
  { additionalProperties: false },
);
export type HealthAnswer = Static<typeof healthAnswerSchema>;

/** An entry as a validator is shown it, to say "the same cause". */
export interface OpenEntry {
  id: string;
  about: About;
  cause: string;
}

/**
 * A notice for the chat. `id` is what it tells of, so no chat gets it twice;
 * `closed` is its one line until it is opened.
 */
export interface Pill {
  id: string;
  level: NoticeLevel;
  text: string;
  closed?: string;
}

const who = (signal: Signal): string =>
  signal.from.kind === "orca"
    ? "Orca"
    : signal.from.kind === "agent"
      ? `the ${signal.from.stage ?? "building"} agent`
      : "the conversation";
const place = (signal: Signal): string =>
  [signal.objective, signal.phase].filter(Boolean).join(" ");
/** What was noticed, as the opened notice says it: a model's words, never a headline. */
const noticed = (signal: Signal): string => {
  const of = place(signal);
  return `Noticed by ${who(signal)}${of ? ` in ${of}` : ""}: ${atWords(signal.what, 400)}`;
};
/** A notice whose row is `headline` alone until it is opened. */
const pill = (
  id: string,
  level: NoticeLevel,
  headline: string,
  more: readonly (string | undefined)[],
): Pill => ({
  id,
  level,
  closed: headline,
  text: [headline, ...more.filter((line) => line !== undefined)].join("\n"),
});

/** Most words of a title: what a validator gave beyond them is left out. */
const TITLE_WORDS = 10;
/** A validator's title as one line of at most `TITLE_WORDS` words. */
export function titleOf(title: string): string {
  const words = plainText(title).split(/\s+/).filter(Boolean);
  const kept = words.slice(0, TITLE_WORDS).join(" ");
  return words.length > TITLE_WORDS
    ? `${kept.replace(/[,;:.]+$/, "")}…`
    : kept.replace(/\.$/, "");
}

/** Where a confirmed problem is to be fixed, as a notice says it. */
const FOUND_IN: Record<About, string> = {
  orca: "Orca itself",
  project: "this repository",
  environment: "this machine or its network",
  user: "how Orca is used here",
};

/** The pill of a signal whose validation began. */
export function takenPill(signal: Signal): Pill {
  return pill(
    `${signal.id}:taken`,
    "info",
    "Checking a possible problem in the background",
    [noticed(signal)],
  );
}
/** The pill of a signal that waits for its build to end. */
export function earlyPill(signal: Signal): Pill {
  return pill(
    `${signal.id}:early`,
    "quiet",
    "Too early to tell whether something is wrong: checked again once the build has stopped",
    [
      noticed(signal),
      signal.early?.summary ? atWords(signal.early.summary, 400) : undefined,
    ],
  );
}
/** The pill of an answered signal; `entry` is what it became or joined. */
export function resultPill(
  signal: Signal,
  entry?: { entry: Entry; file: string; seen: number },
): Pill {
  const result = signal.result;
  if (!result) throw new Error(`Signal ${signal.id} has no result`);
  const id = `${signal.id}:result`;
  if (result.verdict === "confirmed" && entry) {
    const { about, title, improvement, size } = entry.entry;
    const shows = `/orca doctor ${entry.entry.id}`;
    return pill(
      id,
      "warning",
      result.merged
        ? `Seen again, ${entry.seen} times now: ${title} · ${shows}`
        : `Problem found in ${FOUND_IN[about]}: ${title} · ${shows}`,
      [
        noticed(signal),
        `What goes wrong: ${atWords(result.summary, 600)}`,
        improvement
          ? `Suggested change${size ? ` (${size})` : ""}: ${atWords(improvement, 400)}`
          : undefined,
        // The folder: the file there is named by the id above.
        `Saved in ${path.dirname(entry.file)}`,
      ],
    );
  }
  // Only a problem has a title: what was not one is in the opened row.
  const headline =
    result.verdict === "confirmed"
      ? `Problem found${result.title ? `: ${result.title}` : ""}`
      : result.verdict === "not-a-problem"
        ? "Checked a possible problem, and nothing is wrong"
        : result.verdict === "too-early"
          ? "Still too early to tell whether something is wrong"
          : "Could not tell whether something is wrong";
  return pill(
    id,
    result.verdict === "not-a-problem" ? "quiet" : "info",
    headline,
    [noticed(signal), atWords(result.summary, 600)],
  );
}

/** The pill of a signal that could not be saved, so that nobody will look into it. */
export function lostPill(what: string, why: string): Pill {
  return pill(
    `lost:${Date.now()}`,
    "warning",
    "Could not save a report of a possible problem, so nobody looks into it",
    [`Why: ${atWords(why, 300)}`, `What was noticed: ${atWords(what, 400)}`],
  );
}

export interface RunnerDeps {
  /** The health directory: its signals, the project's entries, the lock. */
  dir: string;
  /** Where the entries about Orca go. */
  improvements: string;
  /** The Orca that runs, and the repository, for an entry. */
  orca: string;
  repository: string;
  /**
   * Validates one signal: builds its evidence, asks the validator, removes
   * the evidence. Settles soon after `abort` fires, however.
   */
  validate(
    signal: Signal,
    open: OpenEntry[],
    abort: AbortSignal,
  ): Promise<unknown>;
  /** Whether a build of `objective` runs. */
  building(objective: string): boolean;
  /** Puts a pill in the chat. False when no chat took it: it is said later. */
  say(pill: Pill): boolean;
  /** Called once the lock is taken, before anything is validated. */
  taken?(): void;
  now?: () => number;
  /** How long one validation may take. */
  limitMs?: number;
}

export const LIMIT_MS = 5 * 60_000;
/** How long a lock held elsewhere is left alone before it is tried again. */
const LOCK_RETRY_MS = 10_000;
/** A validation that failed by itself is tried again after this, `MAX_FAILURES` times in all. */
const RETRY_MS = 60_000;
const MAX_FAILURES = 2;
/** How many open entries a validator is shown, the newest. */
const OPEN_SHOWN = 40;

/** The entries of `dir`, none when it cannot be read: what is logged is no reason not to validate. */
function entriesOf(dir: string): Entry[] {
  try {
    return readEntries(dir);
  } catch {
    return [];
  }
}

/** How often at most a build that a signal waits for is looked at. */
const BUILD_LOOK_MS = 10_000;

export class HealthRunner {
  private lock: Ownership | undefined;
  private lockTried = Number.NEGATIVE_INFINITY;
  private stopped = false;
  private running:
    | { id: string; abort: AbortController; done: Promise<void> }
    | undefined;
  private readonly retryAt = new Map<string, number>();
  /** Validations whose end could not even be written, and what is left alone for that. */
  private readonly unrecorded = new Map<string, number>();
  private readonly gaveUp = new Set<string>();
  private readonly builds = new Map<
    string,
    { at: number; building: boolean }
  >();
  private seen: { stamp: string; signals: Signal[] } | undefined;

  constructor(private readonly deps: RunnerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Whether this runner is the directory's validator. */
  get holds(): boolean {
    return this.lock !== undefined;
  }
  /** The signal being validated. */
  get validating(): string | undefined {
    return this.running?.id;
  }

  /** The signals, read again only when a file of theirs was written. */
  private signals(): Signal[] {
    let stamp = "";
    try {
      const stat = fs.statSync(path.join(this.deps.dir, "signals"));
      stamp = `${stat.mtimeMs}:${stat.ino}`;
    } catch {
      return [];
    }
    if (this.seen?.stamp !== stamp)
      this.seen = { stamp, signals: readSignals(this.deps.dir) };
    return this.seen.signals;
  }

  private takeLock(): boolean {
    if (this.lock) return true;
    if (this.now() - this.lockTried < LOCK_RETRY_MS) return false;
    this.lockTried = this.now();
    try {
      this.lock = acquireOwnership(validatorLock(this.deps.dir));
    } catch (error) {
      if (error instanceof OwnershipUnavailable) return false;
      throw error;
    }
    this.deps.taken?.();
    return true;
  }

  /**
   * Looks once: says what a chat has not been told, and begins the next
   * validation when none runs. Without the lock it does nothing, and a
   * signal alone never takes it: a Pi with nothing to validate holds it
   * all the same, so that the pills stay in one chat.
   */
  tick(): void {
    if (this.stopped || !this.takeLock()) return;
    const signals = this.signals();
    for (const signal of signals) this.tell(signal);
    if (this.running) return;
    const now = this.now();
    const next = waiting(signals).find(
      (signal) =>
        !this.gaveUp.has(signal.id) &&
        (this.retryAt.get(signal.id) ?? 0) <= now &&
        !(Date.parse(signal.retry ?? "") > now) &&
        (signal.early === undefined ||
          signal.objective === undefined ||
          !this.building(signal.objective)),
    );
    if (next) this.begin(next);
  }

  /** Whether `objective` is being built, asked anew every `BUILD_LOOK_MS` at most: the answer may cost a process. */
  private building(objective: string): boolean {
    const known = this.builds.get(objective);
    if (known && this.now() - known.at < BUILD_LOOK_MS) return known.building;
    const building = this.deps.building(objective);
    this.builds.set(objective, { at: this.now(), building });
    return building;
  }

  private entryOf(
    id: string,
  ): { entry: Entry; file: string; seen: number } | undefined {
    for (const dir of [this.deps.improvements, this.deps.dir]) {
      const entry = entriesOf(dir).find((one) => one.id === id);
      if (entry)
        return {
          entry,
          file: path.join(dir, "entries", `${id}.json`),
          seen: timesSeen(entry, this.signals()),
        };
    }
    return undefined;
  }

  /** Says each pill of `signal` that is due and was not said. */
  private tell(signal: Signal): void {
    const due: [keyof NonNullable<Signal["told"]>, () => Pill][] = [];
    if (signal.taken && !signal.told?.taken)
      due.push(["taken", () => takenPill(signal)]);
    if (signal.early && !signal.result && !signal.told?.early)
      due.push(["early", () => earlyPill(signal)]);
    if (signal.result && !signal.told?.result)
      due.push([
        "result",
        () =>
          resultPill(
            signal,
            signal.result?.entry
              ? this.entryOf(signal.result.entry)
              : undefined,
          ),
      ]);
    for (const [pill, make] of due) {
      try {
        if (!this.deps.say(make())) return;
        markTold(this.deps.dir, signal.id, pill, new Date(this.now()));
      } catch {
        // Said at the next look: a pill is never worth a failure.
        return;
      }
    }
  }

  private openEntries(): OpenEntry[] {
    return [this.deps.improvements, this.deps.dir]
      .flatMap((dir) => entriesOf(dir))
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .slice(0, OPEN_SHOWN)
      .map(({ id, about, cause }) => ({ id, about, cause }));
  }

  private begin(signal: Signal): void {
    const abort = new AbortController();
    const done = this.validate(signal, abort).catch(() => {
      // Not even its failure could be written, so no file counts it: it is
      // tried once more, and then left to the next session.
      const times = (this.unrecorded.get(signal.id) ?? 0) + 1;
      this.unrecorded.set(signal.id, times);
      if (times >= MAX_FAILURES) this.gaveUp.add(signal.id);
      else this.retryAt.set(signal.id, this.now() + RETRY_MS);
    });
    this.running = { id: signal.id, abort, done };
    void done.finally(() => {
      if (this.running?.done === done) this.running = undefined;
      // The next one that waits begins now, not at the next look.
      try {
        this.tick();
      } catch {
        // The next look tries again.
      }
    });
  }

  private async validate(
    signal: Signal,
    abort: AbortController,
  ): Promise<void> {
    const { dir } = this.deps;
    const at = () => new Date(this.now());
    this.tell(takeUp(dir, signal.id, at()));
    // Logged already, by a validation that ended before it could say so:
    // that entry stands, and nobody is asked again.
    const logged = [this.deps.improvements, dir]
      .flatMap(entriesOf)
      .find((entry) => entry.seen.some((seen) => seen.signal === signal.id));
    if (logged) {
      this.tell(
        setVerdict(
          dir,
          signal.id,
          {
            verdict: "confirmed",
            summary: logged.cause,
            entry: logged.id,
            ...(logged.seen.length > 1 ? { merged: true } : {}),
          },
          at(),
        ),
      );
      return;
    }
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      abort.abort();
    }, this.deps.limitMs ?? LIMIT_MS);
    let answer: unknown;
    let failure: string | undefined;
    try {
      answer = await this.deps.validate(
        signal,
        this.openEntries(),
        abort.signal,
      );
      if (!Check(healthAnswerSchema, answer))
        failure = "its answer did not have the shape asked for";
    } catch (error) {
      failure = errorMessage(error);
    } finally {
      clearTimeout(timer);
    }
    // Stopped: the signal waits, for whoever validates next.
    if (this.stopped) return;
    if (late) {
      const minutes = Math.round((this.deps.limitMs ?? LIMIT_MS) / 60_000);
      this.tell(
        setVerdict(
          dir,
          signal.id,
          {
            verdict: "cannot-tell",
            summary: `The validator had no answer after ${minutes} minute${minutes === 1 ? "" : "s"} and was stopped`,
          },
          at(),
        ),
      );
      return;
    }
    let recorded: Signal | undefined;
    if (failure === undefined)
      try {
        recorded = this.record(signal, answer as HealthAnswer, at());
      } catch (error) {
        // An entry that cannot be written is a failure like any other.
        failure = `its result could not be recorded: ${errorMessage(error)}`;
      }
    if (recorded) return this.tell(recorded);
    if (failure !== undefined) {
      const failed =
        countFailure(dir, signal.id, new Date(this.now() + RETRY_MS)).failed ??
        1;
      if (failed < MAX_FAILURES) this.seen = undefined;
      else
        this.tell(
          setVerdict(
            dir,
            signal.id,
            {
              verdict: "cannot-tell",
              summary: `The validator failed ${failed} times: ${failure}`,
            },
            at(),
          ),
        );
    }
  }

  /** Records what the validator answered about `signal`. */
  private record(signal: Signal, answer: HealthAnswer, at: Date): Signal {
    const { dir, improvements } = this.deps;
    const summary = answer.cause.trim() || "The validator gave no reason";
    const title = titleOf(answer.title);
    if (answer.verdict === "too_early") {
      // Once more after the build, and then it stays as answered.
      if (signal.early === undefined && signal.objective !== undefined)
        return putOff(dir, signal.id, summary, at);
      return setVerdict(
        dir,
        signal.id,
        { verdict: "too-early", ...(title ? { title } : {}), summary },
        at,
      );
    }
    if (answer.verdict !== "confirmed")
      return setVerdict(
        dir,
        signal.id,
        {
          verdict:
            answer.verdict === "not_a_problem"
              ? "not-a-problem"
              : "cannot-tell",
          ...(title ? { title } : {}),
          summary,
        },
        at,
      );
    const held = answer.guess === "no_guess" ? undefined : answer.guess;
    const same = answer.same_as.trim();
    const about: About = answer.owner === "none" ? "project" : answer.owner;
    // The deep pass sets up this repository: it fixes nothing that is Orca's.
    // An entry keeps the fix it was written with: a signal whose validation
    // names another is not merged into it, and gets an entry of its own.
    const fix = answer.fix === "setup" ? ("setup" as const) : undefined;
    // When it was merged is read with the entry's lock held.
    const merging = () => new Date(this.now());
    const merged = same
      ? (mergeEntry(improvements, same, signal, held, merging, fix) ??
        mergeEntry(dir, same, signal, held, merging, fix))
      : undefined;
    const entry =
      merged ??
      writeEntry(
        about === "orca" ? improvements : dir,
        signal,
        {
          about,
          title: title || "A problem the validator did not name",
          cause: summary,
          improvement: answer.improvement.trim(),
          ...(answer.size === "none" ? {} : { size: answer.size }),
          ...(fix && about !== "orca" ? { fix } : {}),
          evidence: answer.evidence,
          confidence: answer.confidence,
          orca: this.deps.orca,
          repository: this.deps.repository,
          ...(signal.objective ? { objective: signal.objective } : {}),
        },
        held,
        at,
      );
    return setVerdict(
      dir,
      signal.id,
      {
        verdict: "confirmed",
        summary: merged ? merged.cause : summary,
        entry: entry.id,
        ...(merged ? { merged: true } : {}),
      },
      at,
    );
  }

  /**
   * Ends the validator: what runs is stopped and waited for, and the lock
   * is let go. The signal it worked on still waits.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    const running = this.running;
    running?.abort.abort();
    try {
      await running?.done;
    } finally {
      this.lock?.release();
      this.lock = undefined;
    }
  }
}
