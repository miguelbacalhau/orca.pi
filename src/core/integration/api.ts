/**
 * `integrate(options)` prepares, verifies, and conditionally publishes a merge.
 * Registers nothing with Pi and does not use the session worktree store.
 *
 * Callers provide a stable `operationId`, the repository `cwd`, a full
 * `targetRef`, an immutable source commit, versioned checks with JSON inputs,
 * and an `IntegrationStore` (`fileIntegrationStore` is an fsynced append
 * journal). Resume with the same operation, source, check identities, and
 * store; a mutable source ref that moved is rejected.
 *
 * Only unoccupied branch refs are supported: `targetAccess:
 * "exclusive-unoccupied"` is the caller's assertion that no external checkout
 * or worktree registration touches the target during publication. Checked-out
 * and symbolic targets are refused before any mutation.
 *
 * Preparation merges the source into a detached candidate retained under
 * `refs/orca/integration/<operationId>`, runs the checks there with an owned
 * exec and cancellation signal, and verifies commit, tree, tracked and
 * untracked files, and a digest of tracked bytes and modes before publishing.
 * Conflicts and failed checks leave the target untouched and keep the
 * candidate for inspection. Publication takes a lock keyed by the Git common
 * directory and target ref, writes durable intent, then performs Git's
 * expected-value `update-ref`; a moved target returns `stale-target` and needs
 * a newly prepared operation.
 *
 * After an interruption, an unfinished preparation (a crash, a throw, a
 * cancellation, or failed checks) discards its candidate and prepares again,
 * since nothing was published before intent. An intent whose target is still
 * at the expected commit continues from the retained candidate, and a target
 * already at the candidate reconstructs the receipt without repeating merge
 * or checks. Anything else raises `ManualRecovery`; unresolved intent and
 * candidate refs must never be discarded to get around it. Success returns a receipt and a
 * separate cleanup outcome; a missing receipt is not evidence that publication
 * failed, and a published commit is never rolled back. Git runs with
 * `core.fsync=all` so retained objects and refs share the durability boundary.
 * `onProgress` is a fault-injection hook at the prepared, intent, before-CAS,
 * after-CAS, and receipt boundaries.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { Check } from "typebox/value";
import {
  acquireOwnership,
  durableAppend,
  durableDirectory,
  ExecutionScope,
  ManualRecovery,
  readDurableLines,
  scopedExec,
  syncDirectory,
} from "../execution/api.ts";
import { integrationGit } from "../worktree/api.ts";

export interface CheckIdentity {
  id: string;
  version: number;
  input: unknown;
}
export interface IntegrationCheck extends CheckIdentity {
  run(
    context: {
      cwd: string;
      signal: AbortSignal;
      exec: ReturnType<typeof scopedExec>;
    },
    input: unknown,
  ): Promise<{ ok: boolean; detail?: string }>;
}
export interface CheckEvidence extends CheckIdentity {
  result: { ok: boolean; detail?: string };
}
export interface IntegrationReceipt {
  operationId: string;
  repository: string;
  targetRef: string;
  source: string;
  originalTarget: string;
  acceptedCommit: string;
  checks: CheckEvidence[];
}
export interface IntegrationRecord {
  operationId: string;
  repository: string;
  targetRef: string;
  source: string;
  expected: string;
  candidatePath: string;
  candidateRef: string;
  phase: "preparing" | "prepared" | "intent" | "published";
  checkIdentities: CheckIdentity[];
  candidate?: string;
  tree?: string;
  trackedDigest?: string;
  checks?: CheckEvidence[];
  receipt?: IntegrationReceipt;
}
/** Must flush a complete replacement/append before returning; never acknowledge partial writes. */
export interface IntegrationStore {
  read(): unknown | undefined;
  write(record: IntegrationRecord): void;
}
export interface IntegrationOptions {
  operationId: string;
  cwd: string;
  /** Parent for detached candidates; defaults to the repository's integration directory. */
  candidateRoot?: string;
  /** Only full refs/heads/... targeting an unoccupied branch are supported. */
  targetRef: string;
  /** Caller excludes checkout/branch switches and worktree registration during publication.
   * External direct ref writers remain safe through CAS. */
  targetAccess: "exclusive-unoccupied";
  source: string;
  checks: readonly IntegrationCheck[];
  store: IntegrationStore;
  signal?: AbortSignal;
  /** Called only after this operation's children drained and its ownership was released. */
  onDrained?(): void;
  /**
   * Prepares a freshly merged candidate before its tracked bytes are
   * recorded and its checks run: installs dependencies and places
   * credentials. It must leave tracked files byte-identical and the tree
   * clean, or the candidate fails its own verification.
   */
  provision?(candidatePath: string): Promise<void>;
  /** Fault injection/observation, awaited at durable protocol boundaries. */
  onProgress?(
    point: "prepared" | "intent" | "before-cas" | "after-cas" | "receipt",
  ): Promise<void>;
}
export type IntegrationResult =
  | {
      status: "integrated";
      receipt: IntegrationReceipt;
      cleanup: { ok: boolean; error?: string };
    }
  | { status: "conflict"; conflicts: string[]; candidatePath: string }
  | { status: "checks-failed"; checks: CheckEvidence[]; candidatePath: string }
  | { status: "stale-target"; expected: string; actual: string }
  | { status: "unsupported-target"; reason: string }
  | { status: "manual-recovery"; reason: string };

const identitySchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    version: Type.Integer({ minimum: 1 }),
    input: Type.Unknown(),
  },
  { additionalProperties: false },
);
// Use a flattened schema: evidence has all identity fields plus its result.
const checkSchema = Type.Object(
  {
    ...identitySchema.properties,
    result: Type.Object(
      { ok: Type.Boolean(), detail: Type.Optional(Type.String()) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const receiptSchema = Type.Object(
  {
    operationId: Type.String(),
    repository: Type.String(),
    targetRef: Type.String(),
    source: Type.String(),
    originalTarget: Type.String(),
    acceptedCommit: Type.String(),
    checks: Type.Array(checkSchema),
  },
  { additionalProperties: false },
);

export { receiptSchema as integrationReceiptSchema };

const recordSchema = Type.Object(
  {
    operationId: Type.String(),
    repository: Type.String(),
    targetRef: Type.String(),
    source: Type.String(),
    expected: Type.String(),
    candidatePath: Type.String(),
    candidateRef: Type.String(),
    phase: Type.Union([
      Type.Literal("preparing"),
      Type.Literal("prepared"),
      Type.Literal("intent"),
      Type.Literal("published"),
    ]),
    checkIdentities: Type.Array(identitySchema),
    candidate: Type.Optional(Type.String()),
    tree: Type.Optional(Type.String()),
    trackedDigest: Type.Optional(Type.String()),
    checks: Type.Optional(Type.Array(checkSchema)),
    receipt: Type.Optional(receiptSchema),
  },
  { additionalProperties: false },
);

function snapshot<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value));
  if (!isDeepStrictEqual(value, copy))
    throw new Error("integration evidence must be lossless JSON");
  return copy;
}

export function fileIntegrationStore(file: string): IntegrationStore {
  return {
    read() {
      if (!fs.existsSync(file)) return undefined;
      // A torn tail was never acknowledged; the next write cuts it off.
      const { records } = readDurableLines(file);
      for (const record of records)
        if (!Check(recordSchema, record))
          throw new Error("malformed integration record");
      return records.at(-1);
    },
    write(record) {
      durableDirectory(path.dirname(file));
      durableAppend(file, record);
    },
  };
}

/**
 * Prepare and check outside the target lock, then CAS the exact verified commit.
 * Checked-out targets are refused: Git has no atomic ref/index/files transaction.
 * The caller must exclude external checkout/worktree registration changes during
 * publication. Orca's locks coordinate Orca publishers, not arbitrary Git clients.
 */
export async function integrate(
  options: IntegrationOptions,
): Promise<IntegrationResult> {
  if (!/^[a-zA-Z0-9-]+$/.test(options.operationId))
    throw new Error(
      "operationId must contain only letters, digits and hyphens",
    );
  if (options.targetAccess !== "exclusive-unoccupied")
    return {
      status: "unsupported-target",
      reason: "exclusive access to an unoccupied target is required",
    };
  if (!options.targetRef.startsWith("refs/heads/"))
    return {
      status: "unsupported-target",
      reason: "a full branch ref is required",
    };
  const probeScope = new ExecutionScope(options.signal);
  let repository: string;
  try {
    repository = await integrationGit(
      { exec: scopedExec(probeScope) },
      options.cwd,
    ).repository();
  } finally {
    probeScope.close();
    await probeScope.drain();
  }
  const root = path.join(repository, "orca-integration");
  durableDirectory(root);
  syncDirectory(repository);
  let owner: ReturnType<typeof acquireOwnership>;
  try {
    owner = acquireOwnership(
      path.join(root, `operation-${options.operationId}.lock`),
    );
  } catch (error) {
    // Nothing started, so nothing is left to drain.
    options.onDrained?.();
    throw error;
  }
  const scope = new ExecutionScope(options.signal);
  const exec = scopedExec(scope);
  const git = integrationGit({ exec }, repository);
  const persist = (record: IntegrationRecord) => {
    scope.assertOpen();
    options.store.write(snapshot(record));
  };
  let publicationOwner: ReturnType<typeof acquireOwnership> | undefined;
  try {
    await git.run(["check-ref-format", options.targetRef]);
    if (
      (await git
        .run(["symbolic-ref", "-q", options.targetRef])
        .catch(() => "")) !== ""
    )
      return {
        status: "unsupported-target",
        reason: "symbolic target refs are unsupported",
      };
    const identities = snapshot(
      options.checks.map(({ id, version, input }) => ({ id, version, input })),
    );
    if (
      new Set(identities.map((check) => check.id)).size !== identities.length ||
      identities.some((check) => !Check(identitySchema, check))
    )
      throw new Error("check identities must be valid and unique");
    const candidatePath = path.join(
      options.candidateRoot ? fs.realpathSync(options.candidateRoot) : root,
      `candidate-${options.operationId}`,
    );
    const candidateRef = `refs/orca/integration/${options.operationId}`;
    const saved = options.store.read();
    if (saved !== undefined && !Check(recordSchema, saved))
      throw new Error("malformed integration record");
    let record =
      saved === undefined ? undefined : snapshot(saved as IntegrationRecord);
    if (
      record &&
      (record.operationId !== options.operationId ||
        record.repository !== repository ||
        record.targetRef !== options.targetRef ||
        record.candidatePath !== candidatePath ||
        record.candidateRef !== candidateRef ||
        !isDeepStrictEqual(record.checkIdentities, identities))
    )
      throw new Error("integration record identity/input mismatch");
    if (record && record.source !== (await git.resolve(options.source)))
      throw new Error(
        "integration source changed; resume with the recorded immutable source",
      );
    if (await git.occupied(options.targetRef))
      return {
        status: "unsupported-target",
        reason:
          "target is checked out in a worktree; publishing into an occupied worktree is not supported",
      };
    if (record?.phase === "preparing") {
      // Found under the operation lock, a preparation always stopped: a
      // crash, a throw, a cancellation, or failed checks a continue retries.
      // Nothing was published, since intent comes first, so its scratch
      // candidate is discarded and prepared again against today's target.
      await git.discardCandidate(record.candidatePath, record.candidateRef);
      record = undefined;
    }
    if (!record) {
      record = {
        operationId: options.operationId,
        repository,
        targetRef: options.targetRef,
        source: await git.resolve(options.source),
        expected: await git.resolve(options.targetRef),
        candidatePath,
        candidateRef,
        phase: "preparing",
        checkIdentities: identities,
      };
      persist(record); // Includes candidate path and ref before creating either.
      const prepared = await git.prepare(
        candidatePath,
        record.expected,
        record.source,
      );
      if (prepared.status === "conflict") return { ...prepared, candidatePath };
      const candidate = prepared.commit;
      scope.assertOpen();
      await options.provision?.(candidatePath);
      const tree = await git.tree(candidate);
      await git.retain(candidateRef, candidate);
      const trackedDigest = await git.trackedDigest(candidatePath);
      const checks: CheckEvidence[] = [];
      for (const check of options.checks) {
        scope.assertOpen();
        const result = await check.run(
          { cwd: candidatePath, signal: scope.signal, exec },
          snapshot(check.input),
        );
        if (
          !Check(checkSchema, {
            id: check.id,
            version: check.version,
            input: check.input,
            result,
          })
        )
          throw new Error(`invalid check result: ${check.id}`);
        checks.push({
          id: check.id,
          version: check.version,
          input: snapshot(check.input),
          result: snapshot(result),
        });
      }
      if (checks.some((check) => !check.result.ok))
        return { status: "checks-failed", checks, candidatePath };
      if (
        !(await git.candidateMatches(
          candidatePath,
          candidate,
          tree,
          trackedDigest,
        ))
      )
        throw new ManualRecovery(
          "checks changed the candidate commit, index or files",
        );
      record = {
        ...record,
        phase: "prepared",
        candidate,
        tree,
        trackedDigest,
        checks,
      };
      persist(record);
      await options.onProgress?.("prepared");
    }
    const { candidate, tree, trackedDigest, checks } = record;
    if (
      !candidate ||
      !tree ||
      !trackedDigest ||
      !checks ||
      checks.some((check) => !check.result.ok) ||
      !isDeepStrictEqual(
        checks.map(({ id, version, input }) => ({ id, version, input })),
        identities,
      )
    )
      throw new Error("incomplete prepared integration evidence");
    const receipt: IntegrationReceipt = {
      operationId: record.operationId,
      repository,
      targetRef: record.targetRef,
      source: record.source,
      originalTarget: record.expected,
      acceptedCommit: candidate,
      checks,
    };
    if (
      record.phase === "published" &&
      !isDeepStrictEqual(record.receipt, receipt)
    )
      throw new Error("inconsistent integration receipt");
    // Publication processes are also owned by the operation lock. The target lock
    // remains until these have drained, including on callback/persistence failures.
    const key = createHash("sha256").update(options.targetRef).digest("hex");
    publicationOwner = acquireOwnership(path.join(root, `target-${key}.lock`));
    if (await git.occupied(record.targetRef))
      return {
        status: "unsupported-target",
        reason: "target became checked out",
      };
    const actual = await git.resolve(record.targetRef);
    if (actual !== candidate && actual !== record.expected) {
      if (record.phase === "intent" || record.phase === "published")
        throw new ManualRecovery(
          "target moved after publication intent; preserve candidate and receipt evidence",
        );
      return { status: "stale-target", expected: record.expected, actual };
    }
    if (
      actual !== candidate ||
      (record.phase === "prepared" && candidate === record.expected)
    ) {
      if (record.phase === "published")
        throw new ManualRecovery(
          "published target was moved back; refusing to republish",
        );
      if (
        (await git.resolve(candidateRef)) !== candidate ||
        (await git.tree(candidate)) !== tree ||
        !(await git.candidateMatches(
          candidatePath,
          candidate,
          tree,
          trackedDigest,
        ))
      )
        throw new ManualRecovery(
          "prepared candidate no longer matches verification evidence",
        );
      record = { ...record, phase: "intent" };
      persist(record);
      await options.onProgress?.("intent");
      if (await git.occupied(record.targetRef))
        throw new ManualRecovery(
          "target became checked out during publication",
        );
      await options.onProgress?.("before-cas");
      if (await git.occupied(record.targetRef))
        throw new ManualRecovery(
          "target became checked out before conditional publication",
        );
      if (
        (await git
          .run(["symbolic-ref", "-q", record.targetRef])
          .catch(() => "")) !== ""
      )
        throw new ManualRecovery(
          "target became symbolic before conditional publication",
        );
      if (!(await git.publish(record.targetRef, candidate, record.expected)))
        return {
          status: "stale-target",
          expected: record.expected,
          actual: await git.resolve(record.targetRef),
        };
      await options.onProgress?.("after-cas");
    } else if (record.phase === "prepared") {
      // A matching commit without our intent could have been published externally.
      throw new ManualRecovery(
        "target matches candidate without publication intent",
      );
    }
    if (
      (await git.resolve(record.targetRef)) !== candidate ||
      (await git.occupied(record.targetRef))
    )
      throw new ManualRecovery(
        "target changed or became checked out after publication",
      );
    if ((await git.tree(candidate)) !== tree)
      throw new ManualRecovery("candidate tree differs from evidence");
    persist({ ...record, phase: "published", receipt });
    await options.onProgress?.("receipt");
    let cleanup: { ok: boolean; error?: string } = { ok: true };
    try {
      if (fs.existsSync(candidatePath))
        await git.removeCandidate(candidatePath, candidateRef, candidate);
      else if (await git.resolve(candidateRef).catch(() => undefined))
        await git.run(["update-ref", "-d", candidateRef, candidate]);
    } catch (error) {
      cleanup = { ok: false, error: String(error) };
    }
    return { status: "integrated", receipt, cleanup };
  } catch (error) {
    if (error instanceof ManualRecovery)
      return { status: "manual-recovery", reason: error.message };
    throw error;
  } finally {
    scope.close();
    await scope.drain();
    publicationOwner?.release();
    owner.release();
    options.onDrained?.();
  }
}
