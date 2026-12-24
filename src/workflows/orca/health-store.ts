import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import { Check } from "typebox/value";
import { withLock } from "../../core/execution/api.ts";
import { atomicText } from "./store.ts";

/**
 * Health's records: the signals agents and Orca file about a possible
 * problem, and the entries a validator confirmed. Every function works on
 * the directory it is given and nothing else. A signal is one file under
 * `signals/`, an entry one under `entries/`; whatever changes a file that
 * exists holds the directory's lock, since several Pi write here at once.
 * Nothing of it is ever inside a checkout.
 */

/** The version of a signal and of an entry: one of another is left unread, by name. */
export const HEALTH_VERSION = 1;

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
    cause: text,
    improvement: Type.String(),
    size: Type.Optional(sizeSchema),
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

/** The records of `folder` that read under `schema`, oldest first, and the files that do not. */
function readAll<T extends TSchema>(
  folder: string,
  schema: T,
): { records: Static<T>[]; unread: string[] } {
  let names: string[];
  try {
    names = fs.readdirSync(folder).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { records: [], unread: [] };
    throw error;
  }
  const records: Static<T>[] = [];
  const unread: string[] = [];
  for (const name of names.sort()) {
    try {
      const value: unknown = JSON.parse(
        fs.readFileSync(path.join(folder, name), "utf8"),
      );
      if (Check(schema, value)) records.push(value as Static<T>);
      else unread.push(name);
    } catch {
      unread.push(name);
    }
  }
  return { records, unread };
}

/** Every signal of `dir`, oldest first. One of another version is not among them. */
export function readSignals(dir: string): Signal[] {
  // An id's stamp has the second only: within one, the time decides.
  return readAll(signalsDir(dir), signalSchema).records.sort((a, b) =>
    a.at.localeCompare(b.at),
  );
}
/** Every entry of `dir`, oldest first. */
export function readEntries(dir: string): Entry[] {
  return readAll(entriesDir(dir), entrySchema).records;
}
export function readSignal(dir: string, id: string): Signal | undefined {
  try {
    const value: unknown = JSON.parse(
      fs.readFileSync(signalFile(dir, id), "utf8"),
    );
    return Check(signalSchema, value) ? value : undefined;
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
      return writeSignal(dir, { ...known, count: known.count + 1, last: at });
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
  "about" | "cause" | "improvement" | "evidence" | "orca" | "repository"
> &
  Partial<Pick<Entry, "size" | "confidence" | "objective">>;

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
 * of an entry of its own. Undefined when `dir` has no such entry.
 */
export function mergeEntry(
  dir: string,
  id: string,
  signal: Signal,
  guessHeld?: Static<typeof seenSchema>["guessHeld"],
  now = new Date(),
): Entry | undefined {
  return locked(dir, () => {
    const entry = readEntries(dir).find((one) => one.id === id);
    if (!entry) return undefined;
    const merged: Entry = {
      ...entry,
      updated: now.toISOString(),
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
