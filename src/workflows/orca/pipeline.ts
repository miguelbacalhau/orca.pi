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
  type AcceptedCheck,
  acceptedCheckSchema,
  type Command,
  changeSchema,
  type Decline,
  declineSchema,
  type Finding,
  fixLocation,
  type Item,
  phaseReview,
  type Review,
  recordedReviewSchema,
  repairSchema,
  repeatedFindings,
  reviewBlocks,
  reviewEscalations,
  reviewOpen,
  reviewSchema,
  type Spec,
  unsettledReview,
  VERSION,
  validate,
} from "./contracts.ts";
import type { PlannedItem } from "./planning.ts";
import {
  agentCheck,
  type CheckResult,
  phaseRepairPrompt,
  phaseReviewPrompt,
  type RepairContext,
  type ReviewContext,
  repairPrompt,
  reviewPrompt,
  type SettledFinding,
  type StageAnswer,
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
      environment: runtime.manifest.options.environmentPolicy,
    },
    async run(ctx) {
      // A check leaves the tree clean itself (`.orca/checks.json` proves it
      // so); integrate() additionally verifies HEAD, index, tracked bytes
      // and untracked files.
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
  // Every change is in contract by now, so stage them all. Naming the paths
  // would fail on a deletion staged by an earlier round: the path is then in
  // neither the index nor the work tree, and `git add` refuses it.
  if (changed.length || untracked.length)
    await git.run(["add", "--all", "--", ":/"], cwd);
  return {
    tree: await git.run(["write-tree"], cwd),
    bytes: await git.trackedDigest(cwd),
  };
}

/**
 * Why a loop phase's commit did not stand, with HEAD back at the parent and
 * every change kept:
 * - `hook`: `git commit` exited non-zero, a hook's refusal as a rule;
 *   `detail` is its output;
 * - `changed`: the tree was no longer the reviewed one, before the commit or
 *   in it (a hook that rewrote files), and a commit already made was undone
 *   with a soft reset; `detail` is what differs from the reviewed tree;
 * - `empty`: the tree is the parent's own, so there is nothing to commit. A
 *   phase's commit is never its base.
 */
const refusalSchema = Type.Object({
  refused: Type.Union([
    Type.Literal("hook"),
    Type.Literal("changed"),
    Type.Literal("empty"),
  ]),
  detail: Type.String(),
});
type Refusal = Static<typeof refusalSchema>;
/** The end of a refused commit's output: as much as a repair is shown. */
const clipped = (text: string, limit = 8000): string =>
  text.length > limit ? `…${text.slice(text.length - limit)}` : text;

/**
 * Commits exactly the reviewed tree. A run's commit (`attempt` undefined)
 * stands or throws. A loop phase's `attempt`-th commit instead returns a
 * `Refusal` where a hook refused it, the tree is not the reviewed one, or
 * the tree is the parent's (an empty commit, which only a run makes), so the
 * review loop can repair and review again; each attempt after the first is
 * a step of its own, and a resume may always try again.
 */
async function commitReviewed(
  runtime: Runtime,
  key: string,
  cwd: string,
  parent: string,
  tree: string,
  bytes: string,
  message: string,
  attempt?: number,
): Promise<string | Refusal> {
  const git = runtime.git;
  const lenient = attempt !== undefined;
  const changed = async (): Promise<Refusal> => ({
    refused: "changed",
    detail: clipped(
      [
        await git.run(["diff", "--stat", "--no-color", tree], cwd),
        await git.run(["ls-files", "--others", "--exclude-standard"], cwd),
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  });
  /** Whether the commit at HEAD is not the reviewed tree, or left changes behind. */
  const differs = async (actual: string): Promise<boolean> =>
    (await git.tree(actual)) !== tree || !(await git.clean(cwd));
  /** Takes back a commit that is not the reviewed tree; its changes stay staged. */
  const undo = async (): Promise<Refusal> => {
    await git.run(["reset", "--soft", parent], cwd);
    return changed();
  };
  return runtime.wf.step(
    {
      id: attempt ? `${key}/commit/retry-${attempt}` : `${key}/commit`,
      version: VERSION,
      input: Type.Unknown(),
      output: lenient
        ? Type.Union([Type.String(), refusalSchema])
        : Type.String(),
      metadata: Type.Unknown(),
      maxAttempts: lenient ? Number.MAX_SAFE_INTEGER : 2,
      recovery: {
        kind: "reconcile",
        reconcile: async (_p, _input, previous) => {
          if (
            previous.status === "completed" &&
            typeof previous.output !== "string"
          )
            return {
              action: "completed",
              value: validate(refusalSchema, previous.output, "commit refusal"),
            };
          const actual = await git.run(["rev-parse", "HEAD"], cwd);
          if (actual === parent) return { action: "restart" };
          const firstParent = await git.run(["rev-parse", `${actual}^`]);
          if (firstParent !== parent || (await differs(actual))) {
            // An interrupted loop commit a hook changed is undone like a
            // finished one; this also frees a phase an earlier version left
            // for manual recovery.
            if (
              lenient &&
              firstParent === parent &&
              previous.status !== "completed"
            )
              return { action: "completed", value: await undo() };
            return {
              action: "manual",
              reason: `Commit content/parent changed at ${cwd}`,
            };
          }
          if (previous.status === "completed" && actual !== previous.output)
            return { action: "manual", reason: "Committed branch moved" };
          return { action: "completed", value: actual };
        },
      },
    },
    { cwd, parent, tree, bytes, message },
    async (p) => {
      if ((await git.run(["rev-parse", "HEAD"], cwd)) !== parent)
        throw new Error("Reviewed content changed before commit");
      if (
        (await git.run(["write-tree"], cwd)) !== tree ||
        (await git.trackedDigest(cwd)) !== bytes
      ) {
        if (lenient) return changed();
        throw new Error("Reviewed content changed before commit");
      }
      if (lenient && tree === (await git.tree(parent)))
        return {
          refused: "empty" as const,
          detail: `The tree is that of ${parent}: the phase changed nothing.`,
        };
      p.intent({ cwd, parent, tree, message });
      try {
        await git.run(
          ["commit", ...(lenient ? [] : ["--allow-empty"]), "-m", message],
          cwd,
        );
      } catch (error) {
        // A refused commit leaves HEAD where it was; anything else is not
        // a hook's verdict.
        if (
          !lenient ||
          p.signal.aborted ||
          (await git.run(["rev-parse", "HEAD"], cwd)) !== parent
        )
          throw error;
        return {
          refused: "hook" as const,
          detail: clipped(
            error instanceof Error ? error.message : String(error),
          ),
        };
      }
      const actual = await git.run(["rev-parse", "HEAD"], cwd);
      const firstParent = await git.run(["rev-parse", `${actual}^`]);
      if (firstParent !== parent || (await differs(actual))) {
        if (lenient && firstParent === parent) return undo();
        throw new ManualRecovery(
          "Commit hooks changed reviewed content; retained for inspection",
        );
      }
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
  // A round no reviewer was asked for: it follows a loop phase's minor pass.
  unreviewed: Type.Optional(Type.Boolean()),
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
 * - `limit`: the repair rounds are spent and the review still blocks;
 * - `stall`: a loop phase's review rounds stopped converging (`why`), under
 *   the stall rule that replaces the three above (`ReviewPolicy.stall`);
 * - `commit`: a loop phase's commit was refused a second time (`hook-<n>`
 *   a hook's refusal, `commit-<n>` a tree that was not the reviewed one or
 *   held no change), or the repair of a hook's refusal reported blockers
 *   (`hook-repair-<n>`, where repairs still report them). The controller never bypasses a hook, so no ruling
 *   commits here;
 * - `empty`: a loop phase's tree is its parent's where a round would stop
 *   (a repair left it so, or the repair rounds are spent). There is nothing
 *   to commit and nothing to decline: the ruling continues or blocks;
 * - `decline`: a loop phase's repair declined a critical or high finding
 *   (`decline-<n>-<finding>`, asked after repair `<n>` and before review
 *   `<n>`). A repair never settles one: the ruling declines it, which
 *   settles it, sends it back to be fixed (`fix`), or blocks.
 */
export interface StopPoint {
  /** Unique within the item: `implement`, `round-<n>`, `repair-<n>`, a refused commit's, and a repair's decline's. */
  id: string;
  round: number;
  kind:
    | "amendment"
    | "dispute"
    | "check"
    | "limit"
    | "stall"
    | "commit"
    | "empty"
    | "decline";
  reason: string;
  /** The blocking findings it names: what a ruling can decline. */
  findings: Finding[];
  /** A `decline` stop's: the repair's decline of its one finding. */
  declined?: Decline;
  /** A `stall` stop's: the rule that fired. */
  why?: "reappeared" | "grew" | "cap";
}
/**
 * The review of a loop phase from which every one that still blocks asks
 * the user, counted from 1: there is no hard cap, and each ruling continues
 * one round.
 */
export const STALL_CAP = 5;
/**
 * The user's ruling at a stop point: one more repair round, declining
 * findings (which settles them: they never gate again, never reach a repair,
 * and the next reviews are told they are closed), accepting failing checks
 * (which stop gating; the round commits if nothing else blocks it, and is
 * repaired otherwise), committing the tree as it stands, or, where a repair
 * declined a blocking finding, sending it back to be fixed with the user's
 * reason (a repair is told it, and cannot decline that finding again).
 * Blocking is the policy's: its `rule` throws instead.
 */
export type Ruling =
  | { kind: "continue" }
  | { kind: "decline"; declines: Decline[] }
  | { kind: "fix"; fixes: Decline[] }
  | { kind: "accept"; accepted: AcceptedCheck[] }
  | { kind: "commit" };
/** How a caller other than the run settles the review loop's stop points. */
export interface ReviewPolicy {
  /**
   * Rules on a stop point; throws to end the item another way. `failing`
   * are the round's failed checks nothing accepts yet: what an `accept`
   * ruling may name. It is not part of the stop, whose journaled shape a
   * resumed ruling replays against.
   */
  rule(stop: StopPoint, failing: readonly CheckResult[]): Promise<Ruling>;
  /**
   * The checks accepted outside this item's own rulings: the objective's
   * baseline. An entry one of this item's rulings recorded counts from the
   * round after that ruling, as the journal says, not from here.
   */
  accepted?(): AcceptedCheck[];
  /** Stage every change of the checkout, not only the item's files. */
  unowned?: boolean;
  /**
   * Brake the rounds with the stall rule instead of `repairRounds`, and end
   * them on a minor pass no review follows (see `reviewAndCommit`).
   */
  stall?: boolean;
  /**
   * The repair stage's output schema: `repairSchema`'s fields and more. One
   * with a status in place of `blockers` goes with `settle`.
   */
  repairSchema?: TSchema;
  /** Sees each repair's output once it is journaled (replays included). */
  repaired?(output: RepairOutput, round: number): void;
  /**
   * Settles a stage's answer whose status is not `done`: the user's answers
   * to its questions, which the stage's next turn is given, or undefined
   * when it is done. Throws to end the item another way: a phase judged
   * unbuildable, or a question left for later. With it, repairs are told
   * how to reach the user.
   */
  settle?(
    at: StageQuestion,
    output: StageOutput,
  ): Promise<StageAnswer[] | undefined>;
}
/** Where a stage's answer is settled: unique within the item. */
export interface StageQuestion {
  /** `implement`, `repair-<n>` and the like, then `-answer-<turn>` for a later turn's. */
  site: string;
  round: number;
  stage: "implement" | "repair";
}
/** What settling reads of an implement or repair answer. */
export interface StageOutput {
  summary: string;
  /** Absent where the stage reports `blockers` instead: a run's, always done. */
  status?: "done" | "needs_input" | "infeasible";
  questions?: string[];
}
/** A change as the review loop reads it: a run's, or a loop's with a status. */
export type ChangeOutput = Omit<Static<typeof changeSchema>, "blockers"> &
  StageOutput & { blockers?: string[] };
/** A repair's answer, likewise. */
export type RepairOutput = ChangeOutput & { declines: Decline[] };
const answeredEventSchema = Type.Object({
  key: Type.String(),
  site: Type.String(),
  round: Type.Integer(),
  stage: Type.String(),
  answers: Type.Array(
    Type.Object({ question: Type.String(), answer: Type.String() }),
  ),
});
/** What the user answered `key`'s stages, in the order they asked. */
function answered(
  directory: string,
  key: string,
): Static<typeof answeredEventSchema>[] {
  return events(directory)
    .filter(
      (e) => e.type === "answered" && (e.data as { key?: string }).key === key,
    )
    .map((e) => validate(answeredEventSchema, e.data, "answers"));
}
/**
 * A stage's answer once nothing in it waits on the user: `first`, or the
 * answer of the last turn `again` ran. Each turn that asks runs once more
 * (`again`, counted from 1) with every answer so far and what the asking
 * turn said it had done, over the work tree as that turn left it.
 */
export async function settleStage<O extends StageOutput>(
  policy: Pick<ReviewPolicy, "settle"> | undefined,
  directory: string,
  key: string,
  at: StageQuestion,
  first: O,
  again: (
    turn: number,
    asked: { answers: StageAnswer[]; progress: string },
  ) => Promise<O>,
): Promise<O> {
  const answers: StageAnswer[] = [];
  let output = first;
  for (let turn = 1; policy?.settle; turn++) {
    const asked =
      turn === 1 ? at : { ...at, site: `${at.site}-answer-${turn - 1}` };
    const more = await policy.settle(asked, output);
    if (!more) break;
    // Journaled once, for the prompts of every stage that follows.
    if (!answered(directory, key).some((a) => a.site === asked.site))
      event(directory, "answered", { key, ...asked, answers: more });
    answers.push(...more);
    output = await again(turn, {
      answers: [...answers],
      progress: output.summary,
    });
  }
  return output;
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
  /** The findings sent back to repair, each with the user's reason. */
  fixes: Type.Optional(Type.Array(declineSchema)),
  accepted: Type.Optional(Type.Array(acceptedCheckSchema)),
});
type RuledEvent = Static<typeof rulingEventSchema>;
/** A loop phase's refused commit, as journaled: `attempt` counts from 0. */
const refusedEventSchema = Type.Object({
  key: Type.String(),
  attempt: Type.Integer({ minimum: 0 }),
  /** Where the commit was asked for: a stop point's id, or `round-<n>`. */
  site: Type.String(),
  kind: refusalSchema.properties.refused,
  detail: Type.String(),
});
type RefusedCommit = Static<typeof refusedEventSchema>;
/** What a commit is made of: the reviewed tree, and what its review ran. */
interface Reviewed {
  tree: string;
  bytes: string;
  message: string;
  checks?: unknown;
}
/** `declines` with `added` merged in, a later reason replacing an earlier one. */
function mergeDeclines(
  declines: readonly Decline[],
  added: readonly Decline[],
): Decline[] {
  const ids = new Set(added.map((d) => d.finding));
  return [...declines.filter((d) => !ids.has(d.finding)), ...added];
}
/**
 * What a loop phase's review holds when the phase changed nothing: one
 * critical finding, the same in every round, so that it repeats over an
 * unchanged tree.
 */
export const emptyChange: Finding = {
  id: "empty-change",
  severity: "critical",
  location: "(no file)",
  rationale:
    "The loop produced no reviewable change: the tree is the phase's base, with nothing staged and nothing untracked. An empty change is never a clean pass.",
  disposition: "open",
  evidence:
    "The staged tree equals the parent commit's tree. Make the change the phase asks for; if the code already does it, say so in a decline of this finding, and the user decides what becomes of the phase.",
  fixLocation: "local-code",
};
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
 *
 * With a `policy` that says `stall`, the rounds have no cap and the brakes
 * are these instead of `dispute`, `check` over an unchanged tree and `limit`.
 * A review from the second on that still blocks is a `stall` stop when
 * - a blocking finding is one an earlier review raised and no repair
 *   declined (`reappeared`): its repair was handed it and it is back. A
 *   finding's ID is its identity across the rounds, so IDs are what match;
 * - it blocks on more findings than the review before, which blocked too
 *   (`grew`), both counted without what the user has settled since;
 * - it is the fifth review or a later one (`cap`, `STALL_CAP`).
 * The first that holds names the stop; otherwise the round is repaired and
 * reviewed again. "Continue" is one round: the next asks again if it stalls.
 * A round whose checks fail after a repair that already had failing checks
 * to fix is a `check` stop, whatever the tree: the failure is not going
 * away. Medium and low findings ride along with the blocking ones; a review
 * that does not block and leaves some open earns the one minor pass, a
 * repair no review follows: the controller checks its result and commits
 * it, repairing failed checks (still unreviewed) until they pass or the
 * user rules. A commit a hook refuses there is reviewed again.
 *
 * With a `policy`, a failing check gates only until it is accepted: by the
 * policy (`accepted`, an objective's baseline) or by an `accept` ruling at a
 * stop point, which the round's failing checks are offered to. An accepted
 * check is never repaired, and the reviews are told what was accepted.
 *
 * With a `policy`, a commit that does not stand goes back into the rounds
 * rather than ending the item. A hook's refusal reaches a repair as a failed
 * check with its output, and a fresh review follows before the next commit;
 * a tree that is not the reviewed one (a hook that rewrote files and let the
 * commit through, which is undone with its changes kept) is checked and
 * reviewed again as it stands, so a hook that only reformats converges on
 * the next commit. A second refusal is a `commit` stop point. Without a
 * policy the commit stands or throws, as a run's always did.
 *
 * With a `policy`, a tree that is the parent's own never passes review and
 * never commits. No reviewer is asked: the controller records the one
 * critical finding itself (`emptyChange`), since what an empty subject
 * earns is a fixed rule, not a judgment. The repair gets it like any other;
 * where the round would stop it is an `empty` stop point, which no ruling
 * declines or commits past. A run's item still commits an empty tree.
 *
 * With a `policy`, a repair's decline of a critical or high finding is a
 * dispute, never the next review's to weigh: each is a `decline` stop point,
 * ruled right after the repair and before the next review. Declined by the
 * user, the finding is settled like any other the user declined; sent back,
 * it goes to a repair of its own with the user's reason before that review,
 * and no repair's decline of it counts again. Medium and low declines, and
 * the decline of `emptyChange` (which the `empty` stop point reports), are
 * handed to the next review as before. Every phase repair is told what the
 * user settled and what the user sent back.
 *
 * With a `policy` that settles answers (`settle`), a repair whose status is
 * not `done` is the policy's: it throws to end the item (a phase judged
 * unbuildable), or returns the user's answers to the repair's questions, and
 * that repair runs again with them as a step of its own, over the tree as it
 * stands. The answers are journaled (`answered`), and every review and repair
 * of the item after them is told them. Such a repair reports no blockers,
 * so none of the stops for them is reached.
 */
export async function reviewAndCommit(
  runtime: Runtime,
  key: string,
  cwd: string,
  parent: string,
  spec: Spec,
  item: Item,
  plan: unknown,
  change: ChangeOutput,
  policy?: ReviewPolicy,
): Promise<string> {
  const directory = runtime.manifest.directory;
  const repairRounds = runtime.manifest.options.repairRounds;
  const owned = policy?.unowned ? undefined : item.files;
  // The rulings already made. The findings the user declined in them are
  // settled: they are carried into every review as closed and never judged.
  const ruled = events(directory)
    .filter(
      (e) => e.type === "ruling" && (e.data as { key?: string }).key === key,
    )
    .map((e) => validate(rulingEventSchema, e.data, "ruling"));
  // A ruling on a repair's decline is made after repair `n` and before
  // review `n`, and carries round `n`: it precedes that review, and follows
  // the repair, whose handed findings a resume must rebuild without it.
  const beforeReview = (round: number) => (r: RuledEvent) =>
    r.round < round || (r.round === round && r.kind === "decline");
  const beforeRepair = (round: number) => (r: RuledEvent) => r.round < round;
  /** The user's declines, or those of the rulings `when` selects. */
  const userDeclines = (when: (r: RuledEvent) => boolean = () => true) =>
    ruled
      .filter(when)
      .reduce<Decline[]>((all, r) => mergeDeclines(all, r.declines ?? []), []);
  /**
   * The findings the user sent back to repair, each with the user's reason,
   * without those the user declined since.
   */
  const userOrders = (when: (r: RuledEvent) => boolean = () => true) => {
    const closed = new Set(userDeclines().map((d) => d.finding));
    return ruled
      .filter(when)
      .reduce<Decline[]>((all, r) => mergeDeclines(all, r.fixes ?? []), [])
      .filter((d) => !closed.has(d.finding));
  };
  // `review` as its round judged it, without what the user had settled. An
  // unowned item is an objective phase: its prompts say so, and its reviews
  // are judged as `phaseReview` says.
  const judgeWithout = (review: Review, settled: readonly Decline[]) => {
    const open = unsettledReview(review, settled);
    return policy?.unowned ? phaseReview(open) : open;
  };
  const judge = (review: Review, round: number): Review =>
    judgeWithout(review, userDeclines(beforeReview(round)));
  const stall = policy?.stall === true;
  // Under the stall rule: the next round follows the minor pass, or the
  // repair of an unreviewed round's checks, and no reviewer is asked for it.
  let unreviewed = false;
  /**
   * The red checks that do not gate `round`, by check id: the policy's, and
   * those this item's rulings accepted before it. A ruling's own acceptance
   * is in force from the next round, so a resumed round judges as it did.
   */
  const acceptedAt = (round: number): Map<string, AcceptedCheck> => {
    const own = new Set(
      ruled.flatMap((r) => (r.accepted ?? []).map((a) => a.entry)),
    );
    const all = new Map<string, AcceptedCheck>();
    for (const a of policy?.accepted?.() ?? [])
      if (!a.entry || !own.has(a.entry)) all.set(a.check, a);
    for (const r of ruled)
      if (r.round < round)
        for (const a of r.accepted ?? []) all.set(a.check, a);
    return all;
  };
  let previous: Review = { findings: [] };
  let declines: Decline[] = [];
  let message = change.message;
  // Every tree a commit was asked for, and the commits a policy saw refused.
  const accepted = events(directory)
    .filter(
      (e) =>
        e.type === "review-accepted" &&
        (e.data as { key?: string }).key === key,
    )
    .map((e) => e.data as Reviewed);
  const refusals: RefusedCommit[] = events(directory)
    .filter(
      (e) =>
        e.type === "commit-refused" && (e.data as { key?: string }).key === key,
    )
    .map((e) => validate(refusedEventSchema, e.data, "refused commit"));
  // A commit intent is recoverable without rerunning checks/reviews over a new diff.
  const committed = accepted.at(-1);
  if (committed && accepted.length > refusals.length) {
    const outcome = await commitReviewed(
      runtime,
      key,
      cwd,
      parent,
      committed.tree,
      committed.bytes,
      committed.message,
      policy ? refusals.length : undefined,
    );
    // A refusal is journaled where the rounds below ask for this commit again.
    if (typeof outcome === "string") return outcome;
  }
  const rule = async (
    stop: StopPoint & { error: string },
    failing: readonly CheckResult[] = [],
  ): Promise<Ruling> => {
    const { error, ...point } = stop;
    if (!policy) throw new ItemStopped(error, point);
    const ruling = await policy.rule(point, failing);
    if (!ruled.some((r) => r.stop === stop.id)) {
      const data = {
        key,
        stop: stop.id,
        round: stop.round,
        kind: stop.kind,
        ruling: ruling.kind,
        ...(ruling.kind === "decline" ? { declines: ruling.declines } : {}),
        ...(ruling.kind === "fix" ? { fixes: ruling.fixes } : {}),
        ...(ruling.kind === "accept" ? { accepted: ruling.accepted } : {}),
      };
      event(directory, "ruling", data);
      ruled.push(data);
    }
    return ruling;
  };
  /**
   * Commits what `reviewed` names, asked for at `site`: the commit, or under
   * a policy the refusal that sends the item back into the rounds. A resume
   * asks again at the same site and gets the journaled answer.
   */
  const commit = async (
    site: string,
    reviewed: () => Promise<Reviewed> | Reviewed,
  ): Promise<string | RefusedCommit> => {
    const known = refusals.find((r) => r.site === site);
    const attempt = known?.attempt ?? refusals.length;
    let asked = accepted[attempt];
    if (!asked) {
      asked = await reviewed();
      event(directory, "review-accepted", { key, ...asked });
      accepted.push(asked);
    }
    const outcome = await commitReviewed(
      runtime,
      key,
      cwd,
      parent,
      asked.tree,
      asked.bytes,
      asked.message,
      policy ? attempt : undefined,
    );
    if (typeof outcome === "string") return outcome;
    if (known) return known;
    const refusal: RefusedCommit = {
      key,
      attempt,
      site,
      kind: outcome.refused,
      detail: outcome.detail,
    };
    event(directory, "commit-refused", refusal);
    refusals.push(refusal);
    return refusal;
  };
  /** Commits the tree as it stands, staged now: a ruling's "commit anyway". */
  const commitAsIs = (site: string, text: string) =>
    commit(site, async () => ({
      ...(await stageOwned(runtime, cwd, owned)),
      message: text,
    }));
  const reviews: SavedReview[] = events(directory)
    .filter(
      (e) => e.type === "review" && (e.data as { key?: string }).key === key,
    )
    .map((e) => validate(savedReviewSchema, e.data, "saved review"));
  // Every finding as a review last returned it, up to the user's decline:
  // what a settled one said.
  const raised = new Map<string, Finding>();
  const note = (findings: readonly Finding[], round: number) => {
    const closed = new Set(
      userDeclines(beforeReview(round)).map((d) => d.finding),
    );
    for (const f of findings) if (!closed.has(f.id)) raised.set(f.id, f);
  };
  for (const r of reviews) note(r.findings, r.round);
  /** What the user settled so far, each as a review last returned it. */
  const settledNow = (): SettledFinding[] =>
    userDeclines().map((decline) => ({
      decline,
      finding: raised.get(decline.finding),
    }));
  /** Every answer the user gave this item's stages so far. */
  const answersNow = (): StageAnswer[] =>
    answered(directory, key).flatMap((a) => a.answers);
  /**
   * A phase's repair request: what the user accepted, settled, sent back and
   * answered, and whether a review follows the repair.
   */
  const phaseRepair =
    (accepted: readonly AcceptedCheck[] = [], last = false) =>
    (context: RepairContext) =>
      phaseRepairPrompt(context, accepted, {
        settled: settledNow(),
        ordered: userOrders(),
        asks: policy?.settle !== undefined,
        answered: answersNow(),
        last,
      });
  /**
   * Runs a repair as step `step`, and under a policy that settles answers
   * runs it again for as long as it asks the user: each later turn is a
   * step of its own (`<step>/answer-<turn>`) that is given the answers.
   */
  const repairStage = async (
    step: string,
    site: string,
    round: number,
    context: RepairContext,
    compose: (context: RepairContext) => string,
  ): Promise<RepairOutput> => {
    const turn = async (id: string, input: RepairContext) => {
      const output = (await runtime.stage(
        "repair",
        id,
        cwd,
        input,
        policy?.repairSchema ?? repairSchema,
        { compose, mutating: true },
      )) as RepairOutput;
      policy?.repaired?.(output, round);
      return output;
    };
    return settleStage(
      policy,
      directory,
      key,
      { site, round, stage: "repair" },
      await turn(step, context),
      (n, asked) => turn(`${step}/answer-${n}`, { ...context, ...asked }),
    );
  };
  /**
   * Why the review of `round` stalled, under the stall rule: computed from
   * the journaled reviews and the rulings made before it alone, so that a
   * resumed round asks exactly what it asked.
   */
  const stalledAt = (
    round: number,
    judged: Review,
  ): { why: NonNullable<StopPoint["why"]>; reason: string } | undefined => {
    const gating = judged.findings.filter(blockingFinding);
    if (round < 1 || !gating.length) return undefined;
    const settled = userDeclines(beforeReview(round));
    const at = (n: number) => reviews.findLast((r) => r.round === n);
    // What the repairs before this review were handed and did not decline.
    const handed = new Set<string>();
    for (let n = 0; n < round; n++) {
      const declined = new Set(
        (at(n + 1)?.declines ?? []).map((d) => d.finding),
      );
      for (const f of judgeWithout({ findings: at(n)?.findings ?? [] }, settled)
        .findings)
        if (
          (blockingFinding(f) || f.disposition === "open") &&
          !declined.has(f.id)
        )
          handed.add(f.id);
    }
    const back = gating.filter((f) => handed.has(f.id));
    if (back.length)
      return {
        why: "reappeared",
        reason: `${back.length === 1 ? "A finding" : "Findings"} an earlier repair was handed ${back.length === 1 ? "is" : "are"} back: ${back.map((f) => f.id).join(", ")}`,
      };
    const before = { findings: at(round - 1)?.findings ?? [] };
    const was = judgeWithout(before, settled).findings.filter(
      blockingFinding,
    ).length;
    if (reviewBlocks(judge(before, round - 1)) && gating.length > was)
      return {
        why: "grew",
        reason: `The review blocks on more findings than the one before: ${gating.length}, up from ${was}`,
      };
    if (round + 1 >= STALL_CAP)
      return {
        why: "cap",
        reason: `This is review ${round + 1} of the phase: from review ${STALL_CAP} on, every one that still blocks asks`,
      };
    return undefined;
  };
  const commands = reviewChecks(item, runtime.manifest.options.checks);
  /**
   * Sends a refused commit back into the rounds: a second refusal is the
   * user's to rule on, and a hook's refusal is repaired with its output as a
   * failed check. The next round checks and reviews whatever tree results.
   */
  const refused = async (refusal: RefusedCommit, round: number) => {
    // Whatever becomes of the tree now is reviewed before the next commit.
    unreviewed = false;
    const count = refusal.attempt + 1;
    const hook = refusal.kind === "hook";
    const what = hook
      ? `git commit refused the reviewed tree: ${refusal.detail}`
      : refusal.kind === "empty"
        ? `there was nothing to commit: ${refusal.detail}`
        : `the tree was not the reviewed one, and a commit a hook rewrote was undone with its changes kept: ${refusal.detail}`;
    if (refusal.attempt > 0)
      await rule({
        id: `${hook ? "hook" : "commit"}-${count}`,
        round,
        kind: "commit",
        reason: `The commit was refused again: ${what}`,
        findings: [],
        error: `Commit of ${key} refused again: ${what}`,
      });
    if (!hook) return;
    const repair = await repairStage(
      `${key}/repair/commit-${count}`,
      `hook-repair-${count}`,
      round,
      {
        spec,
        item,
        plan,
        parent,
        review: { findings: [] },
        commands: commands.map(agentCheck),
        checks: [
          {
            id: "commit-hook",
            ok: false,
            detail: `git commit refused the reviewed tree. A commit hook's failure is fixed in the change, never bypassed.\n${refusal.detail}`,
          },
        ],
      },
      policy?.unowned ? phaseRepair() : repairPrompt,
    );
    message = repair.message;
    if (repair.blockers?.length)
      await rule({
        id: `hook-repair-${count}`,
        round,
        kind: "commit",
        reason: `The repair of the commit hook's failure reported blockers: ${repair.blockers.join("; ")}`,
        findings: [],
        error: `Contract amendment required: ${repair.blockers.join("; ")}`,
      });
  };
  if (change.blockers?.length) {
    const ruling = await rule({
      id: "implement",
      round: 0,
      kind: "amendment",
      reason: `The implementer reported blockers: ${change.blockers.join("; ")}`,
      findings: [],
      error: `Contract amendment required: ${change.blockers.join("; ")}`,
    });
    if (ruling.kind === "commit") {
      const outcome = await commitAsIs("implement", message);
      if (typeof outcome === "string") return outcome;
      await refused(outcome, 0);
    }
  }
  const saved = reviews.at(-1);
  // The round before the saved one, as the deadlock check compares against it.
  let prior: Pick<SavedReview, "tree" | "bytes" | "checks"> | undefined =
    saved && reviews.findLast((r) => r.round === saved.round - 1);
  if (saved) {
    previous = saved.previous;
    declines = saved.declines ?? [];
    message = saved.message;
    unreviewed = stall && saved.unreviewed === true;
  }
  // Open medium/low findings earn one repair round of their own; a fresh
  // reviewer keeps finding nits, so whatever survives it is only reported.
  // A phase's commit is never its base: its tree has to differ from this.
  const base = policy ? await runtime.git.tree(parent) : undefined;
  let polished = reviews.some(
    (r) =>
      r.round < (saved?.round ?? 0) &&
      !reviewBlocks(judge(r, r.round)) &&
      reviewOpen(judge(r, r.round)).length > 0 &&
      r.checks.every((c) => c.ok || acceptedAt(r.round + 1).has(c.id)),
  );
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
          return { ...(await stageOwned(runtime, cwd, owned)), checks };
        },
      ));
    const checks = snapshot.checks;
    const diff = recorded
      ? ""
      : await runtime.git.run(["diff", "--cached", "--no-color", parent], cwd);
    // The user's declines stay in the journaled context's `declines`, as
    // they always were; the prompt alone tells them apart, as settled.
    const settled = settledNow();
    // Likewise the red checks the user accepted: they gate nothing, and the
    // prompts say what was accepted.
    const waived = acceptedAt(round);
    const red = (over: ReadonlyMap<string, AcceptedCheck>) =>
      checks.filter((c) => !c.ok && !over.has(c.id));
    let failing = red(waived);
    // A phase that changed nothing has no subject to review: the finding is
    // the controller's, whatever an earlier journal recorded for the tree.
    const empty = snapshot.tree === base;
    // After the minor pass the controller's checks are the only gate.
    const skipped = stall && unreviewed && !empty;
    // The independent review reads adversarial content and needs no
    // credentials: it runs with this run's secret links stripped.
    const review: Review = empty
      ? { findings: [emptyChange] }
      : recorded
        ? { findings: recorded.findings }
        : skipped
          ? { findings: [] }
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
                {
                  compose: (context) =>
                    policy?.unowned
                      ? phaseReviewPrompt(
                          context,
                          settled,
                          [...waived.values()],
                          answersNow(),
                          stall ? [...raised.keys()] : [],
                        )
                      : reviewPrompt(context, "owned", settled),
                },
              ),
            );
    if (!recorded) {
      if (
        (await runtime.git.trackedDigest(cwd)) !== snapshot.bytes ||
        (await runtime.git.run(["write-tree"], cwd)) !== snapshot.tree
      )
        throw new Error("Reviewed content changed during review");
      const record = {
        key,
        round,
        tree: snapshot.tree,
        bytes: snapshot.bytes,
        message,
        previous,
        findings: review.findings,
        checks,
        declines,
        ...(skipped ? { unreviewed: true } : {}),
      };
      event(directory, "review", record);
      reviews.push(record);
    }
    note(review.findings, round);
    let stop: (StopPoint & { error: string }) | undefined;
    const judged = empty ? review : judge(review, round);
    const escalated = reviewEscalations(judged);
    if (escalated.length)
      stop = {
        id: `round-${round}`,
        round,
        kind: "amendment",
        reason: `The review found what the item's own files cannot fix: ${escalated.map(summary).join("; ")}`,
        findings: escalated,
        error: `Contract amendment required: review of ${key} found what its own files cannot fix: ${escalated.map(summary).join("; ")}`,
      };
    else if (stall) {
      const failed = failing.map((c) => `check ${c.id} failed`);
      const stalled = stalledAt(round, judged);
      // What failed before the last repair, and is not accepted since.
      const redBefore = (prior?.checks ?? []).filter(
        (c) => !c.ok && !waived.has(c.id),
      );
      if (stalled) {
        const open = judged.findings.filter(blockingFinding);
        stop = {
          id: `round-${round}`,
          round,
          kind: "stall",
          why: stalled.why,
          reason: `${stalled.reason}. The review blocks on: ${[...open.map(summary), ...failed].join("; ")}`,
          findings: open,
          error: `Review of ${key} stalled (${stalled.why}): ${stalled.reason}`,
        };
      } else if (failing.length && redBefore.length) {
        const what = failing
          .map(
            (c) =>
              `check ${c.id} failed${redBefore.some((p) => p.id === c.id) ? " again" : ""}`,
          )
          .join("; ");
        stop = {
          id: `round-${round}`,
          round,
          kind: "check",
          reason: `The checks are still red after a repair that had failing checks to fix: ${what}`,
          findings: [],
          error: `Unresolvable check failure on ${key}: ${what}`,
        };
      }
    } else if (
      prior?.tree === snapshot.tree &&
      prior.bytes === snapshot.bytes
    ) {
      const repeated = repeatedFindings(previous, judged, declines);
      const again = failing.filter((c) =>
        prior?.checks.some((p) => p.id === c.id && !p.ok),
      );
      const what = [
        ...repeated.map((f) => `the review repeated ${summary(f)}`),
        ...again.map((c) => `check ${c.id} failed again`),
      ].join("; ");
      if (repeated.length || again.length)
        stop = {
          id: `round-${round}`,
          round,
          kind: repeated.length ? "dispute" : "check",
          reason: `The repair left the reviewed tree unchanged and ${what}`,
          findings: repeated,
          error: `Unresolvable finding on ${key}: the repair left the reviewed tree unchanged and ${what}`,
        };
    }
    const gate = () => {
      const blocked = reviewBlocks(judged) || failing.length > 0;
      return {
        blocked,
        polish:
          !blocked &&
          !polished &&
          reviewOpen(judged).length > 0 &&
          (stall || round < repairRounds),
      };
    };
    let { blocked, polish } = gate();
    if (!stall && !stop && blocked && round >= repairRounds) {
      const failed = failing.map((c) => `check ${c.id}`);
      const open = judged.findings.filter(blockingFinding);
      stop = {
        id: `round-${round}`,
        round,
        kind: "limit",
        reason: `The repair rounds are spent and the review still blocks: ${[...open.map(summary), ...failed.map((c) => `${c} failed`)].join("; ")}`,
        findings: open,
        error: `Review/check repair limit exhausted: ${key}`,
      };
    }
    // Under the stall rule a repair that leaves the phase empty stops it
    // whether or not it declined the finding, as a repeat over an unchanged
    // tree always did.
    if (empty && (stop || (stall && prior?.tree === snapshot.tree))) {
      const said = declines.find((d) => d.finding === emptyChange.id)?.reason;
      const why = `${
        prior?.tree === snapshot.tree
          ? "The repair left the phase with no change"
          : stall
            ? "The review rounds stalled and the phase holds no change"
            : "The repair rounds are spent and the phase holds no change"
      }: its tree is its base's${said ? `. The repair says: ${said}` : ""}`;
      stop = {
        id: `round-${round}`,
        round,
        kind: "empty",
        reason: `${why}. Nothing can be committed or marked done: continue for one more repair round, or block and decide what becomes of the phase.`,
        findings: [],
        error: `No reviewable change on ${key}: ${why}`,
      };
    }
    // What the next repair is handed: an amendment the user sends back to
    // repair is fixed locally, and findings the user declined are not its.
    let repairable = judged;
    let skipRepair = false;
    const ruling = stop ? await rule(stop, failing) : undefined;
    // Accepted checks stop gating at once: the round commits its reviewed
    // tree when nothing else blocks it.
    if (ruling?.kind === "accept") {
      failing = red(acceptedAt(round + 1));
      ({ blocked, polish } = gate());
    }
    if (
      ruling?.kind === "commit" ||
      ((!stop || ruling?.kind === "accept") && !blocked && !polish)
    ) {
      const text = message;
      const outcome = await commit(`round-${round}`, () => ({
        tree: snapshot.tree,
        bytes: snapshot.bytes,
        checks,
        message: text,
      }));
      if (typeof outcome === "string") return outcome;
      previous = review;
      prior = snapshot;
      await refused(outcome, round);
      declines = mergeDeclines(declines, userDeclines(beforeReview(round + 1)));
      continue;
    }
    if (stop && ruling) {
      const declined = new Set(
        userDeclines(beforeRepair(round + 1)).map((d) => d.finding),
      );
      const escalatedIds = new Set(
        stop.kind === "amendment" ? stop.findings.map((f) => f.id) : [],
      );
      repairable = {
        findings: judged.findings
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
        failing.length === 0 &&
        !repairable.findings.some(blockingFinding) &&
        reviewOpen(repairable).length === 0;
    }
    polished ||= polish;
    // The minor pass, or the repair of an unreviewed round's checks: no
    // review follows it.
    unreviewed = stall && (polish || skipped);
    const last = unreviewed;
    previous = review;
    prior = snapshot;
    if (skipRepair) {
      declines = mergeDeclines(declines, userDeclines(beforeReview(round + 1)));
      continue;
    }
    /**
     * A repair's blockers are the user's to rule on at `site`: the commit,
     * when the ruling commits the tree as it stands and the commit holds.
     */
    const blockers = async (
      site: string,
      output: RepairOutput,
    ): Promise<string | undefined> => {
      if (!output.blockers?.length) return undefined;
      const ruling = await rule({
        id: site,
        round: round + 1,
        kind: "amendment",
        reason: `The repair reported blockers: ${output.blockers.join("; ")}`,
        findings: [],
        error: `Contract amendment required: ${output.blockers.join("; ")}`,
      });
      if (ruling.kind !== "commit") return undefined;
      const outcome = await commitAsIs(site, output.message);
      if (typeof outcome === "string") return outcome;
      await refused(outcome, round + 1);
      return undefined;
    };
    const repair = await repairStage(
      `${key}/repair/round-${round + 1}`,
      `repair-${round + 1}`,
      round + 1,
      {
        spec,
        item,
        plan,
        parent,
        review: repairable,
        commands: commands.map(agentCheck),
        checks,
      },
      policy?.unowned
        ? phaseRepair([...acceptedAt(round + 1).values()], last)
        : repairPrompt,
    );
    message = repair.message;
    const committed = await blockers(`repair-${round + 1}`, repair);
    if (committed) return committed;
    // The repair's declines of blocking findings are disputes, the user's
    // to rule on before the next review. Not one the user already sent
    // back, which no repair declines again, and not the controller's own
    // finding of an empty change, which the `empty` stop point reports.
    const sentBack = new Set(
      userOrders(beforeRepair(round + 1)).map((d) => d.finding),
    );
    const disputes = policy
      ? repair.declines.flatMap((decline) => {
          const finding = repairable.findings.find(
            (f) => f.id === decline.finding,
          );
          return finding &&
            blockingFinding(finding) &&
            finding.id !== emptyChange.id &&
            !sentBack.has(finding.id)
            ? [{ decline, finding }]
            : [];
        })
      : [];
    const rejected: Finding[] = [];
    for (const { decline, finding } of disputes) {
      const what = `the repair declined ${summary(finding)}. Its reason: ${decline.reason}`;
      const ruling = await rule({
        id: `decline-${round + 1}-${finding.id}`,
        round: round + 1,
        kind: "decline",
        reason: `The repair declined a ${finding.severity} finding, which only you can settle: ${summary(finding)}. Its reason: ${decline.reason}`,
        findings: [finding],
        declined: decline,
        error: `Disputed finding on ${key}: ${what}`,
      });
      if (ruling.kind !== "decline") rejected.push(finding);
    }
    // A dispute the user rejected is fixed before the review that follows,
    // by a repair that is told the user's reason.
    if (rejected.length) {
      const fix = await repairStage(
        `${key}/repair/round-${round + 1}-fix`,
        `repair-${round + 1}-fix`,
        round + 1,
        {
          spec,
          item,
          plan,
          parent,
          review: { findings: rejected },
        },
        phaseRepair(),
      );
      message = fix.message;
      const committed = await blockers(`repair-${round + 1}-fix`, fix);
      if (committed) return committed;
    }
    // What the next review weighs is the repair's own to decline: nothing
    // the user sent back, and what the user declined in the user's words.
    const back = new Set([
      ...userOrders().map((d) => d.finding),
      ...rejected.map((f) => f.id),
    ]);
    declines = mergeDeclines(
      repair.declines.filter(
        (d) =>
          review.findings.some((f) => f.id === d.finding) &&
          !back.has(d.finding),
      ),
      userDeclines(),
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
