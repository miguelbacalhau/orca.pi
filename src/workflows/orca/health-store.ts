import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import { Check } from "typebox/value";
import { withLock } from "../../core/execution/api.ts";
import { atomicText } from "./store.ts";

/**
 * Health's records: the signals agents and Orca file about a possible
 * problem, the entries a validator confirmed, and the marks of what the
 * user decided about one. Every function works on the directory it is given
 * and nothing else. A signal is one file under `signals/`, an entry one
 * under `entries/`, a mark one under `marks/`; whatever changes a file that
 * exists holds the directory's lock, since several Pi write here at once.
 * Nothing of it is ever inside a checkout.
 */

/**
 * The version of a signal, an entry and a mark: one of another is left
 * unread, and counted (`readRecords`), never migrated.
 */
export const HEALTH_VERSION = 3;

/** Where the health of the repository stored at `storage` (`.orca/pi`) is kept. */
export function healthDir(storage: string): string {
  return path.join(storage, "health");
}
/**
 * The same for a directory no bare layout holds, keyed as its log root is:
 * by the Git common directory, or by where the session started.
 */
export function outsideHealthDir(home: string, key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return path.join(home, ".orca", "health", hash);
}
/** Where confirmed problems of Orca itself are kept, whatever project showed them. */
export function improvementsDir(home: string): string {
  return path.join(home, ".orca", "improvements");
}
/** The lock of the one validator of a health directory. */
export function validatorLock(dir: string): string {
  return path.join(dir, "validator");
}
/** Where a validation's throwaway evidence folders are made. */
export function evidenceRoot(dir: string): string {
  return path.join(dir, "evidence");
}

const text = Type.String({ minLength: 1 });
const verdictSchema = Type.Union([
  Type.Literal("confirmed"),
  Type.Literal("not-a-problem"),
  Type.Literal("cannot-tell"),
  Type.Literal("too-early"),
]);
export type Verdict = Static<typeof verdictSchema>;
/** Where a confirmed problem is to be fixed. */
const aboutSchema = Type.Union([
  Type.Literal("orca"),
  Type.Literal("project"),
  Type.Literal("environment"),
  Type.Literal("user"),
]);
export type About = Static<typeof aboutSchema>;
const sizeSchema = Type.Union([
  Type.Literal("small"),
  Type.Literal("medium"),
  Type.Literal("large"),
]);
export type Size = Static<typeof sizeSchema>;

export const signalSchema = Type.Object(
  {
    version: Type.Literal(HEALTH_VERSION),
    id: text,
    at: text,
    /** Who noticed: a session's model, a build's agent in its reply, or Orca itself. */
    from: Type.Object(
      {
        kind: Type.Union([
          Type.Literal("session"),
          Type.Literal("agent"),
          Type.Literal("orca"),
        ]),
        /** The id of the Pi session that filed it. */
        session: Type.Optional(text),
        /** That session's conversation file, for the validator to read. */
        conversation: Type.Optional(text),
        /** The stage of the agent, or what of Orca noticed. */
        stage: Type.Optional(text),
      },
      { additionalProperties: false },
    ),
    objective: Type.Optional(text),
    phase: Type.Optional(text),
    what: text,
    where: Type.Optional(text),
    /** What the noticer took for the cause: a guess, never more. */
    guess: Type.Optional(text),
    /** What makes an Orca-made signal the same as an earlier one. */
    key: Type.Optional(text),
    /** How often it was seen, and when last. */
    count: Type.Integer({ minimum: 1 }),
    last: text,
    /** A validation of it began. */
    taken: Type.Optional(text),
    /** How often a validation of it failed by itself. */
    failed: Type.Optional(Type.Integer({ minimum: 1 })),
    /** Not before this is it validated again, after a failure. */
    retry: Type.Optional(Type.String()),
    /** It was once too early to tell: it is validated once more, after the build. */
    early: Type.Optional(
      Type.Object(
        { at: text, summary: Type.String() },
        { additionalProperties: false },
      ),
    ),
    result: Type.Optional(
      Type.Object(
        {
          at: text,
          verdict: verdictSchema,
          /** What was looked into, in a line a person reads; a validator gave it. */
          title: Type.Optional(text),
          summary: Type.String(),
          /** The entry it became, or was merged into. */
          entry: Type.Optional(text),
          merged: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    /** Which of its pills a chat got already, so none is shown twice. */
    told: Type.Optional(
      Type.Object(
        {
          taken: Type.Optional(text),
          early: Type.Optional(text),
          result: Type.Optional(text),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type Signal = Static<typeof signalSchema>;

const seenSchema = Type.Object(
  {
    signal: text,
    at: text,
    what: text,
    where: Type.Optional(text),
    /** The noticer's guess, kept as one, and whether it held. */
    guess: Type.Optional(text),
    guessHeld: Type.Optional(
      Type.Union([
        Type.Literal("yes"),
        Type.Literal("partly"),
        Type.Literal("no"),
      ]),
    ),
  },
  { additionalProperties: false },
);
export const entrySchema = Type.Object(
  {
    version: Type.Literal(HEALTH_VERSION),
    id: text,
    at: text,
    updated: text,
    about: aboutSchema,
    /**
     * What goes wrong for the user, in a plain sentence of at most ten words:
     * the one line every surface shows of it. No path and no identifier.
     */
    title: text,
    cause: text,
    improvement: Type.String(),
    size: Type.Optional(sizeSchema),
    /** The cause is the setup script or the checks: the doctor's deep pass fixes it. */
    fix: Type.Optional(Type.Literal("setup")),
    evidence: Type.Array(Type.String()),
    confidence: Type.Optional(Type.Number()),
    /** The Orca that ran when it was confirmed. */
    orca: Type.String(),
    /** The repository that showed it. */
    repository: Type.String(),
    objective: Type.Optional(text),
    /** Every signal that came to this cause. */
    seen: Type.Array(seenSchema, { minItems: 1 }),
  },
  { additionalProperties: false },
);
export type Entry = Static<typeof entrySchema>;

/**
 * What the user decided about an entry or a live issue, by its id, and for
 * a live issue what a chat was told of it. A live issue itself is computed
 * and never stored: its mark names the `state` it was made for, and counts
 * for that state alone.
 */
export const markSchema = Type.Object(
  {
    version: Type.Literal(HEALTH_VERSION),
    id: text,
    decided: Type.Optional(
      Type.Object(
        {
          state: Type.Union([Type.Literal("done"), Type.Literal("dismissed")]),
          at: text,
          /** The state of the live issue it was decided for. */
          bound: Type.Optional(Type.String()),
          /** What was done about it, as the objective that fixes it. */
          note: Type.Optional(text),
        },
        { additionalProperties: false },
      ),
    ),
    /** The state of a live issue whose line a chat got, and the claim of whoever said it. */
    told: Type.Optional(
      Type.Object(
        { state: Type.String(), at: text, claim: text },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type Mark = Static<typeof markSchema>;
export type Decided = NonNullable<Mark["decided"]>;

/** What a noticer says, bounded as it is filed. */
export interface Noticed {
  from: Signal["from"];
  objective?: string;
  phase?: string;
  what: string;
  where?: string;
  guess?: string;
  key?: string;
}

const LIMITS = { what: 2000, where: 500, guess: 1000 } as const;
const cut = (value: string | undefined, limit: number): string | undefined => {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
};
const defined = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as T;

/**
 * Throws when `dir` or a folder Orca writes in it is a link: it could lead
 * into a checkout, and nothing of health is written through one.
 */
export function assertPlain(dir: string): void {
  for (const folder of [
    dir,
    signalsDir(dir),
    entriesDir(dir),
    marksDir(dir),
    evidenceRoot(dir),
  ]) {
    let link = false;
    try {
      link = fs.lstatSync(folder).isSymbolicLink();
    } catch {
      // Not there yet: it is made as a directory.
    }
    if (link)
      throw new Error(`${folder} is a link: health writes through none`);
  }
}

/** The longest a change of the records waits for another process's, which takes milliseconds. */
const LOCK_WAIT_MS = 300;
const signalsDir = (dir: string) => path.join(dir, "signals");
const entriesDir = (dir: string) => path.join(dir, "entries");
const marksDir = (dir: string) => path.join(dir, "marks");
/**
 * An id of a live issue has what no file's name may: it is encoded. Such an
 * id is the same in every version (`checks`, `setup`), so the version is in
 * the name: a mark an Orca of another version left stays unread where it
 * is, and is in the way of none of ours.
 */
const markFile = (dir: string, id: string) =>
  path.join(marksDir(dir), `${encodeURIComponent(id)}.v${HEALTH_VERSION}.json`);
const signalFile = (dir: string, id: string) =>
  path.join(signalsDir(dir), `${id}.json`);
const entryFile = (dir: string, id: string) =>
  path.join(entriesDir(dir), `${id}.json`);
const locked = <T>(
  dir: string,
  act: () => T extends Promise<unknown> ? never : T,
) => {
  assertPlain(dir);
  // Whoever files is a build or a conversation: neither waits long for this.
  return withLock(
    path.join(dir, "lock"),
    "Health records are busy",
    act,
    LOCK_WAIT_MS,
  );
};

/**
 * Whether `dir`, links resolved as far as it exists, lies in a checkout
 * that could stage it: a home directory that is itself a repository, or a
 * link that leads into one. Nothing of health is written to such a place.
 */
export function insideCheckout(dir: string): boolean {
  let at = path.resolve(dir);
  const rest: string[] = [];
  for (;;) {
    try {
      at = path.join(fs.realpathSync(at), ...rest);
      break;
    } catch {
      const up = path.dirname(at);
      if (up === at) break;
      rest.unshift(path.basename(at));
      at = up;
    }
  }
  for (let up = path.dirname(at); ; up = path.dirname(up)) {
    if (fs.existsSync(path.join(up, ".git"))) return true;
    if (up === path.dirname(up)) return false;
  }
}

/** An id that sorts by time and is safe as a file's name. */
function newId(prefix: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:T]|\..*$/g, "");
  return `${prefix}-${stamp}-${randomUUID().slice(0, 8)}`;
}

/** Files that did not read: of another version of Orca, or broken. */
export interface Unread {
  version: number;
  broken: number;
}

/**
 * The records of `folder` that read under `schema`, oldest first, and how
 * many files did not: those that say another version, and the broken ones.
 */
function readAll<T extends TSchema>(
  folder: string,
  schema: T,
  /** The file a record is kept in. One under another name, a copy, counts as broken. */
  fileOf: (record: Static<T>) => string,
): { records: Static<T>[]; unread: Unread } {
  const unread: Unread = { version: 0, broken: 0 };
  let names: string[];
  try {
    names = fs.readdirSync(folder).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { records: [], unread };
    throw error;
  }
  const records: Static<T>[] = [];
  for (const name of names.sort()) {
    let value: unknown;
    try {
      value = JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"));
    } catch {
      unread.broken++;
      continue;
    }
    if (Check(schema, value)) {
      // A record under a name that is not its own stands for nothing.
      if (path.basename(fileOf(value as Static<T>)) === name)
        records.push(value as Static<T>);
      else unread.broken++;
    } else if (
      typeof value === "object" &&
      value !== null &&
      "version" in value &&
      value.version !== HEALTH_VERSION
    )
      unread.version++;
    else unread.broken++;
  }
  return { records, unread };
}

/** Every signal of `dir`, oldest first. One of another version is not among them. */
export function readSignals(dir: string): Signal[] {
  // An id's stamp has the second only: within one, the time decides.
  return allSignals(dir).records.sort((a, b) => a.at.localeCompare(b.at));
}
/** Every entry of `dir`, oldest first. */
export function readEntries(dir: string): Entry[] {
  return allEntries(dir).records;
}
const allSignals = (dir: string) =>
  readAll(signalsDir(dir), signalSchema, ({ id }) => signalFile(dir, id));
const allEntries = (dir: string) =>
  readAll(entriesDir(dir), entrySchema, ({ id }) => entryFile(dir, id));
/** Every mark of `dir`, by the id of what it is about. */
export function readMarks(dir: string): Map<string, Mark> {
  return new Map(allMarks(dir).records.map((mark) => [mark.id, mark]));
}
/** The marks of `dir`, each in the file its id names. */
const allMarks = (dir: string) =>
  readAll(marksDir(dir), markSchema, ({ id }) => markFile(dir, id));
/** The mark of `id` from its own file: undefined when there is none, and it throws for one that does not read. */
function readMark(dir: string, id: string): Mark | undefined {
  const file = markFile(dir, id);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  // One that does not read is of another version of Orca: it is not ours to replace.
  if (!Check(markSchema, value) || value.id !== id)
    throw new Error(`The mark of ${id} does not read: ${file}`);
  return value;
}
/**
 * All of `dir` in one read, and how many of its files did not read: those
 * of another version of Orca, and broken ones. They are neither shown nor
 * touched.
 */
export function readRecords(dir: string): {
  signals: Signal[];
  entries: Entry[];
  marks: Map<string, Mark>;
  unread: Unread;
} {
  const signals = allSignals(dir);
  const entries = allEntries(dir);
  const marks = allMarks(dir);
  return {
    signals: signals.records.sort((a, b) => a.at.localeCompare(b.at)),
    entries: entries.records,
    marks: new Map(marks.records.map((mark) => [mark.id, mark])),
    unread: {
      version:
        signals.unread.version + entries.unread.version + marks.unread.version,
      broken:
        signals.unread.broken + entries.unread.broken + marks.unread.broken,
    },
  };
}
export function readSignal(dir: string, id: string): Signal | undefined {
  try {
    const value: unknown = JSON.parse(
      fs.readFileSync(signalFile(dir, id), "utf8"),
    );
    return Check(signalSchema, value) && value.id === id ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeSignal(dir: string, signal: Signal): Signal {
  atomicText(
    signalFile(dir, signal.id),
    `${JSON.stringify(signal, null, 2)}\n`,
  );
  return signal;
}
function changeSignal(
  dir: string,
  id: string,
  change: (signal: Signal) => Signal,
): Signal {
  return locked(dir, () => {
    const signal = readSignal(dir, id);
    if (!signal) throw new Error(`No health signal ${id}`);
    return writeSignal(dir, change(signal));
  });
}

/**
 * Files what was noticed, which is all a noticer does. With a `key`, one
 * that was filed under it before is only counted again, answered or not: a
 * build that retries all night leaves one signal.
 */
export function fileSignal(
  dir: string,
  noticed: Noticed,
  now = new Date(),
): Signal {
  const at = now.toISOString();
  const what = cut(noticed.what, LIMITS.what);
  if (!what) throw new Error("A health signal says what was seen");
  return locked(dir, () => {
    const known =
      noticed.key === undefined
        ? undefined
        : readSignals(dir).find((signal) => signal.key === noticed.key);
    if (known)
      return writeSignal(dir, {
        ...known,
        count: known.count + 1,
        // Whoever waited for the lock may have seen it before the last one.
        last: at > known.last ? at : known.last,
      });
    return writeSignal(
      dir,
      defined({
        version: HEALTH_VERSION,
        id: newId("S", now),
        at,
        from: defined({ ...noticed.from }),
        objective: noticed.objective,
        phase: noticed.phase,
        what,
        where: cut(noticed.where, LIMITS.where),
        guess: cut(noticed.guess, LIMITS.guess),
        key: noticed.key,
        count: 1,
        last: at,
      }) as Signal,
    );
  });
}

/** The signals no validation has answered yet, oldest first. */
export function waiting(signals: readonly Signal[]): Signal[] {
  return signals.filter((signal) => signal.result === undefined);
}

/** Notes that a validation of `id` began. */
export function takeUp(dir: string, id: string, now = new Date()): Signal {
  return changeSignal(dir, id, (signal) => ({
    ...signal,
    taken: now.toISOString(),
  }));
}
/** Notes that a validation of `id` failed by itself, which is no answer. */
export function countFailure(dir: string, id: string, retry?: Date): Signal {
  return changeSignal(dir, id, (signal) => ({
    ...signal,
    failed: (signal.failed ?? 0) + 1,
    ...(retry ? { retry: retry.toISOString() } : {}),
  }));
}
/** Has `id` wait for one more validation, after its objective's build. */
export function putOff(
  dir: string,
  id: string,
  summary: string,
  now = new Date(),
): Signal {
  return changeSignal(dir, id, (signal) => ({
    ...signal,
    early: { at: now.toISOString(), summary },
  }));
}
/** Records what the validation of `id` came to. */
export function setVerdict(
  dir: string,
  id: string,
  result: Omit<NonNullable<Signal["result"]>, "at">,
  now = new Date(),
): Signal {
  return changeSignal(dir, id, (signal) => ({
    ...signal,
    result: defined({ ...result, at: now.toISOString() }),
  }));
}
/** Notes that a chat was shown the `pill` of `id`. */
export function markTold(
  dir: string,
  id: string,
  pill: keyof NonNullable<Signal["told"]>,
  now = new Date(),
): Signal {
  return changeSignal(dir, id, (signal) => ({
    ...signal,
    told: { ...signal.told, [pill]: now.toISOString() },
  }));
}

/** What a validator found, for an entry of its own. */
export type Confirmed = Pick<
  Entry,
  | "about"
  | "title"
  | "cause"
  | "improvement"
  | "evidence"
  | "orca"
  | "repository"
> &
  Partial<Pick<Entry, "size" | "confidence" | "objective" | "fix">>;

const seenOf = (
  signal: Signal,
  guessHeld: Static<typeof seenSchema>["guessHeld"],
): Static<typeof seenSchema> =>
  defined({
    signal: signal.id,
    at: signal.at,
    what: signal.what,
    where: signal.where,
    guess: signal.guess,
    guessHeld: signal.guess === undefined ? undefined : guessHeld,
  });

/** Writes a confirmed problem as a new entry of `dir`, which `signal` led to. */
export function writeEntry(
  dir: string,
  signal: Signal,
  confirmed: Confirmed,
  guessHeld?: Static<typeof seenSchema>["guessHeld"],
  now = new Date(),
): Entry {
  const at = now.toISOString();
  const entry = defined({
    version: HEALTH_VERSION,
    id: newId("H", now),
    at,
    updated: at,
    ...confirmed,
    seen: [seenOf(signal, guessHeld)],
  }) as Entry;
  if (!Check(entrySchema, entry)) throw new Error("Invalid health entry");
  assertPlain(dir);
  atomicText(entryFile(dir, entry.id), `${JSON.stringify(entry, null, 2)}\n`);
  return entry;
}

/**
 * Adds `signal` to the entry `id` of `dir`, whose cause it shares, in place
 * of an entry of its own. Undefined when `dir` has no such entry, and when
 * its validation named a `fix` the entry does not have: what fixes an entry
 * never changes, so that what a screen showed of it is what a key runs, and
 * the signal gets an entry of its own.
 */
export function mergeEntry(
  dir: string,
  id: string,
  signal: Signal,
  guessHeld?: Static<typeof seenSchema>["guessHeld"],
  now: Date | (() => Date) = () => new Date(),
  fix?: Entry["fix"],
): Entry | undefined {
  return locked(dir, () => {
    const entry = readEntries(dir).find((one) => one.id === id);
    if (!entry) return undefined;
    // One about Orca is no repository's to set up, whatever was named.
    if (fix && fix !== entry.fix && entry.about !== "orca") return undefined;
    // The time is taken with the lock held: no mark written before is later.
    const at = (typeof now === "function" ? now() : now).toISOString();
    const merged: Entry = {
      ...entry,
      updated: at > entry.updated ? at : entry.updated,
      seen: entry.seen.some((one) => one.signal === signal.id)
        ? entry.seen
        : [...entry.seen, seenOf(signal, guessHeld)],
    };
    atomicText(entryFile(dir, id), `${JSON.stringify(merged, null, 2)}\n`);
    return merged;
  });
}

/** How often the cause of `entry` was seen, a repeated signal counted each time. */
export function timesSeen(entry: Entry, signals: readonly Signal[]): number {
  return entry.seen.reduce(
    (sum, seen) =>
      sum + (signals.find((signal) => signal.id === seen.signal)?.count ?? 1),
    0,
  );
}

/** Changes the mark of `id` under the lock; a mark that says nothing any more is removed. */
function changeMark(
  dir: string,
  id: string,
  change: (mark: Mark) => Mark | undefined,
): Mark | undefined {
  return locked(dir, () => {
    const file = markFile(dir, id);
    const next = change(readMark(dir, id) ?? { version: HEALTH_VERSION, id });
    if (next === undefined) return undefined;
    if (next.decided === undefined && next.told === undefined) {
      fs.rmSync(file, { force: true });
      return undefined;
    }
    atomicText(file, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

/**
 * Records what the user decided about `id`: an entry is done or dismissed,
 * a live issue dismissed for the state it is in (`bound`).
 */
export function decide(
  dir: string,
  id: string,
  decided: Omit<Decided, "at">,
  now?: Date,
  /**
   * What the caller saw decided when it began (`at`, null for nothing):
   * with it, a decision made since stands and false comes back.
   */
  was?: string | null,
): boolean {
  let done = false;
  // The time is taken with the lock held, so no mark is older than it says.
  changeMark(dir, id, (mark) => {
    if (was !== undefined && (mark.decided?.at ?? null) !== was)
      return undefined;
    done = true;
    return {
      ...mark,
      decided: defined({ ...decided, at: (now ?? new Date()).toISOString() }),
    };
  });
  return done;
}
/** Takes back what the user decided about `id`. False when nothing was. */
export function reopen(dir: string, id: string): boolean {
  let was = false;
  changeMark(dir, id, ({ decided, ...mark }) => {
    was = decided !== undefined;
    return was ? mark : undefined;
  });
  return was;
}
/**
 * Whether the caller is the one to tell a chat that the live issue `id` is
 * in `state`, which it saw at `seen`: true once per state, whichever Pi
 * asks first, and never for what another Pi claimed since. The claim comes
 * back, to give it back by; undefined when it is another's.
 */
export function claimTold(
  dir: string,
  id: string,
  state: string,
  when: { seen?: Date; now?: Date } = {},
): string | undefined {
  let mine: string | undefined;
  changeMark(dir, id, (mark) => {
    if (mark.told?.state === state) return undefined;
    // A newer look than the caller's told another state: that one stands.
    if (when.seen && mark.told && mark.told.at > when.seen.toISOString())
      return undefined;
    // The time is taken with the lock held, as that of a decision is.
    mine = `${(when.now ?? new Date()).toISOString()} ${randomUUID().slice(0, 8)}`;
    return { ...mark, told: { state, at: mine.slice(0, 24), claim: mine } };
  });
  return mine;
}
/** Gives back the claim `claim` that came to nothing: no chat took its line. One made since stays. */
export function unclaimTold(dir: string, id: string, claim: string): void {
  changeMark(dir, id, ({ told, ...mark }) =>
    told?.claim === claim ? mark : undefined,
  );
}
/**
 * Removes the marks of live issues that are gone: `live` are the ids there
 * were when the facts were read, at `asOf`, and `isLive` says which marks
 * are of a live issue at all. One that comes back is told and shown as new.
 * A mark written since `asOf` is of an issue another Pi saw come back
 * meanwhile, and stays.
 */
export function settleMarks(
  dir: string,
  live: ReadonlySet<string>,
  isLive: (id: string) => boolean,
  asOf: Date,
): void {
  const seen = asOf.toISOString();
  const gone = () =>
    [...readMarks(dir).values()]
      .filter(
        ({ id, decided, told }) =>
          isLive(id) &&
          !live.has(id) &&
          !((decided?.at ?? "") >= seen) &&
          !((told?.at ?? "") >= seen),
      )
      .map(({ id }) => id);
  // Mostly there is none, and then no lock is taken and no folder made.
  if (!gone().length) return;
  locked(dir, () => {
    for (const id of gone()) fs.rmSync(markFile(dir, id), { force: true });
  });
}

/**
 * Files a signal for whoever only notes it in passing: a build, which a
 * health record that cannot be written must never fail or hold up.
 */
export function noteHealth(dir: string, noticed: Noticed): void {
  try {
    fileSignal(dir, noticed);
  } catch {
    // The build goes on; what was noticed is lost.
  }
}
