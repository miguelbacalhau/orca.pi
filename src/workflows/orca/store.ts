import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import {
  durableAppend,
  durableDirectory,
  type Exec,
  holderOf,
  probeOwnership,
  syncDirectory,
} from "../../core/execution/api.ts";
import { locateRepo } from "../../core/worktree/api.ts";
import {
  acceptedCheckSchema,
  assertVersion,
  type Brief,
  briefSchema,
  declineSchema,
  identifier,
  optionsSchema,
  recordedReviewSchema,
  VERSION,
  validate,
} from "./contracts.ts";

export interface Repository {
  commonDir: string;
  root: string;
  storage: string;
}
/** Thrown by `repository` where there is no layout it can work in. */
export class NoLayout extends Error {}
/**
 * Thrown by `repository` in a conventional checkout `/git worktree init` could
 * convert: no layout yet rather than a broken one.
 */
export class NotBareLayout extends NoLayout {
  constructor(reason: string) {
    super(reason);
    this.name = "NotBareLayout";
  }
}
export async function repository(exec: Exec, cwd: string): Promise<Repository> {
  const location = await locateRepo(exec, cwd);
  if (location.kind === "none")
    throw location.convertible
      ? new NotBareLayout(location.reason)
      : new NoLayout(location.reason);
  return repositoryAt(fs.realpathSync(location.commonDir));
}
/** The repository whose real common directory is `commonDir`. */
export function repositoryAt(commonDir: string): Repository {
  const root = path.dirname(commonDir);
  return { commonDir, root, storage: storageOf(root) };
}
/** Where Orca keeps its records of the repository at `root`. */
export function storageOf(root: string): string {
  return path.join(root, ".orca", "pi");
}
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function id(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}
/**
 * Writes `file` whole or not at all. `before` is called once all is ready,
 * with nothing left but the rename: it throws to keep what is there. `placed`
 * is called right after the rename, whatever fails then.
 */
export function atomicText(
  file: string,
  value: string,
  before?: () => void,
  placed?: () => void,
): void {
  durableDirectory(path.dirname(file));
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, value);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    before?.();
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  fs.renameSync(temporary, file);
  placed?.();
  syncDirectory(path.dirname(file));
}
export function writeJson(file: string, value: unknown): void {
  atomicText(file, `${JSON.stringify(value, null, 2)}\n`);
}
export function readJson<T extends TSchema>(
  file: string,
  schema: T,
): Static<T> {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Corrupt or unreadable artifact ${file}: ${String(error)}`);
  }
  assertVersion(value, file);
  try {
    return validate(schema, value, file);
  } catch (error) {
    throw new Error(`Corrupt or unreadable artifact ${file}: ${String(error)}`);
  }
}
export function briefDigest(brief: Brief): string {
  return digest({
    id: brief.id,
    revision: brief.revision,
    content: brief.content,
    research: brief.research,
  });
}
export const manifestSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    promptVersion: Type.Literal(VERSION),
    id: identifier,
    repository: Type.String(),
    root: Type.String(),
    directory: Type.String(),
    createdAt: Type.String(),
    brief: briefSchema,
    briefDigest: Type.String(),
    options: optionsSchema,
    baseCommit: Type.String({ pattern: "^[a-f0-9]{40,64}$" }),
    targetRef: Type.String(),
    launchDigest: Type.String(),
  },
  { additionalProperties: false },
);
export type Manifest = Static<typeof manifestSchema>;
export const eventSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    at: Type.String(),
    type: Type.String(),
    data: Type.Unknown(),
  },
  { additionalProperties: false },
);
export type OrcaEvent = Static<typeof eventSchema>;
const string = Type.String();
const payloadSchemas: Record<string, TSchema> = {
  "check-output": Type.Object({ check: string, directory: string }),
  // What a final acceptance's checks with paths read at its tip, and which
  // of them it does not run, with what had been red until then; then which were
  // green there, on what.
  "final-inputs": Type.Object({
    inputs: Type.Record(string, string),
    notRun: Type.Array(
      Type.Object({
        id: string,
        // The acceptance commands that are the very same command.
        also: Type.Optional(Type.Array(string)),
        why: string,
      }),
    ),
    red: Type.Optional(Type.Array(string)),
  }),
  // Each result of a final acceptance's checks as its command ended, in the
  // first run (`final`) or the second (`final-again`): the first record that
  // the command ran, with where its output is. And before the second run,
  // the red checks that are run once more.
  "final-ran": Type.Object({
    suite: string,
    result: Type.Object({ id: string, ok: Type.Boolean(), detail: string }),
  }),
  "final-again": Type.Object({ ids: Type.Array(string) }),
  "final-green": Type.Object({
    commit: string,
    checks: Type.Array(
      Type.Object({ id: string, line: string, inputs: string }),
    ),
  }),
  // What the implementer of each done phase said, turn by turn, as a final
  // acceptance hands it to its inspector: read once per attempt, before the
  // inspection.
  "builder-reports": Type.Object({
    reports: Type.Array(
      Type.Object({
        phase: string,
        title: string,
        turns: Type.Array(Type.Object({ turn: string, reported: string })),
      }),
    ),
  }),
  // The inspector left the worktree other than it was checked: what was there
  // is on `ref`, all of it, and from here on the worktree only has to go back.
  // `step` is the inspection that did; one of generation 8 or before had none.
  "inspection-restored": Type.Object({
    ref: string,
    commit: string,
    staged: Type.Optional(string),
    step: Type.Optional(string),
  }),
  // What a build put to whoever decides for it, each time it did, bound to the
  // step and the tree it is about; and what was decided, before any effect.
  "decision-asked": Type.Object({
    id: string,
    step: string,
    title: string,
    options: Type.Optional(
      Type.Array(
        Type.Object({
          id: string,
          label: string,
          needs: Type.Optional(Type.Array(string)),
        }),
      ),
    ),
    tree: Type.Optional(string),
  }),
  "decision-made": Type.Object({
    id: string,
    option: Type.Optional(string),
    answer: Type.Optional(string),
    finding: Type.Optional(string),
    reason: Type.String({ minLength: 1 }),
    behavior: Type.Boolean(),
    by: Type.Union([Type.Literal("conversation"), Type.Literal("default")]),
    // What the fix phase of a final acceptance is to be for.
    open: Type.Optional(Type.Array(string)),
  }),
  "step-resume": Type.Object({
    id: string,
    input: string,
    exhausted: Type.Integer({ minimum: 1 }),
  }),
  // An attempt of a step queued for the repository's checks, and its turn came.
  // One that ended in between ran nothing, and is not counted. No new generation:
  // this build reads the attempts without them, and refusing those costs more
  // than the error an older build gives on a journal that has them.
  "checks-wait": Type.Object({ id: string, input: string }),
  "checks-turn": Type.Object({ id: string, input: string }),
  // The provider failed an agent, and `until` it is not asked again. An attempt
  // of a step that met an outage is not counted, unless `outage-over` says that
  // it went on and failed by itself. `waits` counts the waits in a row,
  // this one included, and `doubtful` those of them for what may not pass: a
  // resume goes on from there.
  outage: Type.Object({
    id: string,
    input: string,
    attempt: Type.Integer(),
    since: string,
    until: string,
    waits: Type.Integer({ minimum: 1 }),
    doubtful: Type.Integer({ minimum: 0 }),
  }),
  "outage-over": Type.Object({
    id: string,
    input: string,
    attempt: Type.Integer(),
  }),
  // What the attempt proves baselines against. No new generation either: one
  // without it asks git when it resumes.
  base: Type.Union([
    Type.Object({ commit: string }),
    Type.Object({ none: string }),
  ]),
  "partial-work": Type.Object({ key: string, identity: string }),
  // A baseline comparison, by its digest, that failed and has a try left.
  "comparison-failed": Type.Object({ id: string }),
  "step-retry": Type.Object({
    id: string,
    attempt: Type.Integer(),
    at: string,
    // Why, for whoever reads the journal.
    error: Type.Optional(string),
  }),
  candidate: Type.Object({
    id: string,
    head: string,
    tree: string,
    bytes: string,
  }),
  workflow: Type.Object({
    id: identifier,
    journalFile: string,
    metadataFile: string,
  }),
  "workflow-lineage": Type.Object({ id: string, directory: string }),
  stage: Type.Object({ key: string, stage: string, cwd: string }),
  "stage-completed": Type.Object({ key: string, digest: string }),
  provision: Type.Object({
    key: string,
    cwd: string,
    arrival: string,
    outcome: string,
    stamped: Type.Union([Type.Boolean(), Type.Null()]),
    rc: Type.Union([Type.Integer(), Type.Null()]),
    seconds: Type.Union([Type.Integer(), Type.Null()]),
    secrets: Type.Array(Type.Object({ path: string, outcome: string })),
    warning: Type.Union([string, Type.Null()]),
  }),
  "already-satisfied": Type.Object({ key: string, commit: string }),
  committed: Type.Object({ key: string, commit: string, tree: string }),
  review: Type.Object({
    key: string,
    round: Type.Integer({ minimum: 0 }),
    tree: string,
    bytes: string,
    message: string,
    previous: recordedReviewSchema,
    findings: recordedReviewSchema.properties.findings,
    checks: Type.Array(
      Type.Object({ id: string, ok: Type.Boolean(), detail: string }),
    ),
    // Absent in journals written before repairs could decline findings.
    declines: Type.Optional(Type.Array(declineSchema)),
    // The red checks that gated the round; absent when none did.
    gating: Type.Optional(Type.Array(string)),
    // A loop round after the minor pass, or without a change: checked, and no
    // reviewer asked.
    unreviewed: Type.Optional(Type.Boolean()),
    // A round over the tree of the one before, whose review it took over.
    reused: Type.Optional(Type.Boolean()),
  }),
  // The ruling at a loop phase's stop point (`ReviewPolicy`).
  ruling: Type.Object({
    key: string,
    stop: string,
    round: Type.Integer({ minimum: 0 }),
    kind: string,
    ruling: Type.Union([
      Type.Literal("continue"),
      Type.Literal("decline"),
      Type.Literal("fix"),
      Type.Literal("accept"),
      Type.Literal("commit"),
    ]),
    declines: Type.Optional(Type.Array(declineSchema)),
    // Its declines settle nothing the report may leave out: the finding was
    // still disputed, and no round was left to fix it.
    open: Type.Optional(Type.Boolean()),
    // The findings a `fix` ruling sent back to repair, each with why.
    fixes: Type.Optional(Type.Array(declineSchema)),
    // The red checks an `accept` ruling stops gating on.
    accepted: Type.Optional(Type.Array(acceptedCheckSchema)),
  }),
  // What was answered to the questions of a loop phase's stage.
  answered: Type.Object({
    key: string,
    site: string,
    round: Type.Integer({ minimum: 0 }),
    stage: Type.Union([Type.Literal("implement"), Type.Literal("repair")]),
    answers: Type.Array(Type.Object({ question: string, answer: string })),
  }),
  // A loop's final acceptance attempt was settled, and how: the next one on
  // the same tip runs afresh.
  "final-concluded": Type.Object({ outcome: string }),
  "review-accepted": Type.Object({
    key: string,
    tree: string,
    bytes: string,
    message: string,
  }),
  // A loop phase's commit that did not stand: a hook refused it (`hook`),
  // the tree was not the reviewed one and the commit was undone (`changed`),
  // or the tree was its parent's and nothing was committed (`empty`).
  "commit-refused": Type.Object({
    key: string,
    attempt: Type.Integer({ minimum: 0 }),
    site: string,
    kind: Type.Union([
      Type.Literal("hook"),
      Type.Literal("changed"),
      Type.Literal("empty"),
    ]),
    detail: string,
  }),
  // The phase waits on `decision`, and its work is on `ref`, all of it, if it
  // had any: from here on the worktree only has to go back to `base`.
  "set-aside": Type.Object({
    decision: string,
    base: string,
    ref: Type.Optional(string),
    commit: Type.Optional(string),
    // What was only staged, on a ref of its own beside it.
    staged: Type.Optional(string),
  }),
  // The attempt found the work of the one before set aside on `ref`, and begins
  // with it as `tree` in the worktree, or without it. Before anything is moved.
  "work-returned": Type.Object({ ref: string, tree: Type.Optional(string) }),
  "cleanup-error": Type.Object({ error: string }),
};
/**
 * An entry of a type that this build does not know is taken as it is: attempts
 * that ended under an earlier generation are still read, and nothing here looks
 * at it. One that may be resumed is of this generation.
 */
function validateEvent(value: unknown, label: string): OrcaEvent {
  assertVersion(value, label);
  const entry = validate(eventSchema, value, label);
  const schema = payloadSchemas[entry.type];
  if (schema) validate(schema, entry.data, `${label}: ${entry.type}`);
  return entry;
}
/** What a journal held when last read, and where its complete lines end. */
interface JournalCache {
  ino: number;
  size: number;
  mtimeMs: number;
  records: readonly OrcaEvent[];
}
const journals = new Map<string, JournalCache>();
let linesParsed = 0;
/** How many journal lines `events()` has parsed in this process; for tests. */
export function journalLinesParsed(): number {
  return linesParsed;
}
/**
 * Parses complete lines, numbering them from `first` for the error. A torn
 * tail was never acknowledged, so it is left out; the next append cuts it.
 */
function parseLines(file: string, text: string, first: number): OrcaEvent[] {
  const lines = text.split("\n");
  lines.pop();
  return lines.map((line, index) => {
    linesParsed++;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`corrupt journal ${file}:${first + index + 1}`);
    }
    return validateEvent(value, file);
  });
}
/**
 * The run's journal: a corrupt line throws, and a torn tail is left out. Reads
 * are incremental: an unchanged file returns the records it last parsed, a
 * file that grew on the same inode parses only its new lines, and anything
 * else, such as the new inode a rolled-back append leaves, parses in full.
 * The records are shared, so they are returned frozen.
 */
export function events(directory: string): readonly OrcaEvent[] {
  const file = path.join(directory, "events.jsonl");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    journals.delete(file);
    return [];
  }
  const cached = journals.get(file);
  if (
    cached?.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs
  )
    return cached.records;
  let records: OrcaEvent[] | undefined;
  if (cached?.ino === stat.ino && stat.size > cached.size) {
    // Only when the cached prefix still ends a line is it still a prefix.
    const fd = fs.openSync(file, "r");
    try {
      const start = Math.max(0, cached.size - 1);
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      if (cached.size === 0 || buffer[0] === 0x0a) {
        const added = buffer.subarray(cached.size === 0 ? 0 : 1);
        records = [
          ...cached.records,
          ...parseLines(file, added.toString("utf8"), cached.records.length),
        ];
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  records ??= parseLines(file, fs.readFileSync(file, "utf8"), 0);
  const frozen = Object.freeze(records);
  journals.set(file, {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    records: frozen,
  });
  return frozen;
}
export function event(directory: string, type: string, data: unknown): void {
  if (!payloadSchemas[type])
    throw new Error(`Unknown Orca event type: ${type}`);
  durableDirectory(directory);
  durableAppend(
    path.join(directory, "events.jsonl"),
    validateEvent(
      {
        version: VERSION,
        at: new Date().toISOString(),
        type,
        data,
      },
      "Orca event",
    ),
  );
}
export function directories(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.endsWith(".lock"))
    .map((e) => e.name);
}
/**
 * Whether the lock at `directory` counts: it is held, or an older build left
 * it. A stale lock does not; the next acquirer takes it over.
 */
export function lockPresent(directory: string): boolean {
  const { verdict } = probeOwnership(directory);
  return verdict === "held" || verdict === "legacy";
}
/**
 * Whether somebody holds the lock at `directory` who may be at work: not one
 * an older build left, which nobody works under, nor one whose owner record
 * does not read, which says of nobody that they work. Nor what is there and
 * is no lock at all, a file or a directory that cannot be opened, at which
 * the probe throws: this never does, since a state and a list read through
 * it, and a build reads the state. For what a surface says runs; whoever
 * would take the lock asks `lockPresent`.
 */
export function lockHeld(directory: string): boolean {
  return lockHolder(directory) !== undefined;
}
/** Why `what`, whose lock is `directory`, waits for a dead owner's lock to go stale; undefined when it does not. */
export function recovering(
  directory: string,
  what: string,
): string | undefined {
  const holder = holderOf(directory);
  if (holder?.recoversIn === undefined) return undefined;
  return `The previous session (pid ${holder.owner.pid}) ended while it held ${what}, which is being recovered: try again in about ${Math.ceil(holder.recoversIn / 1000)} s`;
}

/** Who holds the lock at `directory` in the sense of `lockHeld`, and never throws either. */
export function lockHolder(
  directory: string,
): ReturnType<typeof probeOwnership>["owner"] {
  try {
    const { verdict, owner } = probeOwnership(directory);
    return verdict === "held" ? owner : undefined;
  } catch {
    return undefined;
  }
}
