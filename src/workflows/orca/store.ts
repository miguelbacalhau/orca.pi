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
  OwnershipUnavailable,
  type Probe,
  probeOwnership,
  syncDirectory,
} from "../../core/execution/api.ts";
import { integrationReceiptSchema } from "../../core/integration/api.ts";
import {
  locateRepo,
  reserveUnoccupiedTarget,
  targetReserved,
} from "../../core/worktree/api.ts";
import {
  type Brief,
  type BriefContent,
  briefSchema,
  contentSchema,
  declineSchema,
  identifier,
  investigationIdentitySchema,
  investigationRecordSchema,
  optionsSchema,
  type RunOptions,
  recordedReviewSchema,
  unique,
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
export function briefDir(repo: Repository, key: string): string {
  return child(repo.storage, "briefs", key);
}
export function runDir(repo: Repository, key: string): string {
  return child(repo.storage, "runs", key);
}
export function renderBrief(brief: Brief): string {
  const c = brief.content;
  return (
    `# ${c.title}\n\nCreated: ${brief.createdAt} · revision ${brief.revision}\n\n${c.outcome}\n\n` +
    `## Requirements\n\n${c.requirements.map((r) => `- ${r.id}: ${r.text}`).join("\n")}\n\n` +
    (
      [
        ["Non-goals", c.nonGoals],
        ["Direction and rationale", c.direction],
        ["Inputs", c.inputs],
        ["Outputs", c.outputs],
        ["Constraints", c.constraints],
      ] as const
    )
      .map(
        ([title, entries]) =>
          `## ${title}\n\n${entries.map((v) => `- ${v}`).join("\n")}\n\n`,
      )
      .join("") +
    `Doubt rule: ${c.doubtRule}; checkpoint: ${c.checkpoint}\n\nResearch: ${brief.research ? `${brief.research.status} at ${brief.research.branch} (${brief.research.commit}); ${brief.research.detail}` : "not yet performed"}\n`
  );
}
/**
 * A fingerprint of the files as they are now: path, inode, size and mtime,
 * or absence. Equal fingerprints mean a memoized read of them still holds.
 */
function fingerprint(files: string[]): string {
  return files
    .map((file) => {
      try {
        const stat = fs.statSync(file);
        return `${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return `${file}:absent`;
      }
    })
    .join("\n");
}
const briefReads = new Map<string, { fingerprint: string; brief: Brief }>();
export function loadBrief(repo: Repository, key: string): Brief {
  const file = path.join(briefDir(repo, key), "brief.json");
  const reservation = path.join(briefDir(repo, key), "reservation.json");
  const current = fingerprint([file, reservation]);
  const cached = briefReads.get(file);
  if (cached?.fingerprint === current) return structuredClone(cached.brief);
  const brief = readJson(file, briefSchema);
  if (brief.id !== key) throw new Error("Brief identity mismatch");
  if (fs.existsSync(reservation)) {
    const manifest = readJson(reservation, manifestSchema);
    brief.reservation = {
      runId: manifest.id,
      manifestDigest: digest(manifest),
    };
  }
  briefReads.set(file, { fingerprint: current, brief: structuredClone(brief) });
  return brief;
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
     * inputs (`run-snapshot.ts` validates it). Absent from the run flow's.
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
function createManifest(
  repo: Repository,
  brief: Brief,
  options: RunOptions,
  baseCommit: string,
): Manifest {
  const key = id(options.slug);
  const manifest: Manifest = {
    version: VERSION,
    promptVersion: VERSION,
    id: key,
    repository: repo.commonDir,
    root: repo.root,
    directory: runDir(repo, key),
    createdAt: new Date().toISOString(),
    brief,
    briefDigest: briefDigest(brief),
    options,
    baseCommit,
    targetRef: `refs/heads/feature/${options.slug}`,
    launchDigest: digest({
      brief: briefDigest(brief),
      options,
      baseCommit,
    }),
  };
  return validate(manifestSchema, manifest, "manifest");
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
  const markdown = path.join(manifest.directory, "brief.md");
  if (!fs.existsSync(markdown))
    atomicText(markdown, renderBrief(manifest.brief));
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
    // A loop's rulings may take an item past the run's repair rounds.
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
      Type.Literal("commit"),
    ]),
    declines: Type.Optional(Type.Array(declineSchema)),
  }),
  // A loop phase resumed over an interrupted implementation's dirty tree.
  revalidated: Type.Object({ key: string }),
  "review-accepted": Type.Object({
    key: string,
    tree: string,
    bytes: string,
    message: string,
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
export function briefs(repo: Repository): Brief[] {
  return directories(path.join(repo.storage, "briefs"))
    .map((key) => loadBrief(repo, key))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
/** A run whose records read and validate: its frozen manifest and projection. */
export interface RunRecord {
  kind: "run";
  manifest: Manifest;
  state: RunView;
  archived: boolean;
}
/**
 * Records that failed to read or validate: shown, never selected. `key` is
 * the run id when one is known, else `preparation:<id>` or `brief:<id>`.
 * `paths` are the directories whose association with it validated, which a
 * dismissal would move; `owned` is whether any lock exists for any of them.
 */
export interface BrokenRecord {
  kind: "broken";
  key: string;
  title: string;
  reason: string;
  owned: boolean;
  paths: string[];
}
export type RunEntry = RunRecord | BrokenRecord;

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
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
/** Throws unless every record of the run reads and validates. */
function runRecord(manifest: Manifest): RunRecord {
  const file = path.join(manifest.directory, "manifest.json");
  if (
    fs.existsSync(file) &&
    digest(readJson(file, manifestSchema)) !== digest(manifest)
  )
    throw new Error(`Immutable manifest changed: ${file}`);
  return {
    kind: "run",
    manifest,
    archived: archived(manifest),
    state: view(manifest),
  };
}

/** Best-effort parse for naming and associating records that failed to validate. */
function looseJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}
function looseTitle(value: unknown): string | undefined {
  const title = (value as { content?: { title?: unknown } } | undefined)
    ?.content?.title;
  return typeof title === "string" && title !== "" ? title : undefined;
}
function validated<T extends TSchema>(
  file: string,
  schema: T,
): Static<T> | undefined {
  try {
    return readJson(file, schema);
  } catch {
    return undefined;
  }
}
/**
 * The directories associated with a broken record by what validates: a
 * preparation whose `launch.json` names the brief or run, a run whose
 * `manifest.json` names the brief. Paths a dismissal has claimed are not.
 */
function associate(
  repo: Repository,
  match: { brief?: string; run?: string },
  known: string[],
  dismissed: ReadonlySet<string>,
): string[] {
  const found = [...known];
  const names = (manifest: Manifest) =>
    manifest.brief.id === match.brief || manifest.id === match.run;
  const preparations = path.join(repo.storage, "preparations");
  for (const key of directories(preparations)) {
    const directory = path.join(preparations, key);
    if (dismissed.has(directory)) continue;
    const launch = validated(path.join(directory, "launch.json"), launchSchema);
    if (launch?.preparationId !== key || !names(launch.manifest)) continue;
    found.push(directory, launch.manifest.directory);
  }
  const runs = path.join(repo.storage, "runs");
  for (const key of directories(runs)) {
    const directory = path.join(runs, key);
    if (dismissed.has(directory)) continue;
    const manifest = validated(
      path.join(directory, "manifest.json"),
      manifestSchema,
    );
    if (manifest?.id === key && names(manifest)) found.push(directory);
  }
  const order = (entry: string) =>
    ["preparations", "briefs", "runs"].indexOf(
      path.basename(path.dirname(entry)),
    );
  return [...new Set(found)]
    .filter((entry) => !dismissed.has(entry) && fs.existsSync(entry))
    .sort((a, b) => order(a) - order(b));
}
/**
 * Whether the lock at `directory` counts: it is held, or an older build left
 * it. A stale lock does not; the next acquirer takes it over.
 */
export function lockPresent(directory: string): boolean {
  const { verdict } = probeOwnership(directory);
  return verdict === "held" || verdict === "legacy";
}
/** Whether a lineage lock the run's workflow allocated, or its journal names, counts. */
function lineageOwned(run: string): boolean {
  const lineages = path.join(run, "workflow", "lineages");
  if (
    fs.existsSync(lineages) &&
    fs
      .readdirSync(lineages)
      .some((name) => lockPresent(path.join(lineages, name, "owner")))
  )
    return true;
  const journal = path.join(run, "events.jsonl");
  if (!fs.existsSync(journal)) return false;
  // As far as the journal reads: an unreadable lineage line is a lock.
  for (const line of fs.readFileSync(journal, "utf8").split("\n")) {
    if (!line.includes('"workflow-lineage"')) continue;
    const directory = (
      looseLine(line) as { data?: { directory?: unknown } } | undefined
    )?.data?.directory;
    if (typeof directory !== "string") return true;
    if (lockPresent(path.join(directory, "owner"))) return true;
  }
  return false;
}
function looseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
/** The deliverable refs the records under `paths` name, as far as they parse. */
function targetsOf(paths: string[]): string[] {
  const refs = paths.flatMap((entry) =>
    ["manifest.json", "reservation.json", "launch.json"].map((name) => {
      const value = looseJson(path.join(entry, name)) as
        | { targetRef?: unknown; manifest?: { targetRef?: unknown } }
        | undefined;
      return value?.targetRef ?? value?.manifest?.targetRef;
    }),
  );
  return refs.filter((ref): ref is string => typeof ref === "string");
}
/**
 * Whether any lock counts for the records under `paths`: a run's owner or
 * workflow lineage, a preparation's transaction or research lock, or the
 * deliverable's checkout reservation. Locks in `held` are the caller's own.
 * A stale lock does not count, and a probe that fails counts as a lock.
 */
function pathsOwned(
  repo: Repository,
  paths: string[],
  held: ReadonlySet<string> = new Set(),
): boolean {
  const lock = (entry: string) => !held.has(entry) && lockPresent(entry);
  try {
    return (
      paths.some((entry) => {
        switch (path.basename(path.dirname(entry))) {
          case "runs":
            return lock(path.join(entry, "owner")) || lineageOwned(entry);
          case "preparations":
            return (
              lock(`${entry}.lock`) || lock(path.join(entry, "research-owner"))
            );
          default:
            return false;
        }
      }) || targetsOf(paths).some((ref) => targetReserved(repo.commonDir, ref))
    );
  } catch {
    return true;
  }
}
function brokenRecord(
  repo: Repository,
  key: string,
  title: string,
  error: unknown,
  paths: string[],
): BrokenRecord {
  return {
    kind: "broken",
    key,
    title,
    reason: reasonOf(error),
    owned: pathsOwned(repo, paths),
    paths,
  };
}

const dismissalSchema = Type.Object(
  { key: Type.String(), paths: Type.Array(Type.String()), at: Type.String() },
  { additionalProperties: false },
);
function brokenRoot(repo: Repository): string {
  return path.join(repo.storage, "broken");
}
/** Every path a dismissal intent names: never listed, even before it moves. */
function dismissedPaths(repo: Repository): Set<string> {
  const root = brokenRoot(repo);
  const paths = new Set<string>();
  for (const key of directories(root)) {
    const intent = validated(
      path.join(root, key, "dismissal.json"),
      dismissalSchema,
    );
    for (const entry of intent?.paths ?? []) paths.add(entry);
  }
  return paths;
}

/**
 * Every run in the repository, each read in isolation: records that fail to
 * read or validate become a broken entry instead of failing the listing.
 * Launched preparations are reconciled first, then every reserved brief is
 * a run. Anything a dismissal claimed is skipped. Throws only when the
 * storage root itself cannot be listed.
 */
export function runEntries(repo: Repository): RunEntry[] {
  const entries: RunEntry[] = [];
  const dismissed = dismissedPaths(repo);
  const preparations = path.join(repo.storage, "preparations");
  for (const key of directories(preparations)) {
    const directory = path.join(preparations, key);
    if (dismissed.has(directory)) continue;
    try {
      reconcile(repo, key);
    } catch (error) {
      entries.push(
        brokenRecord(
          repo,
          `preparation:${key}`,
          looseTitle(
            (
              looseJson(path.join(directory, "launch.json")) as
                | { manifest?: { brief?: unknown } }
                | undefined
            )?.manifest?.brief,
          ) ??
            looseTitle(looseJson(path.join(directory, "preparation.json"))) ??
            key,
          error,
          [directory],
        ),
      );
    }
  }
  const briefsRoot = path.join(repo.storage, "briefs");
  for (const key of directories(briefsRoot)) {
    const directory = path.join(briefsRoot, key);
    if (dismissed.has(directory)) continue;
    let brief: Brief;
    try {
      brief = loadBrief(repo, key);
    } catch (error) {
      entries.push(
        brokenRecord(
          repo,
          `brief:${key}`,
          looseTitle(looseJson(path.join(directory, "brief.json"))) ?? key,
          error,
          associate(repo, { brief: key }, [directory], dismissed),
        ),
      );
      continue;
    }
    if (!brief.reservation) continue;
    const runId = brief.reservation.runId;
    try {
      const manifest = readJson(
        path.join(directory, "reservation.json"),
        manifestSchema,
      );
      if (manifest.brief.id !== key)
        throw new Error(`Corrupt launch identity/digest: ${manifest.id}`);
      launchIdentity(repo, manifest);
      entries.push(runRecord(manifest));
    } catch (error) {
      const run = path.join(repo.storage, "runs", runId);
      entries.push(
        brokenRecord(
          repo,
          runId,
          brief.content.title,
          error,
          associate(repo, { run: runId }, [directory, run], dismissed),
        ),
      );
    }
  }
  return entries;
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
        ? [entry.key, entry.title, entry.reason, entry.owned]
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
/**
 * Moves a broken entry's records under `.orca/pi/broken/<key>/`, never
 * deleting anything. Refuses while any lock exists for them, then holds the
 * run's owner lock and the preparation's transaction lock while it checks
 * again and moves. The intent is written before the first move, so the
 * listing hides a dismissal that was interrupted, and calling this again
 * with the same key completes it. The preparation moves first, so
 * reconciliation cannot re-create the brief or run behind it.
 */
export function dismissBroken(repo: Repository, key: string): void {
  if (key === "" || key.includes("/") || key.startsWith("."))
    throw new Error(`Invalid broken entry key ${key}`);
  const target = path.join(brokenRoot(repo), key);
  const intentFile = path.join(target, "dismissal.json");
  const intent = fs.existsSync(intentFile)
    ? readJson(intentFile, dismissalSchema)
    : undefined;
  const current = () =>
    runEntries(repo).find(
      (entry): entry is BrokenRecord =>
        entry.kind === "broken" && entry.key === key,
    );
  const paths = intent?.paths ?? current()?.paths;
  if (!paths) throw new Error(`No broken entry ${key}`);
  const roots = ["preparations", "briefs", "runs"].map((kind) =>
    path.join(repo.storage, kind),
  );
  if (paths.some((entry) => !roots.includes(path.dirname(entry))))
    throw new Error(`Dismissal of ${key} names a path outside Orca storage`);
  if (pathsOwned(repo, paths))
    throw new Error(`Broken entry ${key} is owned; it cannot be dismissed`);
  const moved = (entry: string) => path.join(target, path.basename(entry));
  const locks = paths.flatMap((entry) =>
    !fs.existsSync(entry)
      ? []
      : path.basename(path.dirname(entry)) === "runs"
        ? [path.join(entry, "owner")]
        : path.basename(path.dirname(entry)) === "preparations"
          ? [`${entry}.lock`]
          : [],
  );
  const held: Ownership[] = [];
  try {
    for (const lock of locks) held.push(acquireOwnership(lock));
    const owned = pathsOwned(repo, paths, new Set(locks));
    if (!intent) {
      const again = current();
      if (!again || digest(again.paths) !== digest(paths))
        throw new Error(`Broken entry ${key} changed; list it again`);
    }
    if (owned)
      throw new Error(`Broken entry ${key} is owned; it cannot be dismissed`);
    if (!intent)
      writeJson(intentFile, { key, paths, at: new Date().toISOString() });
    for (const entry of paths) {
      if (!fs.existsSync(entry)) continue;
      if (fs.existsSync(moved(entry)))
        throw new Error(`${moved(entry)} already exists`);
      fs.renameSync(entry, moved(entry));
      syncDirectory(path.dirname(entry));
      syncDirectory(target);
    }
  } finally {
    for (const lock of held) {
      // A run's owner lock moved with its run: remove it where it is now.
      const run = path.dirname(lock.directory);
      const left = !fs.existsSync(lock.directory);
      lock.release();
      if (left && paths.includes(run))
        fs.rmSync(path.join(moved(run), "owner"), {
          recursive: true,
          force: true,
        });
    }
  }
}
/**
 * One run's entry. With `runs/<id>/manifest.json` present it reads that run
 * alone: its manifest, its brief and reservation, which must agree, and its
 * records. A launch that crashed before the manifest was materialized, or
 * anything that fails, is looked up in the full listing instead.
 */
export function runEntry(repo: Repository, key: string): RunEntry {
  let failure: unknown;
  try {
    const file = path.join(runDir(repo, key), "manifest.json");
    if (fs.existsSync(file)) {
      const manifest = readJson(file, manifestSchema);
      if (manifest.id !== key) throw new Error(`Run identity mismatch: ${key}`);
      launchIdentity(repo, manifest);
      const brief = loadBrief(repo, manifest.brief.id);
      if (brief.reservation?.manifestDigest !== digest(manifest))
        throw new Error(`Run ${key} differs from its reservation`);
      return runRecord(manifest);
    }
  } catch (error) {
    failure = error;
  }
  const entry = runEntries(repo).find(
    (candidate) =>
      (candidate.kind === "run" ? candidate.manifest.id : candidate.key) ===
      key,
  );
  if (!entry) throw failure ?? new Error(`Unknown reserved run ${key}`);
  if (entry.kind === "run") materialize(repo, entry.manifest);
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
 * Every lock an older Orca build left at the fixed lock locations: run
 * owners and workflow lineages, preparation transaction and research
 * locks, the doctor's, checkout reservations, and integration locks. A
 * lock's own artifacts (temp, released, kept legacy) are not locks. Scans
 * the disk, so only `/orca list` calls it.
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
  const preparations = path.join(repo.storage, "preparations");
  const candidates = [
    ...runs.map((run) => path.join(run, "owner")),
    ...runs.flatMap((run) =>
      entries(path.join(run, "workflow", "lineages"), any).map((lineage) =>
        path.join(lineage, "owner"),
      ),
    ),
    ...entries(preparations, (name) => name.endsWith(".lock")),
    ...entries(preparations, (name) => !name.endsWith(".lock")).map(
      (preparation) => path.join(preparation, "research-owner"),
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

export function requestCancellation(manifest: Manifest): string {
  if (terminalEvent(events(manifest.directory))) return "Run already finished";
  const directory = path.join(manifest.directory, "owner");
  const lock = probeOwnership(directory);
  if (lock.verdict === "legacy")
    return new OwnershipUnavailable(directory, lock).message;
  if (lock.verdict !== "held" || !lock.owner)
    return "The run is interrupted; nothing is running";
  const request = {
    id: id("cancel"),
    runId: manifest.id,
    owner: lock.owner.token,
    at: new Date().toISOString(),
  };
  writeJson(
    path.join(manifest.directory, "control", `${request.id}.json`),
    request,
  );
  return `Cancellation requested (${request.id}); awaiting owner acknowledgment and drain`;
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

/** Internal interview state. It is never stored in briefs/ or runs/. */
export function preparationDir(repo: Repository, key: string): string {
  return child(repo.storage, "preparations", key);
}
export function loadPreparation(repo: Repository, key: string): Brief {
  const preparation = readJson(
    path.join(preparationDir(repo, key), "preparation.json"),
    briefSchema,
  );
  if (preparation.id !== key || preparation.approval || preparation.reservation)
    throw new Error("Invalid preparation identity");
  return preparation;
}
export function savePreparation(
  repo: Repository,
  content: BriefContent,
  existing?: { id: string; revision: number },
  research?: Brief["research"],
): Brief {
  validate(contentSchema, content, "preparation");
  unique(
    content.requirements.map((r) => r.id),
    "requirements",
  );
  const key = existing?.id ?? id("preparation");
  const directory = preparationDir(repo, key);
  const owner = acquireOwnership(`${directory}.lock`);
  try {
    if (fs.existsSync(path.join(directory, "launch.json")))
      throw new Error("Preparation already launched");
    const prior = existing ? loadPreparation(repo, key) : undefined;
    if (prior && prior.revision !== existing?.revision)
      throw new Error("Preparation revision changed");
    const now = new Date().toISOString();
    const preparation: Brief = {
      version: VERSION,
      id: key,
      revision: (prior?.revision ?? 0) + 1,
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
      content,
      ...((research ?? prior?.research)
        ? { research: research ?? prior?.research }
        : {}),
    };
    writeJson(path.join(directory, "preparation.json"), preparation);
    return preparation;
  } finally {
    owner.release();
  }
}
const launchSchema = Type.Object(
  {
    version: Type.Literal(1),
    preparationId: identifier,
    preparationDigest: Type.String(),
    manifest: manifestSchema,
  },
  { additionalProperties: false },
);

function ensureJson(file: string, value: unknown): void {
  if (fs.existsSync(file)) {
    if (digest(readJson(file, Type.Unknown())) !== digest(value))
      throw new Error(`Immutable launch artifact changed: ${file}`);
  } else writeJson(file, value);
}
/** launch.json is the commit record; every subsequent write is replayable. */
export function preparationLaunch(
  repo: Repository,
  key: string,
): Manifest | undefined {
  const file = path.join(preparationDir(repo, key), "launch.json");
  if (!fs.existsSync(file)) return undefined;
  const launch = readJson(file, launchSchema);
  const preparation = loadPreparation(repo, key);
  const manifest = launch.manifest;
  const brief = manifest.brief;
  if (
    launch.preparationId !== key ||
    launch.preparationDigest !== briefDigest(preparation) ||
    manifest.repository !== repo.commonDir ||
    manifest.root !== repo.root ||
    manifest.directory !== runDir(repo, manifest.id) ||
    brief.id === key ||
    brief.revision !== preparation.revision ||
    digest(brief.content) !== digest(preparation.content) ||
    digest(brief.research ?? null) !== digest(preparation.research ?? null) ||
    brief.approval?.digest !== briefDigest(brief) ||
    manifest.briefDigest !== briefDigest(brief) ||
    manifest.launchDigest !==
      digest({
        brief: manifest.briefDigest,
        options: manifest.options,
        baseCommit: manifest.baseCommit,
      })
  )
    throw new Error("Corrupt preparation launch identity/digest");
  const directory = briefDir(repo, brief.id);
  ensureJson(path.join(directory, "brief.json"), brief);
  const markdown = path.join(directory, "brief.md");
  if (!fs.existsSync(markdown)) atomicText(markdown, renderBrief(brief));
  ensureJson(path.join(directory, "reservation.json"), manifest);
  materialize(repo, manifest);
  return manifest;
}
/**
 * Reconciliations that held, by preparation: the files they read and wrote,
 * fingerprinted. An unlaunched preparation is never memoized, so it is
 * reconciled as soon as it gains a `launch.json`.
 */
const reconciled = new Map<string, { files: string[]; print: string }>();
function reconcile(repo: Repository, key: string): void {
  const directory = preparationDir(repo, key);
  const launch = path.join(directory, "launch.json");
  if (!fs.existsSync(launch)) {
    reconciled.delete(directory);
    return;
  }
  const cached = reconciled.get(directory);
  if (cached && fingerprint(cached.files) === cached.print) return;
  const manifest = preparationLaunch(repo, key);
  if (!manifest) return;
  const brief = briefDir(repo, manifest.brief.id);
  const files = [
    launch,
    path.join(directory, "preparation.json"),
    ...["brief.json", "brief.md", "reservation.json"].map((name) =>
      path.join(brief, name),
    ),
    ...["manifest.json", "brief.md"].map((name) =>
      path.join(manifest.directory, name),
    ),
  ];
  reconciled.set(directory, { files, print: fingerprint(files) });
}
/** Called only after final extension-owned approval of this exact revision and configuration. */
export function launchPreparation(
  repo: Repository,
  key: string,
  expected: string,
  options: RunOptions,
  baseCommit: string,
): Manifest {
  const replay = () => {
    const saved = preparationLaunch(repo, key);
    if (
      saved &&
      (briefDigest(loadPreparation(repo, key)) !== expected ||
        digest(saved.options) !== digest(options) ||
        saved.baseCommit !== baseCommit)
    )
      throw new Error("Launch approval changed");
    return saved;
  };
  const saved = replay();
  if (saved) return saved;
  const directory = preparationDir(repo, key);
  const owner = acquireOwnership(`${directory}.lock`);
  try {
    const existing = replay();
    if (existing) return existing;
    const preparation = loadPreparation(repo, key);
    if (briefDigest(preparation) !== expected)
      throw new Error("Preparation revision changed");
    const brief: Brief = { ...preparation, id: id("brief") };
    brief.approval = {
      digest: briefDigest(brief),
      at: new Date().toISOString(),
    };
    const manifest = createManifest(repo, brief, options, baseCommit);
    writeJson(path.join(directory, "launch.json"), {
      version: 1,
      preparationId: key,
      preparationDigest: expected,
      manifest,
    });
    return preparationLaunch(repo, key) as Manifest;
  } finally {
    owner.release();
  }
}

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
