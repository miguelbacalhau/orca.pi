import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import {
  acquireOwnership,
  durableAppend,
  durableDirectory,
  readDurableLines,
  syncDirectory,
} from "../../core/execution/api.ts";
import { integrationReceiptSchema } from "../../core/integration/api.ts";
import {
  type Exec,
  locateRepo,
  reserveUnoccupiedTarget,
} from "../../core/worktree/api.ts";
import {
  type Brief,
  type BriefContent,
  briefSchema,
  contentSchema,
  identifier,
  investigationIdentitySchema,
  investigationRecordSchema,
  optionsSchema,
  type RunOptions,
  reviewSchema,
  unique,
  VERSION,
  validate,
} from "./contracts.ts";

export interface Repository {
  commonDir: string;
  root: string;
  storage: string;
}
export async function repository(exec: Exec, cwd: string): Promise<Repository> {
  const location = await locateRepo(exec, cwd);
  if (location.kind === "none") throw new Error(location.reason);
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
export function loadBrief(repo: Repository, key: string): Brief {
  const brief = readJson(
    path.join(briefDir(repo, key), "brief.json"),
    briefSchema,
  );
  if (brief.id !== key) throw new Error("Brief identity mismatch");
  const reservation = path.join(briefDir(repo, key), "reservation.json");
  if (fs.existsSync(reservation)) {
    const manifest = readJson(reservation, manifestSchema);
    brief.reservation = {
      runId: manifest.id,
      manifestDigest: digest(manifest),
    };
  }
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
export function saveDraft(
  repo: Repository,
  content: BriefContent,
  existing?: { id: string; revision: number },
  research?: Brief["research"],
): Brief {
  validate(contentSchema, content, "brief");
  unique(
    content.requirements.map((r) => r.id),
    "brief requirements",
  );
  const key = existing?.id ?? id("brief");
  const directory = briefDir(repo, key);
  const owner = acquireOwnership(`${directory}.lock`);
  try {
    const prior = existing ? loadBrief(repo, key) : undefined;
    if (prior?.reservation)
      throw new Error(
        "Brief already reserved; create a new brief after stopping its run",
      );
    if (prior && prior.revision !== existing?.revision)
      throw new Error("Brief revision changed");
    const now = new Date().toISOString();
    const brief: Brief = {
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
    writeJson(path.join(directory, "brief.json"), brief);
    atomicText(path.join(directory, "brief.md"), renderBrief(brief));
    return brief;
  } finally {
    owner.release();
  }
}
/** Called only after an extension-owned interaction. No approval boolean is accepted from a tool. */
export function approveBrief(
  repo: Repository,
  key: string,
  expected: string,
): Brief {
  const owner = acquireOwnership(`${briefDir(repo, key)}.lock`);
  try {
    const brief = loadBrief(repo, key);
    if (briefDigest(brief) !== expected || brief.reservation)
      throw new Error("Approval revision changed or already claimed");
    brief.approval = { digest: expected, at: new Date().toISOString() };
    writeJson(path.join(briefDir(repo, key), "brief.json"), brief);
    return brief;
  } finally {
    owner.release();
  }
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
export function reserveRun(
  repo: Repository,
  brief: Brief,
  options: RunOptions,
  baseCommit: string,
): Manifest {
  const directory = briefDir(repo, brief.id);
  const owner = acquireOwnership(`${directory}.lock`);
  try {
    const current = loadBrief(repo, brief.id);
    if (current.reservation)
      throw new Error(
        `Brief reserved by ${current.reservation.runId}; open /orca list`,
      );
    if (
      briefDigest(current) !== briefDigest(brief) ||
      current.approval?.digest !== briefDigest(brief)
    )
      throw new Error("Approved revision changed");
    const manifest = createManifest(repo, current, options, baseCommit);
    validate(manifestSchema, manifest, "manifest");
    // The complete reservation precedes allocation. Any interruption can reconstruct this exact run.
    writeJson(path.join(directory, "reservation.json"), manifest);
    materialize(repo, manifest);
    return manifest;
  } finally {
    owner.release();
  }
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
  heartbeat: Type.Object({ token: string }),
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
    round: Type.Integer({ minimum: 0, maximum: 2 }),
    tree: string,
    bytes: string,
    message: string,
    previous: reviewSchema,
    findings: reviewSchema.properties.findings,
    checks: Type.Array(
      Type.Object({ id: string, ok: Type.Boolean(), detail: string }),
    ),
  }),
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
  "research-intent": Type.Object({
    cwd: string,
    branch: string,
    commit: string,
  }),
  "plan-amendment": Type.Object({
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
  "resolution-reopened": Type.Object({ reportDigest: string, archive: string }),
};
function validateEvent(value: unknown, label: string): OrcaEvent {
  const entry = validate(eventSchema, value, label);
  const schema = payloadSchemas[entry.type];
  if (!schema) throw new Error(`Corrupt Orca event type: ${entry.type}`);
  validate(schema, entry.data, `${label}: ${entry.type}`);
  return entry;
}
export function events(directory: string): OrcaEvent[] {
  const file = path.join(directory, "events.jsonl");
  if (!fs.existsSync(file)) return [];
  const lines = readDurableLines(file);
  if (lines.truncated)
    throw new Error(`Truncated Orca journal ${file}; manual recovery required`);
  return lines.records.map((v) => validateEvent(v, file));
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
export function manifests(repo: Repository): Manifest[] {
  reconcileLaunches(repo);
  // Reservations are authoritative, including crashes before the run directory existed.
  return briefs(repo)
    .filter((b) => b.reservation)
    .map((b) => {
      const manifest = readJson(
        path.join(briefDir(repo, b.id), "reservation.json"),
        manifestSchema,
      );
      if (
        manifest.repository !== repo.commonDir ||
        manifest.root !== repo.root ||
        manifest.directory !== runDir(repo, manifest.id) ||
        manifest.brief.id !== b.id ||
        manifest.briefDigest !== briefDigest(manifest.brief) ||
        manifest.launchDigest !==
          digest({
            brief: manifest.briefDigest,
            options: manifest.options,
            baseCommit: manifest.baseCommit,
          })
      )
        throw new Error(`Corrupt launch identity/digest: ${manifest.id}`);
      return manifest;
    });
}
export function loadManifest(repo: Repository, key: string): Manifest {
  const manifest = manifests(repo).find((m) => m.id === key);
  if (!manifest) throw new Error(`Unknown reserved run ${key}`);
  materialize(repo, manifest);
  if (
    manifest.briefDigest !== briefDigest(manifest.brief) ||
    manifest.launchDigest !==
      digest({
        brief: manifest.briefDigest,
        options: manifest.options,
        baseCommit: manifest.baseCommit,
      })
  )
    throw new Error("Launch snapshot digest mismatch");
  return manifest;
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
export function terminalEvent(history: OrcaEvent[]): OrcaEvent | undefined {
  const reopened = history.findLastIndex(
    (e) => e.type === "resolution-reopened",
  );
  return history.slice(reopened + 1).findLast((e) => e.type === "terminal");
}

export function requestCancellation(manifest: Manifest): string {
  if (terminalEvent(events(manifest.directory))) return "Run already finished";
  const ownerFile = path.join(manifest.directory, "owner", "owner.jsonl");
  if (!fs.existsSync(ownerFile))
    return "No active owner; open /orca list to continue the run or inspect recovery evidence";
  const records = readDurableLines(ownerFile);
  const owner = validate(
    Type.Object(
      { type: Type.Literal("owner"), token: Type.String() },
      { additionalProperties: true },
    ),
    records.records[0],
    "owner",
  );
  if (records.truncated)
    throw new Error("Uncertain owner; preserve ownership evidence");
  const request = {
    id: id("cancel"),
    runId: manifest.id,
    owner: owner.token,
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
  const owner = fs.existsSync(path.join(manifest.directory, "owner"));
  let latestOwner = history.findLast((e) => e.type === "owner")?.data as
    | { token: string }
    | undefined;
  if (owner) {
    latestOwner = undefined;
    try {
      const evidence = readDurableLines(
        path.join(manifest.directory, "owner", "owner.jsonl"),
      );
      if (evidence.truncated)
        throw new Error("Corrupt truncated ownership evidence");
      latestOwner = validate(
        Type.Object({ type: Type.Literal("owner"), token: string }),
        evidence.records[0],
        "Orca owner",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const heartbeat = history.findLast(
    (e) =>
      e.type === "heartbeat" &&
      (e.data as { token?: string }).token === latestOwner?.token,
  );
  const recent = heartbeat && Date.now() - Date.parse(heartbeat.at) < 10000;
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
            stage: "planned",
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
        : owner
          ? recent
            ? "running-recently-observed"
            : "owned-or-uncertain"
          : "interrupted",
    owned: owner,
    owner: latestOwner,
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
function reconcileLaunches(repo: Repository): void {
  for (const key of directories(path.join(repo.storage, "preparations")))
    preparationLaunch(repo, key);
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

/** Uses the same owner lock as controller startup to close archive/start races. */
export function archiveRun(manifest: Manifest): void {
  const owner = acquireOwnership(path.join(manifest.directory, "owner"));
  try {
    const history = events(manifest.directory);
    const prior = history.findLast((entry) => entry.type === "owner");
    if (
      prior &&
      !history.some(
        (entry) =>
          entry.type === "drained" &&
          (entry.data as { owner: string }).owner ===
            (prior.data as { token: string }).token,
      )
    )
      throw new Error(
        "Run has not established drain; preserve recovery evidence",
      );
    const lineage = history.findLast(
      (entry) => entry.type === "workflow-lineage",
    )?.data as { directory: string } | undefined;
    if (lineage && fs.existsSync(path.join(lineage.directory, "owner")))
      throw new Error(
        "Unresolved workflow owner; establish drain before archiving",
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
