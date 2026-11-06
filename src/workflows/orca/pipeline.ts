import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import { ManualRecovery } from "../../core/execution/api.ts";
import {
  fileIntegrationStore,
  type IntegrationCheck,
  type IntegrationOptions,
  type IntegrationReceipt,
  type IntegrationRecord,
  type IntegrationResult,
  integrate,
} from "../../core/integration/api.ts";
import {
  type Command,
  changeSchema,
  type Decline,
  declineSchema,
  type Finding,
  fixLocation,
  type Item,
  type Review,
  recordedReviewSchema,
  repairSchema,
  repeatedFindings,
  reviewBlocks,
  reviewEscalations,
  reviewOpen,
  reviewSchema,
  type Spec,
  VERSION,
  validate,
} from "./contracts.ts";
import type { PlannedItem } from "./planning.ts";
import {
  agentCheck,
  type RepairContext,
  type ReviewContext,
  repairPrompt,
  reviewPrompt,
} from "./prompts.ts";
import type { Runtime } from "./runtime.ts";
import { digest, event, events, readJson, writeJson } from "./store.ts";

export interface Delivery {
  item: string;
  source: string;
  receipt: IntegrationReceipt;
}
export class PublicationQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run);
    this.tail = next.catch(() => {});
    return next;
  }
}

/** Join independently owned integration children to the enclosing workflow's drain.
 * This survives first-terminal-wins cancellation, which can otherwise hide a later
 * nested drain failure behind an already-settled `aborted` workflow result. */
async function ownedIntegration(
  runtime: Runtime,
  options: IntegrationOptions,
): Promise<IntegrationResult> {
  const controller = new AbortController();
  let resolveDrain: () => void = () => {};
  let rejectDrain: (error: unknown) => void = () => {};
  const drained = new Promise<void>((resolve, reject) => {
    resolveDrain = resolve;
    rejectDrain = reject;
  });
  void drained.catch(() => {});
  let confirmed = false;
  try {
    runtime.wf.scope.registerChild({
      kill: () => controller.abort(),
      drain: () => drained,
    });
    const result = await integrate({
      ...options,
      signal: AbortSignal.any([runtime.wf.signal, controller.signal]),
      onDrained: () => {
        confirmed = true;
        resolveDrain();
      },
    });
    if (!confirmed)
      rejectDrain(
        new ManualRecovery(
          `Integration ${options.operationId} has unresolved ownership`,
        ),
      );
    return result;
  } catch (error) {
    if (!confirmed) rejectDrain(error);
    throw error;
  }
}
export function integrationChecks(runtime: Runtime): IntegrationCheck[] {
  return runtime.manifest.options.checks.map((command) => ({
    id: command.id,
    version: VERSION,
    input: {
      command,
      setup: runtime.manifest.options.setup,
      cleanup: runtime.manifest.options.cleanup,
      environment: runtime.manifest.options.environmentPolicy,
    },
    async run(ctx) {
      // Setup outputs must be removed by the explicit cleanup policy. integrate()
      // additionally verifies HEAD, index, tracked bytes and untracked files.
      try {
        await runtime.checks(
          { exec: ctx.exec },
          ctx.cwd,
          runtime.manifest.options.setup,
          `integration-${command.id}-setup`,
        );
        const evidence = await runtime.commands(
          { exec: ctx.exec },
          ctx.cwd,
          [command],
          `integration-${path.basename(ctx.cwd)}-${command.id}`,
        );
        return {
          ok: evidence.every((e) => e.ok),
          detail: JSON.stringify(evidence),
        };
      } finally {
        await runtime.checks(
          { exec: ctx.exec },
          ctx.cwd,
          runtime.manifest.options.cleanup,
          `integration-${command.id}-cleanup`,
        );
      }
    },
  }));
}

/**
 * Stages the checkout's changes and returns the staged tree. With `files`,
 * a change outside them is out of contract; without, every change is
 * staged (a loop's phases own no files exclusively).
 */
async function stageOwned(
  runtime: Runtime,
  cwd: string,
  files: readonly string[] | undefined,
): Promise<{ tree: string; bytes: string }> {
  const git = runtime.git;
  const changed = (await git.run(["diff", "HEAD", "--name-only", "-z"], cwd))
    .split("\0")
    .filter(Boolean);
  const untracked = (
    await git.run(["ls-files", "--others", "--exclude-standard", "-z"], cwd)
  )
    .split("\0")
    .filter(Boolean);
  for (const file of [...changed, ...untracked])
    if (files && !files.includes(file))
      throw new Error(`Out-of-contract file ${file}; retained at ${cwd}`);
  const paths = [...new Set([...changed, ...untracked])];
  if (paths.length) await git.run(["add", "--", ...paths], cwd);
  return {
    tree: await git.run(["write-tree"], cwd),
    bytes: await git.trackedDigest(cwd),
  };
}

async function commitReviewed(
  runtime: Runtime,
  key: string,
  cwd: string,
  parent: string,
  tree: string,
  bytes: string,
  message: string,
): Promise<string> {
  return runtime.wf.step(
    {
      id: `${key}/commit`,
      version: VERSION,
      input: Type.Unknown(),
      output: Type.String(),
      metadata: Type.Unknown(),
      maxAttempts: 2,
      recovery: {
        kind: "reconcile",
        reconcile: async (_p, _input, previous) => {
          const actual = await runtime.git.run(["rev-parse", "HEAD"], cwd);
          if (actual === parent) return { action: "restart" };
          const firstParent = await runtime.git.run([
            "rev-parse",
            `${actual}^`,
          ]);
          if (
            (await runtime.git.tree(actual)) !== tree ||
            firstParent !== parent ||
            !(await runtime.git.clean(cwd))
          )
            return {
              action: "manual",
              reason: `Commit content/parent changed at ${cwd}`,
            };
          if (previous.status === "completed" && actual !== previous.output)
            return { action: "manual", reason: "Committed branch moved" };
          return { action: "completed", value: actual };
        },
      },
    },
    { cwd, parent, tree, bytes, message },
    async (p) => {
      if (
        (await runtime.git.run(["write-tree"], cwd)) !== tree ||
        (await runtime.git.trackedDigest(cwd)) !== bytes ||
        (await runtime.git.run(["rev-parse", "HEAD"], cwd)) !== parent
      )
        throw new Error("Reviewed content changed before commit");
      p.intent({ cwd, parent, tree, message });
      await runtime.git.run(["commit", "--allow-empty", "-m", message], cwd);
      const actual = await runtime.git.run(["rev-parse", "HEAD"], cwd);
      if (
        (await runtime.git.tree(actual)) !== tree ||
        (await runtime.git.run(["rev-parse", `${actual}^`])) !== parent ||
        !(await runtime.git.clean(cwd))
      )
        throw new ManualRecovery(
          "Commit hooks changed reviewed content; retained for inspection",
        );
      event(runtime.manifest.directory, "committed", {
        key,
        commit: actual,
        tree,
      });
      return actual;
    },
  );
}

/**
 * The checks a review round runs on the staged tree: the item's acceptance,
 * then the project checks its integration must pass, each ID once (an
 * acceptance check wins a shared ID). Publication runs the project checks
 * again on the merge candidate.
 */
export function reviewChecks(
  item: Item,
  projectChecks: readonly Command[],
): Command[] {
  const accepted = new Set(item.acceptance.map((c) => c.id));
  return [
    ...item.acceptance,
    ...projectChecks.filter(
      (c) => item.integrationChecks.includes(c.id) && !accepted.has(c.id),
    ),
  ];
}
const checkResultsSchema = Type.Array(
  Type.Object({
    id: Type.String(),
    ok: Type.Boolean(),
    detail: Type.String(),
  }),
);
export const savedReviewSchema = Type.Object({
  key: Type.String(),
  round: Type.Integer(),
  tree: Type.String(),
  bytes: Type.String(),
  message: Type.String(),
  previous: recordedReviewSchema,
  findings: recordedReviewSchema.properties.findings,
  checks: checkResultsSchema,
  // What the review was told the last repair declined; absent before declines.
  declines: Type.Optional(Type.Array(declineSchema)),
});
type SavedReview = Static<typeof savedReviewSchema>;
const summary = (f: Finding) =>
  `${f.id} (${f.severity}, ${fixLocation(f)}) at ${f.location} — ${f.rationale}`;

/**
 * Where a review round would end the item. The run ends it (`reviewAndCommit`
 * throws); the loop puts it to the user, whose ruling decides what follows.
 * - `amendment`: a fix belongs outside the item (plan, spec or another
 *   item), as a review escalation or a stage's blockers say;
 * - `dispute`: a repair left the reviewed tree unchanged and the review
 *   repeats a blocking finding without rebutting its decline;
 * - `check`: likewise, and a check fails again;
 * - `limit`: the repair rounds are spent and the review still blocks.
 */
export interface StopPoint {
  /** Unique within the item: `implement`, `round-<n>`, `repair-<n>`. */
  id: string;
  round: number;
  kind: "amendment" | "dispute" | "check" | "limit";
  reason: string;
  /** The blocking findings it names: what a ruling can decline. */
  findings: Finding[];
}
/**
 * The user's ruling at a stop point: one more repair round, declining
 * findings with reasons the next review weighs, or committing the tree as
 * it stands. Blocking is the policy's: its `rule` throws instead.
 */
export type Ruling =
  | { kind: "continue" }
  | { kind: "decline"; declines: Decline[] }
  | { kind: "commit" };
/** How a caller other than the run settles the review loop's stop points. */
export interface ReviewPolicy {
  /** Rules on a stop point; throws to end the item another way. */
  rule(stop: StopPoint): Promise<Ruling>;
  /** Stage every change of the checkout, not only the item's files. */
  unowned?: boolean;
  /** The repair stage's output schema: a superset of `repairSchema`. */
  repairSchema?: TSchema;
  /** Sees each repair's output once it is journaled (replays included). */
  repaired?(output: Static<typeof repairSchema>, round: number): void;
}
/**
 * A run's item ended at a stop point no policy ruled on: a fix that belongs
 * outside the item, a repeated finding or failing check over an unchanged
 * tree, or spent repair rounds. An objective's run blocks the phase on it.
 */
export class ItemStopped extends Error {
  constructor(
    message: string,
    readonly stop: StopPoint,
  ) {
    // Named as a plain Error: a run's report reads the same as before.
    super(message);
  }
}
const rulingEventSchema = Type.Object({
  key: Type.String(),
  stop: Type.String(),
  round: Type.Integer(),
  kind: Type.String(),
  ruling: Type.String(),
  declines: Type.Optional(Type.Array(declineSchema)),
});
/** `declines` with `added` merged in, a later reason replacing an earlier one. */
function mergeDeclines(
  declines: readonly Decline[],
  added: readonly Decline[],
): Decline[] {
  const ids = new Set(added.map((d) => d.finding));
  return [...declines.filter((d) => !ids.has(d.finding)), ...added];
}
const blockingFinding = (f: Finding): boolean =>
  (f.severity === "critical" || f.severity === "high") &&
  f.disposition !== "fixed";

/**
 * Checks, reviews and repairs an item's staged work until a review accepts
 * it, then commits exactly the reviewed tree. The controller owns the gates:
 * it runs every check before each review and hands failures to repair with
 * their output; agents see results only as evidence.
 *
 * A round ends the item instead of repairing when
 * - a critical/high finding's fix belongs outside the item (plan, spec or
 *   another item): a contract amendment, which no repair round can make;
 * - a repair left the reviewed tree unchanged and the review repeats a
 *   blocking finding without rebutting the repair's decline, or a check
 *   fails again: the next round would see exactly the same evidence.
 * A decline alone never unblocks: the next fresh review weighs it, and only
 * its findings block.
 *
 * With a `policy`, each of those ends is a `StopPoint` the policy rules on
 * instead, and the rounds are bounded by its rulings rather than by
 * `repairRounds`: a ruling may continue past them.
 */
export async function reviewAndCommit(
  runtime: Runtime,
  key: string,
  cwd: string,
  parent: string,
  spec: Spec,
  item: Item,
  plan: unknown,
  change: Static<typeof changeSchema>,
  policy?: ReviewPolicy,
): Promise<string> {
  const directory = runtime.manifest.directory;
  const repairRounds = runtime.manifest.options.repairRounds;
  const owned = policy?.unowned ? undefined : item.files;
  let previous: Review = { findings: [] };
  let declines: Decline[] = [];
  let message = change.message;
  // A commit intent is recoverable without rerunning checks/reviews over a new diff.
  const committed = events(directory).findLast(
    (e) =>
      e.type === "review-accepted" && (e.data as { key?: string }).key === key,
  )?.data as
    | { key: string; tree: string; bytes: string; message: string }
    | undefined;
  if (committed)
    return commitReviewed(
      runtime,
      key,
      cwd,
      parent,
      committed.tree,
      committed.bytes,
      committed.message,
    );
  // The rulings already made, and the declines they carry into every review.
  const ruled = events(directory)
    .filter(
      (e) => e.type === "ruling" && (e.data as { key?: string }).key === key,
    )
    .map((e) => validate(rulingEventSchema, e.data, "ruling"));
  let userDeclines = ruled.flatMap((r) => r.declines ?? []);
  const rule = async (stop: StopPoint & { error: string }): Promise<Ruling> => {
    const { error, ...point } = stop;
    if (!policy) throw new ItemStopped(error, point);
    const ruling = await policy.rule(point);
    if (!ruled.some((r) => r.stop === stop.id)) {
      const data = {
        key,
        stop: stop.id,
        round: stop.round,
        kind: stop.kind,
        ruling: ruling.kind,
        ...(ruling.kind === "decline" ? { declines: ruling.declines } : {}),
      };
      event(directory, "ruling", data);
      ruled.push(data);
    }
    if (ruling.kind === "decline")
      userDeclines = mergeDeclines(userDeclines, ruling.declines);
    return ruling;
  };
  /** Commits the tree as it stands, staged now: a ruling's "commit anyway". */
  const commitAsIs = async (text: string): Promise<string> => {
    const staged = await stageOwned(runtime, cwd, owned);
    event(directory, "review-accepted", {
      key,
      tree: staged.tree,
      bytes: staged.bytes,
      message: text,
    });
    return commitReviewed(
      runtime,
      key,
      cwd,
      parent,
      staged.tree,
      staged.bytes,
      text,
    );
  };
  if (change.blockers.length) {
    const ruling = await rule({
      id: "implement",
      round: 0,
      kind: "amendment",
      reason: `The implementer reported blockers: ${change.blockers.join("; ")}`,
      findings: [],
      error: `Contract amendment required: ${change.blockers.join("; ")}`,
    });
    if (ruling.kind === "commit") return commitAsIs(message);
  }
  const reviews: SavedReview[] = events(directory)
    .filter(
      (e) => e.type === "review" && (e.data as { key?: string }).key === key,
    )
    .map((e) => validate(savedReviewSchema, e.data, "saved review"));
  const saved = reviews.at(-1);
  // The round before the saved one, as the deadlock check compares against it.
  let prior: Pick<SavedReview, "tree" | "bytes" | "checks"> | undefined =
    saved && reviews.findLast((r) => r.round === saved.round - 1);
  if (saved) {
    previous = saved.previous;
    declines = saved.declines ?? [];
    message = saved.message;
  }
  // Open medium/low findings earn one repair round of their own; a fresh
  // reviewer keeps finding nits, so whatever survives it is only reported.
  let polished = reviews.some(
    (r) =>
      r.round < (saved?.round ?? 0) &&
      !reviewBlocks(r) &&
      reviewOpen(r).length > 0 &&
      r.checks.every((c) => c.ok),
  );
  const commands = reviewChecks(item, runtime.manifest.options.checks);
  for (
    let round = saved?.round ?? 0;
    policy !== undefined || round <= repairRounds;
    round++
  ) {
    if ((await runtime.git.run(["rev-parse", "HEAD"], cwd)) !== parent)
      throw new ManualRecovery("Agent changed HEAD before review");
    const checkedSchema = Type.Object({
      tree: Type.String(),
      bytes: Type.String(),
      checks: checkResultsSchema,
    });
    const recorded = saved?.round === round ? saved : undefined;
    const snapshot =
      recorded ??
      (await runtime.wf.step(
        {
          id: `${key}/checks/round-${round}`,
          version: VERSION,
          input: Type.Unknown(),
          output: checkedSchema,
          maxAttempts: 2,
          recovery: {
            kind: "reconcile",
            reconcile: async (_p, _i, previous) => {
              if (previous.status !== "completed") return { action: "restart" };
              const checked = validate(
                checkedSchema,
                previous.output,
                "checked snapshot",
              );
              if (
                (await runtime.git.trackedDigest(cwd)) !== checked.bytes ||
                (await runtime.git.run(["write-tree"], cwd)) !== checked.tree
              )
                return {
                  action: "manual",
                  reason: "Checked item content changed",
                };
              return { action: "completed", value: checked };
            },
          },
        },
        // The checks are the step's identity: a journal that ran only the
        // acceptance checks never replays as this round's evidence.
        {
          manifest: runtime.identity,
          cwd,
          parent,
          checks: commands,
        },
        async () => {
          const checks = await runtime.commands(
            runtime.wf.exec,
            cwd,
            commands,
            `${key}-checks-${round}`,
          );
          await runtime.cleanup(cwd, `${key}-${round}`);
          return { ...(await stageOwned(runtime, cwd, owned)), checks };
        },
      ));
    const checks = snapshot.checks;
    const diff = recorded
      ? ""
      : await runtime.git.run(["diff", "--cached", "--no-color", parent], cwd);
    // The independent review reads adversarial content and needs no
    // credentials: it runs with this run's secret links stripped.
    const review: Review = recorded
      ? { findings: recorded.findings }
      : await runtime.withoutSecrets(cwd, () =>
          runtime.stage(
            "review",
            `${key}/review/round-${round}`,
            cwd,
            {
              spec,
              item,
              plan,
              previous,
              declines,
              parent,
              tree: snapshot.tree,
              bytes: snapshot.bytes,
              commands: commands.map(agentCheck),
              checks,
              diff,
            } satisfies ReviewContext,
            reviewSchema,
            { compose: reviewPrompt },
          ),
        );
    if (!recorded) {
      if (
        (await runtime.git.trackedDigest(cwd)) !== snapshot.bytes ||
        (await runtime.git.run(["write-tree"], cwd)) !== snapshot.tree
      )
        throw new Error("Reviewed content changed during review");
      event(directory, "review", {
        key,
        round,
        tree: snapshot.tree,
        bytes: snapshot.bytes,
        message,
        previous,
        findings: review.findings,
        checks,
        declines,
      });
    }
    let stop: (StopPoint & { error: string }) | undefined;
    const escalated = reviewEscalations(review);
    if (escalated.length)
      stop = {
        id: `round-${round}`,
        round,
        kind: "amendment",
        reason: `The review found what the item's own files cannot fix: ${escalated.map(summary).join("; ")}`,
        findings: escalated,
        error: `Contract amendment required: review of ${key} found what its own files cannot fix: ${escalated.map(summary).join("; ")}`,
      };
    else if (prior?.tree === snapshot.tree && prior.bytes === snapshot.bytes) {
      const repeated = repeatedFindings(previous, review, declines);
      const failing = checks.filter(
        (c) => !c.ok && prior?.checks.some((p) => p.id === c.id && !p.ok),
      );
      const what = [
        ...repeated.map((f) => `the review repeated ${summary(f)}`),
        ...failing.map((c) => `check ${c.id} failed again`),
      ].join("; ");
      if (repeated.length || failing.length)
        stop = {
          id: `round-${round}`,
          round,
          kind: repeated.length ? "dispute" : "check",
          reason: `The repair left the reviewed tree unchanged and ${what}`,
          findings: repeated,
          error: `Unresolvable finding on ${key}: the repair left the reviewed tree unchanged and ${what}`,
        };
    }
    const blocked = reviewBlocks(review) || !checks.every((c) => c.ok);
    const polish =
      !blocked &&
      !polished &&
      reviewOpen(review).length > 0 &&
      round < repairRounds;
    if (!stop && blocked && round >= repairRounds) {
      const failed = checks.filter((c) => !c.ok).map((c) => `check ${c.id}`);
      const open = review.findings.filter(blockingFinding);
      stop = {
        id: `round-${round}`,
        round,
        kind: "limit",
        reason: `The repair rounds are spent and the review still blocks: ${[...open.map(summary), ...failed.map((c) => `${c} failed`)].join("; ")}`,
        findings: open,
        error: `Review/check repair limit exhausted: ${key}`,
      };
    }
    // What the next repair is handed: an amendment the user sends back to
    // repair is fixed locally, and findings the user declined are not its.
    let repairable = review;
    let skipRepair = false;
    if (stop) {
      const ruling = await rule(stop);
      if (ruling.kind === "commit") {
        event(directory, "review-accepted", {
          key,
          tree: snapshot.tree,
          bytes: snapshot.bytes,
          checks,
          message,
        });
        return commitReviewed(
          runtime,
          key,
          cwd,
          parent,
          snapshot.tree,
          snapshot.bytes,
          message,
        );
      }
      const declined = new Set(userDeclines.map((d) => d.finding));
      const escalatedIds = new Set(
        stop.kind === "amendment" ? stop.findings.map((f) => f.id) : [],
      );
      repairable = {
        findings: review.findings
          .filter((f) => !declined.has(f.id))
          .map((f) =>
            escalatedIds.has(f.id)
              ? { ...f, fixLocation: "local-code" as const }
              : f,
          ),
      };
      // A decline that leaves nothing to repair goes straight to the next
      // review, which weighs it over the same tree.
      skipRepair =
        ruling.kind === "decline" &&
        checks.every((c) => c.ok) &&
        !repairable.findings.some(blockingFinding) &&
        reviewOpen(repairable).length === 0;
    } else if (!blocked && !polish) {
      event(directory, "review-accepted", {
        key,
        tree: snapshot.tree,
        bytes: snapshot.bytes,
        checks,
        message,
      });
      return commitReviewed(
        runtime,
        key,
        cwd,
        parent,
        snapshot.tree,
        snapshot.bytes,
        message,
      );
    }
    polished ||= polish;
    previous = review;
    prior = snapshot;
    if (skipRepair) {
      declines = mergeDeclines(declines, userDeclines);
      continue;
    }
    if (!runtime.stageFinished(`${key}/repair/round-${round + 1}`))
      await runtime.setup(cwd, `${key}-repair-${round}`);
    const repair = (await runtime.stage(
      "repair",
      `${key}/repair/round-${round + 1}`,
      cwd,
      {
        spec,
        item,
        plan,
        parent,
        review: repairable,
        commands: commands.map(agentCheck),
        checks,
      } satisfies RepairContext,
      policy?.repairSchema ?? repairSchema,
      { compose: repairPrompt, mutating: true },
    )) as Static<typeof repairSchema>;
    policy?.repaired?.(repair, round + 1);
    if (repair.blockers.length) {
      const ruling = await rule({
        id: `repair-${round + 1}`,
        round: round + 1,
        kind: "amendment",
        reason: `The repair reported blockers: ${repair.blockers.join("; ")}`,
        findings: [],
        error: `Contract amendment required: ${repair.blockers.join("; ")}`,
      });
      if (ruling.kind === "commit") return commitAsIs(repair.message);
    }
    message = repair.message;
    declines = mergeDeclines(
      repair.declines.filter((d) =>
        review.findings.some((f) => f.id === d.finding),
      ),
      userDeclines,
    );
  }
  throw new Error("Unreachable review state");
}

export async function verifyReceipt(
  runtime: Runtime,
  delivery: Delivery,
): Promise<void> {
  const { receipt } = delivery;
  if (!/^[A-Za-z0-9-]+$/.test(receipt.operationId))
    throw new Error("Invalid operation identity");
  const record = fileIntegrationStore(
    path.join(
      runtime.manifest.directory,
      "integration",
      `${receipt.operationId}.jsonl`,
    ),
  ).read() as IntegrationRecord | undefined;
  if (
    record?.phase !== "published" ||
    digest(record.receipt) !== digest(receipt)
  )
    throw new Error("Delivery lacks an authoritative publication receipt");
  const identities = integrationChecks(runtime).map(
    ({ id, version, input }) => ({ id, version, input }),
  );
  if (
    digest(
      receipt.checks.map(({ id, version, input }) => ({ id, version, input })),
    ) !== digest(identities)
  )
    throw new Error("Publication check identities changed");
  if (
    receipt.repository !== runtime.manifest.repository ||
    receipt.targetRef !== runtime.manifest.targetRef ||
    receipt.source !== delivery.source ||
    receipt.checks.length !== runtime.manifest.options.checks.length ||
    receipt.checks.some((c) => !c.result.ok)
  )
    throw new Error("Invalid integration delivery evidence");
  await runtime.git.run([
    "merge-base",
    "--is-ancestor",
    receipt.acceptedCommit,
    runtime.manifest.targetRef,
  ]);
  await runtime.git.run([
    "merge-base",
    "--is-ancestor",
    delivery.source,
    receipt.acceptedCommit,
  ]);
}

export async function publish(
  runtime: Runtime,
  key: string,
  source: string,
  spec: Spec,
  plans: unknown,
): Promise<Delivery> {
  let current = source;
  for (
    let attempt = 0;
    attempt < runtime.manifest.options.publicationAttempts;
    attempt++
  ) {
    // An objective's runs share its slug: the run's label keeps each
    // run's operations, and their candidates, apart.
    const scope = runtime.manifest.objective
      ? `${runtime.manifest.options.slug}-${runtime.manifest.objective.run}`
      : runtime.manifest.options.slug;
    const operationId = `${scope}-${key}-${attempt}`;
    const store = fileIntegrationStore(
      path.join(
        runtime.manifest.directory,
        "integration",
        `${operationId}.jsonl`,
      ),
    );
    // Reusing an operation uses the immutable source recorded before its effects.
    const saved = store.read() as { source: string } | undefined;
    if (saved) current = saved.source;
    event(runtime.manifest.directory, "integration", {
      key,
      operationId,
      source: current,
    });
    const resultFile = path.join(
      runtime.manifest.directory,
      "integration",
      `${operationId}-result.json`,
    );
    // A retained conflict belongs to its old candidate forever. Resume the separate
    // repair operation rather than trying to prepare the interrupted candidate again.
    const retainedConflict = fs.existsSync(resultFile)
      ? readJson(
          resultFile,
          Type.Object(
            { status: Type.String() },
            { additionalProperties: true },
          ),
        )
      : undefined;
    const result =
      retainedConflict?.status === "conflict"
        ? readJson(
            resultFile,
            Type.Object({
              status: Type.Literal("conflict"),
              conflicts: Type.Array(Type.String()),
              candidatePath: Type.String(),
            }),
          )
        : await ownedIntegration(runtime, {
            operationId,
            cwd: runtime.manifest.repository,
            candidateRoot: runtime.manifest.root,
            source: current,
            targetRef: runtime.manifest.targetRef,
            targetAccess: "exclusive-unoccupied",
            checks: integrationChecks(runtime),
            store,
            signal: runtime.wf.signal,
            provision: (candidate) =>
              runtime.provision(
                `integration/${operationId}`,
                candidate,
                "integrate",
              ),
          });
    if (result.status === "integrated") {
      const delivery = { item: key, source: current, receipt: result.receipt };
      await verifyReceipt(runtime, delivery);
      event(runtime.manifest.directory, "delivered", delivery);
      if (!result.cleanup.ok)
        event(runtime.manifest.directory, "cleanup-error", {
          operationId,
          error: result.cleanup.error,
        });
      return delivery;
    }
    writeJson(
      path.join(
        runtime.manifest.directory,
        "integration",
        `${operationId}-result.json`,
      ),
      result,
    );
    if (result.status === "stale-target") continue;
    if (result.status === "manual-recovery")
      throw new ManualRecovery(result.reason);
    if (
      result.status !== "conflict" ||
      attempt + 1 >= runtime.manifest.options.publicationAttempts
    )
      throw new Error(
        `Integration ${result.status}: ${JSON.stringify(result)}`,
      );
    const repairKey = `${key}-conflict-${attempt}`;
    const target = await runtime.captureTip(`${repairKey}/tip`);
    const cwd = await runtime.snapshot(
      repairKey,
      target,
      runtime.branch(repairKey),
    );
    await runtime.wf.step(
      {
        id: `${repairKey}/merge`,
        version: VERSION,
        input: Type.Unknown(),
        output: Type.Boolean(),
        metadata: Type.Unknown(),
        recovery: {
          kind: "reconcile",
          reconcile: async (_p, _i, previous) => {
            const mergeHead = await runtime.git
              .run(["rev-parse", "MERGE_HEAD"], cwd)
              .catch(() => "");
            if (mergeHead === current || previous.status === "completed")
              return { action: "completed", value: true };
            return {
              action: "manual",
              reason: `Interrupted conflict preparation at ${cwd}`,
            };
          },
        },
      },
      { cwd, current, target },
      async (p) => {
        p.intent({ cwd, current, target });
        // Conflicts are what this step prepares; any other failure throws.
        await runtime.git.startMerge(cwd, current);
        return true;
      },
    );
    if (!runtime.stageFinished(`${repairKey}/repair`))
      await runtime.setup(cwd, repairKey);
    const repairItem: Item = {
      id: repairKey,
      title: "Resolve integration conflict",
      dependencies: [],
      files: spec.items.flatMap((i) => i.files),
      requirements: spec.requirements.map((r) => r.id),
      acceptance: runtime.manifest.options.checks,
      integrationChecks: runtime.manifest.options.checks.map((c) => c.id),
    };
    const change = await runtime.stage(
      "repair",
      `${repairKey}/repair`,
      cwd,
      {
        spec,
        plan: plans,
        item: repairItem,
        conflict: { source: current, target, files: result.conflicts },
      } satisfies RepairContext,
      repairSchema,
      { compose: repairPrompt, mutating: true },
    );
    current = await reviewAndCommit(
      runtime,
      repairKey,
      cwd,
      target,
      spec,
      repairItem,
      plans,
      change,
    );
  }
  throw new Error(`Publication attempt limit exhausted: ${key}`);
}

/**
 * Builds `item` from the plan its readiness wave made, in the worktree that
 * wave planned it in: implement, review and commit, then publish. The wave
 * planned it against the integrated tip it builds on, after its
 * dependencies were delivered, so the plan needs no second look here.
 */
export async function executeItem(
  runtime: Runtime,
  item: Item,
  spec: Spec,
  planned: PlannedItem,
  queue: PublicationQueue,
): Promise<Delivery> {
  const recorded = events(runtime.manifest.directory).findLast(
    (e) => e.type === "delivered" && (e.data as Delivery).item === item.id,
  )?.data as Delivery | undefined;
  if (recorded) {
    await verifyReceipt(runtime, recorded);
    return recorded;
  }
  const { tip, cwd } = planned;
  const accepted = events(runtime.manifest.directory).some(
    (e) =>
      e.type === "review-accepted" &&
      (e.data as { key?: string }).key === item.id,
  );
  if (!accepted && !runtime.stageFinished(`${item.id}/implement`))
    await runtime.setup(cwd, item.id);
  // Reconciliation objections that survived the replan ride on the plan into
  // implement and review, whose bounded fix loop decides against real code.
  const { plan, objections } = planned.plan;
  const carried = objections?.length ? { ...plan, objections } : plan;
  const change = await runtime.stage(
    "implement",
    `${item.id}/implement`,
    cwd,
    { spec, item, plan: carried, tip },
    changeSchema,
    { brief: false, mutating: true },
  );
  const commit = await reviewAndCommit(
    runtime,
    item.id,
    cwd,
    tip,
    spec,
    item,
    carried,
    change,
  );
  // A conflict repair reads the plans of the item's wave: the items planned
  // and built alongside it.
  const delivery = await queue.run(() =>
    publish(runtime, item.id, commit, spec, planned.wave),
  );
  // Publication evidence is durable before cleanup, and cleanup never revokes success.
  try {
    await runtime.git.removeWorktree(cwd);
    await runtime.refreshLayout();
  } catch (error) {
    event(runtime.manifest.directory, "cleanup-error", {
      cwd,
      error: String(error),
    });
  }
  return delivery;
}
