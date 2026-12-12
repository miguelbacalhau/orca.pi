import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import {
  acquireOwnership,
  describeLegacy,
  durableAppend,
  durableDirectory,
  type Exec,
  type LegacyOwner,
  lockArtifact,
  type Ownership,
  type Probe,
  probeOwnership,
  syncDirectory,
} from "../../core/execution/api.ts";
import { integrationReceiptSchema } from "../../core/integration/api.ts";
import {
  locateRepo,
  reserveUnoccupiedTarget,
} from "../../core/worktree/api.ts";
import {
  acceptedCheckSchema,
  type Brief,
  briefSchema,
  declineSchema,
  identifier,
  investigationIdentitySchema,
  investigationRecordSchema,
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
/**
 * Thrown by `repository` in a conventional checkout `/worktree init` could
 * convert: no layout yet rather than a broken one.
 */
export class NotBareLayout extends Error {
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
      : new Error(location.reason);
  const commonDir = fs.realpathSync(location.commonDir);
  const root = path.dirname(commonDir);
  return { commonDir, root, storage: path.join(root, ".orca", "pi") };
}
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function id(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}
export function atomicText(file: string, value: string): void {
  durableDirectory(path.dirname(file));
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, value);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, file);
  syncDirectory(path.dirname(file));
}
export function writeJson(file: string, value: unknown): void {
  atomicText(file, `${JSON.stringify(value, null, 2)}\n`);
}
export function readJson<T extends TSchema>(
  file: string,
  schema: T,
): Static<T> {
  try {
    return validate(schema, JSON.parse(fs.readFileSync(file, "utf8")), file);
  } catch (error) {
    throw new Error(`Corrupt or unreadable artifact ${file}: ${String(error)}`);
  }
}
function child(root: string, kind: string, key: string): string {
  validate(identifier, key, "artifact ID");
  return path.join(root, kind, key);
}
export function runDir(repo: Repository, key: string): string {
  return child(repo.storage, "runs", key);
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
    /**
     * An objective's run: the objective it builds, its run number, the
     * objective's branch and worktree, and the frozen snapshot of its
     * inputs (`run-snapshot.ts` validates it). Absent from a loop attempt's
     * and from a legacy run's, launched before objectives.
     */
    objective: Type.Optional(
      Type.Object(
        {
          key: Type.String({ minLength: 1 }),
          run: Type.String({ pattern: "^R[1-9][0-9]{0,8}$" }),
          branch: Type.String({ minLength: 1 }),
          worktree: Type.String({ minLength: 1 }),
          snapshot: Type.Unknown(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type Manifest = Static<typeof manifestSchema>;
/** What a manifest's launch digest covers: an objective's run adds its snapshot. */
export function launchDigestOf(
  manifest: Pick<
    Manifest,
    "briefDigest" | "options" | "baseCommit" | "objective"
  >,
): string {
  return digest({
    brief: manifest.briefDigest,
    options: manifest.options,
    baseCommit: manifest.baseCommit,
    ...(manifest.objective ? { objective: manifest.objective } : {}),
  });
}
export function materialize(repo: Repository, manifest: Manifest): void {
  if (
    manifest.repository !== repo.commonDir ||
    manifest.directory !== runDir(repo, manifest.id) ||
    manifest.root !== repo.root
  )
    throw new Error("Repository/storage identity mismatch");
  const file = path.join(manifest.directory, "manifest.json");
  if (fs.existsSync(file)) {
    if (digest(readJson(file, manifestSchema)) !== digest(manifest))
      throw new Error("Immutable manifest changed");
  } else writeJson(file, manifest);
}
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
  owner: Type.Object({ token: string }),
  // Only older builds journal heartbeats; the lock's beat replaced them.
  heartbeat: Type.Object({ token: string }),
  reclaimed: Type.Object({
    previous: Type.Object({
      token: string,
      pid: Type.Integer(),
      host: string,
      at: string,
    }),
    pid: Type.Integer(),
  }),
  workflow: Type.Object({
    id: identifier,
    journalFile: string,
    metadataFile: string,
  }),
  "workflow-lineage": Type.Object({ id: string, directory: string }),
  phase: Type.Object({ phase: string }),
  "spec-intent": Type.Object({
    digest: string,
    revision: Type.Integer({ minimum: 0 }),
  }),
  contract: Type.Object({
    digest: string,
    items: Type.Array(
      Type.Object({
        id: identifier,
        // Absent in journals written before items carried a title.
        title: Type.Optional(string),
        dependencies: Type.Array(identifier),
      }),
    ),
  }),
  stage: Type.Object({ key: string, stage: string, cwd: string }),
  "stage-completed": Type.Object({ key: string, digest: string }),
  "retained-worktree": Type.Object({
    key: string,
    cwd: string,
    commit: string,
    branch: Type.Union([string, Type.Null()]),
  }),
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
  committed: Type.Object({ key: string, commit: string, tree: string }),
  review: Type.Object({
    key: string,
    // A loop phase has no round cap: it goes past the run's repair rounds.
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
    // A loop round after the minor pass: checked, and no reviewer asked.
    unreviewed: Type.Optional(Type.Boolean()),
  }),
  // The user's ruling at a loop phase's stop point (`ReviewPolicy`).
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
    // The findings a `fix` ruling sent back to repair, with the user's reasons.
    fixes: Type.Optional(Type.Array(declineSchema)),
    // The red checks an `accept` ruling stops gating on.
    accepted: Type.Optional(Type.Array(acceptedCheckSchema)),
  }),
  // The user's answers to the questions of a loop phase's stage.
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
  // A loop phase resumed over an interrupted implementation's dirty tree.
  revalidated: Type.Object({ key: string }),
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
  integration: Type.Object({
    key: string,
    operationId: Type.String({ pattern: "^[A-Za-z0-9-]+$" }),
    source: string,
  }),
  delivered: Type.Object({
    item: identifier,
    source: string,
    receipt: integrationReceiptSchema,
  }),
  "cleanup-error": Type.Object({ error: string }),
  // An objective run's item that ended on a blocker: its phase blocks.
  blocker: Type.Object({ item: identifier, reason: string }),
  // An objective run's drain to the fast-forward began, and ended.
  "objective-draining": Type.Object({ reason: string }),
  "objective-drained": Type.Object({
    from: string,
    to: string,
    done: Type.Array(identifier),
    blocked: Type.Array(identifier),
    pending: Type.Array(identifier),
  }),
  "research-intent": Type.Object({
    cwd: string,
    branch: string,
    commit: string,
  }),
  "spec-revise": Type.Object({ revision: Type.Integer(), reason: string }),
  // `wave` names the readiness wave; absent from runs that planned up front.
  "plan-objections": Type.Object({
    wave: Type.Optional(Type.Array(identifier)),
    objections: Type.Record(Type.String(), Type.Array(Type.String())),
  }),
  "plan-amendment": Type.Object({
    wave: Type.Optional(Type.Array(identifier)),
    assessment: Type.Unknown(),
    plans: Type.Array(Type.Unknown()),
    reason: string,
  }),
  item: Type.Object({
    id: identifier,
    type: Type.Union([Type.Literal("started"), Type.Literal("settled")]),
  }),
  cancelling: Type.Object({ owner: string }),
  "cancel-acknowledged": Type.Object({
    id: identifier,
    runId: identifier,
    owner: string,
    at: string,
  }),
  "control-error": Type.Object({ error: string }),
  "recovery-required": Type.Object({ reason: string, owner: string }),
  drained: Type.Object({ owner: string, result: string }),
  terminal: Type.Object({
    status: Type.Union([Type.Literal("complete"), Type.Literal("blocked")]),
    commit: string,
    report: string,
  }),
  interrupted: Type.Object({
    status: Type.Union([Type.Literal("failed"), Type.Literal("aborted")]),
  }),
  "report-ready": Type.Object({ digest: string }),
  "resolution-required": Type.Object({
    id: string,
    phase: string,
    reason: string,
    file: string,
  }),
  "resolution-investigation-started": investigationIdentitySchema,
  "resolution-investigated": investigationRecordSchema,
  "resolution-provided": Type.Object({
    id: string,
    response: string,
    digest: string,
  }),
  "resolution-reopened": Type.Object({
    reportDigest: string,
    archive: string,
    revision: Type.Optional(Type.Integer()),
  }),
};
function validateEvent(value: unknown, label: string): OrcaEvent {
  const entry = validate(eventSchema, value, label);
  const schema = payloadSchemas[entry.type];
  if (!schema) throw new Error(`Corrupt Orca event type: ${entry.type}`);
  validate(schema, entry.data, `${label}: ${entry.type}`);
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
/** A legacy run whose records read and validate: its frozen manifest and projection. */
export interface RunRecord {
  kind: "run";
  manifest: Manifest;
  state: RunView;
  archived: boolean;
}
/**
 * A legacy run whose records failed to read or validate: shown, never
 * selected. `key` is its directory's name under `runs/`.
 */
export interface BrokenRecord {
  kind: "broken";
  key: string;
  title: string;
  reason: string;
}
export type RunEntry = RunRecord | BrokenRecord;

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
/** A legacy run's launch digests, by the formula its build wrote them with. */
function launchIdentity(repo: Repository, manifest: Manifest): void {
  if (
    manifest.repository !== repo.commonDir ||
    manifest.root !== repo.root ||
    manifest.directory !== runDir(repo, manifest.id) ||
    manifest.briefDigest !== briefDigest(manifest.brief) ||
    manifest.launchDigest !==
      digest({
        brief: manifest.briefDigest,
        options: manifest.options,
        baseCommit: manifest.baseCommit,
      })
  )
    throw new Error(`Corrupt launch identity/digest: ${manifest.id}`);
}
function runRecord(manifest: Manifest): RunRecord {
  return {
    kind: "run",
    manifest,
    archived: archived(manifest),
    state: view(manifest),
  };
}

/** Best-effort parse for naming and classifying records that failed to validate. */
function looseJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}
/**
 * Whether the lock at `directory` counts: it is held, or an older build left
 * it. A stale lock does not; the next acquirer takes it over.
 */
export function lockPresent(directory: string): boolean {
  const { verdict } = probeOwnership(directory);
  return verdict === "held" || verdict === "legacy";
}
function looseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
/**
 * One legacy run under `runs/<key>/`, read on its own: a run launched
 * before objectives, never an objective's (whose manifest names it) nor
 * anything without a manifest. Records that fail to read or validate are a
 * broken entry instead of an error.
 */
function legacyEntry(repo: Repository, key: string): RunEntry | undefined {
  const file = path.join(repo.storage, "runs", key, "manifest.json");
  if (!fs.existsSync(file)) return undefined;
  const loose = looseJson(file) as
    | { objective?: unknown; brief?: { content?: { title?: unknown } } }
    | undefined;
  if (loose?.objective !== undefined) return undefined;
  try {
    const manifest = readJson(file, manifestSchema);
    if (manifest.id !== key) throw new Error(`Run identity mismatch: ${key}`);
    if (manifest.objective) return undefined;
    launchIdentity(repo, manifest);
    return runRecord(manifest);
  } catch (error) {
    const title = loose?.brief?.content?.title;
    return {
      kind: "broken",
      key,
      title: typeof title === "string" && title !== "" ? title : key,
      reason: reasonOf(error),
    };
  }
}
/**
 * Every legacy run in the repository: the runs launched before objectives,
 * readable and archivable, never resumed. Each is read in isolation, so
 * records that fail to read become a broken entry instead of failing the
 * listing. Throws only when the storage root itself cannot be listed.
 */
export function runEntries(repo: Repository): RunEntry[] {
  return directories(path.join(repo.storage, "runs")).flatMap(
    (key) => legacyEntry(repo, key) ?? [],
  );
}
/**
 * What a listing shows, hashed: for a run, every field the `o` view and the
 * footer render (status, which includes the heartbeat's recency window,
 * cancellation, phase, items with their stages and findings, resolutions,
 * outcome, owner, archival, the last event) plus its agents directory's
 * mtime, which a sidecar replaced by rename moves; for a broken entry, what
 * its row says. Equal signatures mean a republish would change nothing.
 */
export function entriesSignature(entries: readonly RunEntry[]): string {
  const mtime = (directory: string) => {
    try {
      return fs.statSync(directory).mtimeMs;
    } catch {
      return null;
    }
  };
  return digest(
    entries.map((entry) =>
      entry.kind === "broken"
        ? [entry.key, entry.title, entry.reason]
        : [
            entry.manifest.id,
            entry.archived,
            entry.state.status,
            entry.state.lock.verdict,
            entry.state.cancellation,
            entry.state.phase,
            entry.state.items,
            entry.state.resolutions,
            entry.state.outcome ?? null,
            entry.state.owner?.token ?? null,
            entry.state.latest.at(-1) ?? null,
            entry.state.recent.length,
            mtime(entry.state.agents),
          ],
    ),
  );
}
/** Legacy run `key`'s entry; throws for an unknown one. */
export function runEntry(repo: Repository, key: string): RunEntry {
  validate(identifier, key, "run ID");
  const entry = legacyEntry(repo, key);
  if (!entry) throw new Error(`Unknown legacy run ${key}`);
  return entry;
}
/** The run's manifest; throws for an unknown run or one whose records are broken. */
export function loadManifest(repo: Repository, key: string): Manifest {
  const entry = runEntry(repo, key);
  if (entry.kind === "broken")
    throw new Error(`Run ${key} is unreadable: ${entry.reason}`);
  return entry.manifest;
}

export const controlSchema = Type.Object(
  {
    id: identifier,
    runId: identifier,
    owner: Type.String(),
    at: Type.String(),
  },
  { additionalProperties: false },
);
export function terminalEvent(
  history: readonly OrcaEvent[],
): OrcaEvent | undefined {
  const reopened = history.findLastIndex(
    (e) => e.type === "resolution-reopened",
  );
  return history.slice(reopened + 1).findLast((e) => e.type === "terminal");
}

/**
 * Takes the run's owner lock, the one lock controller startup, archival and
 * investigation share. Taking over a crashed owner's lock journals
 * `reclaimed`, so the run says why it came back.
 */
export function acquireRunOwner(manifest: Manifest): Ownership {
  const owner = acquireOwnership(path.join(manifest.directory, "owner"));
  if (owner.reclaimed) {
    try {
      const { token, pid, host, at } = owner.reclaimed;
      event(manifest.directory, "reclaimed", {
        previous: { token, pid, host, at },
        pid: process.pid,
      });
    } catch (error) {
      owner.release();
      throw error;
    }
  }
  return owner;
}

/** A lock an older build left, with what its record says about its owner. */
export interface LegacyLock extends LegacyOwner {
  directory: string;
}
/**
 * Every lock an older Orca build left at the fixed lock locations Orca
 * still takes: run owners and workflow lineages, the doctor's, checkout
 * reservations, and integration locks. A lock's own artifacts (temp,
 * released, kept legacy) are not locks. Scans the disk, so only
 * `/orca doctor` calls it.
 */
export function legacyLocks(repo: Repository): LegacyLock[] {
  const entries = (directory: string, filter: (name: string) => boolean) => {
    try {
      return fs
        .readdirSync(directory)
        .filter((name) => !lockArtifact(name) && filter(name))
        .map((name) => path.join(directory, name));
    } catch {
      return [];
    }
  };
  const any = () => true;
  const runs = entries(path.join(repo.storage, "runs"), any);
  const candidates = [
    ...runs.map((run) => path.join(run, "owner")),
    ...runs.flatMap((run) =>
      entries(path.join(run, "workflow", "lineages"), any).map((lineage) =>
        path.join(lineage, "owner"),
      ),
    ),
    path.join(repo.storage, "doctor", "owner"),
    ...entries(path.join(repo.commonDir, "orca-checkouts"), any),
    ...entries(path.join(repo.commonDir, "orca-integration"), (name) =>
      name.endsWith(".lock"),
    ),
  ];
  return candidates.flatMap((directory) => {
    try {
      return fs.lstatSync(directory).isDirectory() &&
        probeOwnership(directory).verdict === "legacy"
        ? [{ directory, ...describeLegacy(directory) }]
        : [];
    } catch {
      return [];
    }
  });
}

/** The token of a legacy lock's `owner.jsonl`, as far as its first line reads. */
function legacyToken(directory: string): string | undefined {
  try {
    const first = fs
      .readFileSync(path.join(directory, "owner.jsonl"), "utf8")
      .split("\n")[0];
    const token = (looseLine(first) as { token?: unknown } | undefined)?.token;
    return typeof token === "string" ? token : undefined;
  } catch {
    return undefined;
  }
}

export function view(manifest: Manifest) {
  const history = events(manifest.directory);
  const terminal = terminalEvent(history);
  const resolutions = history
    .filter((e) => e.type === "resolution-required")
    .map(
      (e) =>
        e.data as { id: string; phase: string; reason: string; file: string },
    )
    .filter(
      (request) =>
        !history.some(
          (e) =>
            e.type === "resolution-provided" &&
            (e.data as { id: string }).id === request.id,
        ),
    );
  // The owner lock beats while its owner lives; its probe is the run's liveness.
  const ownerLock = path.join(manifest.directory, "owner");
  const lock: Probe = probeOwnership(ownerLock);
  const owner = lock.verdict === "held" || lock.verdict === "legacy";
  let latestOwner = history.findLast((e) => e.type === "owner")?.data as
    | { token: string }
    | undefined;
  if (lock.owner) latestOwner = { token: lock.owner.token };
  else if (lock.verdict === "legacy") {
    const token = legacyToken(ownerLock);
    latestOwner = token === undefined ? undefined : { token };
  }
  const control = path.join(manifest.directory, "control");
  const requests = fs.existsSync(control)
    ? fs
        .readdirSync(control)
        .filter((name) => name.endsWith(".json"))
        .map((name) => readJson(path.join(control, name), controlSchema))
        .filter(
          (request) =>
            request.runId === manifest.id &&
            (!latestOwner || request.owner === latestOwner.token),
        )
    : [];
  const pending = requests.filter(
    (request) =>
      !history.some(
        (e) =>
          e.type === "cancel-acknowledged" &&
          (e.data as { id?: string }).id === request.id,
      ),
  );
  const cancelling = history.findLast(
    (e) =>
      e.type === "cancelling" &&
      (e.data as { owner: string }).owner === latestOwner?.token,
  );
  const drained = history.findLast(
    (e) =>
      e.type === "drained" &&
      (e.data as { owner: string }).owner === latestOwner?.token,
  );
  const items = new Map<
    string,
    {
      id: string;
      /** The spec's title for the item, or "" in a journal without one. */
      title: string;
      stage: string;
      dependencies: string[];
      findings: number;
      blocker: string;
      /** The item's latest retained worktree, or "" before one exists. */
      worktree: string;
      /** That worktree's branch, or "" when detached or absent. */
      branch: string;
    }
  >();
  // Stage and worktree keys are `<item>`, `<item>/<stage>`, or
  // `<item>-conflict-<n>/…`; all of them belong to `<item>`.
  const itemOf = (key: string) =>
    items.get(key.split("/")[0].split("-conflict-")[0]);
  for (const entry of history) {
    if (entry.type === "contract")
      for (const item of (
        entry.data as {
          items: Array<{ id: string; title?: string; dependencies: string[] }>;
        }
      ).items) {
        if (!items.has(item.id))
          items.set(item.id, {
            ...item,
            title: item.title ?? "",
            // Not started: each item is planned when it becomes ready.
            stage: "pending",
            findings: 0,
            blocker: "",
            worktree: "",
            branch: "",
          });
      }
    if (entry.type === "stage") {
      const stage = entry.data as { key: string; stage: string };
      const item = itemOf(stage.key);
      if (item) item.stage = stage.stage;
    }
    if (entry.type === "retained-worktree") {
      const retained = entry.data as {
        key: string;
        cwd: string;
        branch: string | null;
      };
      const item = itemOf(retained.key);
      if (item) {
        item.worktree = retained.cwd;
        item.branch = retained.branch ?? "";
      }
    }
    if (entry.type === "item") {
      const update = entry.data as {
        id: string;
        type: string;
        status?: string;
        detail?: string;
      };
      const item = items.get(update.id);
      if (item) {
        item.stage = update.status ?? "starting";
        item.blocker = update.detail ?? "";
      }
    }
    if (entry.type === "review") {
      const review = entry.data as { key: string; findings: unknown[] };
      const item = items.get(review.key.split("-conflict-")[0]);
      if (item) item.findings = review.findings.length;
    }
  }
  return {
    id: manifest.id,
    branch: manifest.targetRef,
    directory: manifest.directory,
    phase:
      (
        history.findLast((e) => e.type === "phase")?.data as
          | { phase?: string }
          | undefined
      )?.phase ?? "Setup",
    items: [...items.values()],
    agents: path.join(manifest.directory, "agents"),
    resolutions,
    status: terminal
      ? "finished"
      : resolutions.length
        ? "awaiting-resolution"
        : lock.verdict === "held" && lock.beating
          ? "running-recently-observed"
          : owner
            ? "owned-or-uncertain"
            : "interrupted",
    owned: owner,
    owner: latestOwner,
    /** What the owner lock's probe found, and why. */
    lock: { verdict: lock.verdict, reason: lock.reason },
    cancellation:
      cancelling && (!drained || drained.at < cancelling.at)
        ? "cancelling"
        : pending.length && !terminal
          ? "requested"
          : drained
            ? "drained"
            : "none",
    latest: history.slice(-12),
    // The last business transitions: heartbeats are liveness evidence, already
    // folded into `status`, and would otherwise be all a long stage shows.
    // Deep enough to fill a screen; the mode shows as many as fit.
    recent: history.filter((e) => e.type !== "heartbeat").slice(-200),
    pendingCancellation: terminal ? [] : pending.map((request) => request.id),
    outcome: terminal?.data,
  };
}
/** One run's projection, as `view()` builds it and the `progress` store carries it. */
export type RunView = ReturnType<typeof view>;

const metadataSchema = Type.Object(
  {
    version: Type.Literal(1),
    archived: Type.Boolean(),
    updatedAt: Type.String(),
  },
  { additionalProperties: false },
);
export function archived(manifest: Manifest): boolean {
  const file = path.join(manifest.directory, "metadata.json");
  return fs.existsSync(file) ? readJson(file, metadataSchema).archived : false;
}

/**
 * Uses the same owner lock as controller startup to close archive/start
 * races. Holding it is the proof that any prior owner and its children are
 * gone.
 */
export function archiveRun(manifest: Manifest): void {
  const owner = acquireRunOwner(manifest);
  try {
    const history = events(manifest.directory);
    const lineage = history.findLast(
      (entry) => entry.type === "workflow-lineage",
    )?.data as { directory: string } | undefined;
    if (lineage && lockPresent(path.join(lineage.directory, "owner")))
      throw new Error(
        "Unresolved workflow owner; wait for it to drain before archiving",
      );
    const target = reserveUnoccupiedTarget(
      manifest.repository,
      manifest.targetRef,
    );
    try {
      writeJson(path.join(manifest.directory, "metadata.json"), {
        version: 1,
        archived: true,
        updatedAt: new Date().toISOString(),
      });
    } finally {
      target.release();
    }
  } finally {
    owner.release();
  }
}
