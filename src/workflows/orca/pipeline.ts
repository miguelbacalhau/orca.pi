import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import { rereadRequest } from "../../agents/code-review.ts";
import { type Exec, ManualRecovery } from "../../core/execution/api.ts";
import type { StepContext } from "../../core/workflow/api.ts";
import { commitIndex } from "../../core/worktree/api.ts";
import {
  type AcceptedCheck,
  acceptedCheckSchema,
  blockingFinding,
  type Command,
  type changeSchema,
  type Decline,
  declineSchema,
  type Finding,
  fixLocation,
  type Item,
  phaseReview,
  type Review,
  recordedReviewSchema,
  reviewBlocks,
  reviewEscalations,
  reviewOpen,
  reviewSchema,
  type Spec,
  unsettledReview,
  VERSION,
  validate,
} from "./contracts.ts";
import {
  agentCheck,
  type CheckResult,
  type FindingsTurn,
  hasDeleted,
  phaseRepairPrompt,
  phaseReviewPrompt,
  type RepairContext,
  type ReviewContext,
  reviewBrief,
  type SettledFinding,
  type SpikeFakes,
  type StageAnswer,
} from "./prompts.ts";
import {
  type Candidate,
  InspectorChanged,
  type PhaseSession,
  type Runtime,
} from "./runtime.ts";
import { atomicText, event, events } from "./store.ts";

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
 * the tree is the parent's (an empty commit, which only a run makes), or the
 * files changed while it was made and it was cut off, so the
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
  attempt: number,
): Promise<string | Refusal> {
  const git = runtime.git;
  const changed = async (why = ""): Promise<Refusal> => ({
    refused: "changed",
    detail: clipped(
      [
        why,
        await git.run(["diff", "--stat", "--no-color", tree], cwd),
        await git.run(["ls-files", "--others", "--exclude-standard"], cwd),
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  });
  /**
   * Whether the commit at HEAD is not the reviewed tree. Changes that a hook, or
   * anybody since, made beside it are no part of the phase: they stay, and
   * whatever needs a clean worktree next names them.
   */
  const differs = async (actual: string): Promise<boolean> =>
    (await git.tree(actual)) !== tree;
  /** Takes back a commit that is not the reviewed tree; its changes stay staged. */
  const undo = async (): Promise<Refusal> => {
    await git.run(["reset", "--soft", parent], cwd);
    return changed();
  };
  const commit = async (
    p: StepContext,
    exec: Exec,
  ): Promise<string | Refusal> => {
    if ((await git.run(["rev-parse", "HEAD"], cwd)) !== parent)
      throw new Error("Reviewed content changed before commit");
    if (
      (await git.run(["write-tree"], cwd)) !== tree ||
      (await git.trackedDigest(cwd)) !== bytes
    ) {
      throw new ManualRecovery(
        "Reviewed content changed before commit. Inspect the worktree and restore the reviewed candidate.",
      );
    }
    if (tree === (await git.tree(parent)))
      return {
        refused: "empty" as const,
        detail: `The tree is that of ${parent}: the phase changed nothing.`,
      };
    await runtime.assertCandidate(cwd, { head: parent, tree, bytes }, "Commit");
    await runtime.assertBranch(cwd);
    p.intent({ cwd, parent, tree, message });
    try {
      await commitIndex(exec, cwd, message, true);
    } catch (error) {
      // A refused commit leaves HEAD where it was; anything else is not
      // a hook's verdict.
      if (
        p.signal.aborted ||
        (await git.run(["rev-parse", "HEAD"], cwd)) !== parent
      )
        throw error;
      return {
        refused: "hook" as const,
        detail: clipped(error instanceof Error ? error.message : String(error)),
      };
    }
    const actual = await git.run(["rev-parse", "HEAD"], cwd);
    const firstParent = await git.run(["rev-parse", `${actual}^`]);
    if (firstParent !== parent || (await differs(actual))) {
      if (firstParent === parent) return undo();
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
  };
  return runtime.wf.step(
    {
      id: attempt ? `${key}/commit/retry-${attempt}` : `${key}/commit`,
      version: VERSION,
      input: Type.Unknown(),
      output: Type.Union([Type.String(), refusalSchema]),
      metadata: Type.Unknown(),
      maxAttempts: Number.MAX_SAFE_INTEGER,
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
          if (actual === parent) {
            // Cut off while a hook ran, it may have what that wrote. The
            // reviewed tree is gone then, so no commit of it can follow.
            const stands =
              previous.metadata === undefined ||
              (await runtime
                .assertCandidate(cwd, { head: parent, tree, bytes })
                .then(
                  () => true,
                  (error) => {
                    if (error instanceof ManualRecovery) return false;
                    throw error;
                  },
                ));
            return stands
              ? { action: "restart" }
              : {
                  action: "completed",
                  value: await changed(
                    "The commit was cut off, and the files are others now:",
                  ),
                };
          }
          const firstParent = await git.run(["rev-parse", `${actual}^`]);
          if (firstParent !== parent || (await differs(actual))) {
            // A mismatched commit discovered after an interruption could belong to the user.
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
      // A pre-commit hook, a file or one of Git's configuration, may run the
      // very suite the checks do.
      const hooks = await git.run(["rev-parse", "--git-path", "hooks"], cwd);
      const configured = await runtime.wf.exec.exec(
        "git",
        ["config", "--get-regexp", "^hook\\..*\\.event$", "^pre-commit$"],
        { cwd },
      );
      // 1 says there is none; in any other doubt there may be one.
      return configured.code !== 1 ||
        fs.existsSync(path.resolve(cwd, hooks, "pre-commit"))
        ? runtime.inTurn((exec) => commit(p, exec))
        : commit(p, runtime.wf.exec);
    },
  );
}

/**
 * The checks a review round runs on the staged tree: the item's acceptance,
 * then the project checks. Validation ensures shared IDs name the same command.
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
  // The red checks that gated the round, by id, before any ruling on it;
  // absent when none did.
  gating: Type.Optional(Type.Array(Type.String())),
  // A round no reviewer was asked for: it follows a loop phase's minor pass,
  // or the phase held no change.
  unreviewed: Type.Optional(Type.Boolean()),
  // A round that took over the findings of the one before (`reusable`): no
  // reviewer was asked, for there was nothing new to weigh.
  reused: Type.Optional(Type.Boolean()),
});
type SavedReview = Static<typeof savedReviewSchema>;
/** Read by the user too: where the fix belongs is said only when it is elsewhere. */
const summary = (f: Finding) => {
  const where = fixLocation(f);
  return `${f.id} (${f.severity}${where === "local-code" ? "" : `, ${where}`}) at ${f.location} — ${f.rationale}`;
};

/**
 * Where a review round would end the item. The run ends it (`reviewAndCommit`
 * throws); the loop has it ruled on, and the ruling decides what follows.
 * - `amendment`: a fix belongs outside the item (plan, spec or another
 *   item), as a review escalation or a stage's blockers say;
 * - `stall`: a loop phase's review rounds stopped converging (`why`), under
 *   the stall rule that replaces the three above (`ReviewPolicy.stall`);
 * - `commit`: a loop phase's commit was refused a second time, or after its
 *   last review (`hook-<n>`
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
  kind: "amendment" | "check" | "stall" | "commit" | "empty" | "decline";
  reason: string;
  /** The blocking findings it names: what a ruling can decline. */
  findings: Finding[];
  /** A `decline` stop's: the repair's decline of its one finding. */
  declined?: Decline;
  /** A `stall` stop's: the rule that fired. */
  why?: "reappeared" | "grew" | "cap";
  /**
   * The last repair changed no file, and every check that gates now was
   * handed to it: one more would only repeat it.
   */
  stuck?: true;
}
/**
 * Maximum reviews in one phase attempt. Whatever is ruled after the last one,
 * or happens then, ends the phase: `rulingOptions` offers nothing else.
 */
export const STALL_CAP = 5;
/**
 * The ruling at a stop point: one more repair round, declining
 * findings (which settles them: they never gate again, never reach a repair,
 * and the next reviews are told they are closed), accepting failing checks
 * (which stop gating; the round commits if nothing else blocks it, and is
 * repaired otherwise), committing the tree as it stands, or, where a repair
 * declined a blocking finding, sending it back to be fixed with the reason
 * why (a repair is told it, and cannot decline that finding again). A decline
 * may leave its finding `open`, which the report lists.
 * Setting the phase aside is the policy's: its `rule` throws instead.
 */
export type Ruling =
  | { kind: "continue" }
  | { kind: "decline"; declines: Decline[]; open?: boolean }
  | { kind: "fix"; fixes: Decline[] }
  | { kind: "accept"; accepted: AcceptedCheck[] }
  | { kind: "commit" };
/** How the workflow settles the review loop's stop points. */
export interface ReviewPolicy {
  deliveredBefore?: boolean;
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
  /** The commit `proven` compares a red check with, where there is one. */
  base?: string;
  proven(command: Command, result: CheckResult): Promise<boolean>;
  /**
   * Puts the checked files back after the reviewer of `step` changed some, what
   * it left kept in git, once in an attempt; false where it did not.
   */
  restore(step: string, candidate: Candidate | undefined): Promise<boolean>;
  /** Whether that was done for `step`: its review is asked again, as another step. */
  restored(step: string): boolean;
  /** Hears that the commit of round `site` was refused (replays included). */
  refused?(site: string): void;
  /** Sees each fix turn's output once it is journaled (replays included). */
  repaired?(output: RepairOutput, round: number): void;
  /** What the implementer is told of its own decisions so far. */
  decided?(): string | undefined;
  /**
   * Settles a stage's answer whose status is not `done`: the answers to its
   * questions, which the stage's next turn is given, or undefined when it is
   * done. Throws to end the item another way: a phase judged unbuildable. With
   * it, repairs are told how to ask.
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
/** What `key`'s stages were answered, in the order they asked. */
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
 * A stage's answer once it asks nothing more: `first`, or the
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
const rulingEventSchema = Type.Object({
  key: Type.String(),
  stop: Type.String(),
  round: Type.Integer(),
  kind: Type.String(),
  ruling: Type.String(),
  declines: Type.Optional(Type.Array(declineSchema)),
  open: Type.Optional(Type.Boolean()),
  /** The findings sent back to repair, each with why. */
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
    "The staged tree equals the parent commit's tree. Make the change the phase asks for; if the code already does it, say so in a decline of this finding, which goes to whoever decides what becomes of the phase.",
  fixLocation: "local-code",
};
function missingCheck(id: string): never {
  throw new ManualRecovery(`Unknown check ${id}`);
}

function failedCheckStop(
  key: string,
  round: number,
  failing: readonly CheckResult[],
  handedBefore: readonly string[],
): (StopPoint & { error: string }) | undefined {
  const repeat = (c: CheckResult) => handedBefore.includes(c.id);
  if (!failing.length || (round < STALL_CAP - 1 && !failing.some(repeat)))
    return;
  const what = failing
    .map((c) => `check ${c.id} failed${repeat(c) ? " again" : ""}`)
    .join("; ");
  return {
    id: `round-${round}`,
    round,
    kind: "check",
    reason: `The checks are still red after a repair that had failing checks to fix: ${what}`,
    findings: [],
    error: `Unresolvable check failure on ${key}: ${what}`,
  };
}

/**
 * Checks, reviews and repairs an item's staged work until a review accepts
 * it, then commits exactly the reviewed tree. The controller owns the gates:
 * it runs every check before each review and hands failures to repair with
 * their output; agents see results only as evidence.
 *
 * A repair is a turn of `session`, the phase's implementer, whose answers
 * conform to `schema`: findings, failed checks, the rulings, the answers to
 * its questions and a commit hook's refusal all reach the agent that built the
 * change. Each review is a fresh agent of its own.
 */
export async function reviewAndCommit<T extends TSchema>(
  runtime: Runtime,
  key: string,
  cwd: string,
  parent: string,
  spec: Spec,
  item: Item,
  plan: unknown,
  change: ChangeOutput,
  policy: ReviewPolicy,
  session: PhaseSession<T>,
  schema: T,
  /** What the spikes the item rests on only faked, for each review to look for. */
  faked: readonly SpikeFakes[] = [],
): Promise<string> {
  const directory = runtime.manifest.directory;
  // The rulings already made. The findings declined in them are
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
  /** The rulings' declines, or those of the rulings `when` selects. */
  const ruledDeclines = (when: (r: RuledEvent) => boolean = () => true) =>
    ruled
      .filter(when)
      .reduce<Decline[]>((all, r) => mergeDeclines(all, r.declines ?? []), []);
  /**
   * The findings a ruling sent back to repair, each with why, without those
   * declined since.
   */
  const ruledOrders = (when: (r: RuledEvent) => boolean = () => true) => {
    const closed = new Set(ruledDeclines().map((d) => d.finding));
    return ruled
      .filter(when)
      .reduce<Decline[]>((all, r) => mergeDeclines(all, r.fixes ?? []), [])
      .filter((d) => !closed.has(d.finding));
  };
  // `review` as its round judged it, without what was settled. An
  // unowned item is an objective phase: its prompts say so, and its reviews
  // are judged as `phaseReview` says.
  const judgeWithout = (review: Review, settled: readonly Decline[]) => {
    const open = unsettledReview(review, settled);
    return phaseReview(open);
  };
  const judge = (review: Review, round: number): Review =>
    judgeWithout(review, ruledDeclines(beforeReview(round)));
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
      refusals.length,
    );
    // A refusal is journaled where the rounds below ask for this commit again.
    if (typeof outcome === "string") return outcome;
  }
  const rule = async (
    stop: StopPoint & { error: string },
    failing: readonly CheckResult[] = [],
  ): Promise<Ruling> => {
    const { error, ...point } = stop;
    const ruling = await policy.rule(point, failing);
    if (!ruled.some((r) => r.stop === stop.id)) {
      const data = {
        key,
        stop: stop.id,
        round: stop.round,
        kind: stop.kind,
        ruling: ruling.kind,
        ...(ruling.kind === "decline"
          ? {
              declines: ruling.declines,
              ...(ruling.open ? { open: true } : {}),
            }
          : {}),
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
      attempt,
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
  const reviews: SavedReview[] = events(directory)
    .filter(
      (e) => e.type === "review" && (e.data as { key?: string }).key === key,
    )
    .map((e) => validate(savedReviewSchema, e.data, "saved review"));
  // Every finding as a review last returned it, up to a ruling's decline:
  // what a settled one said.
  const raised = new Map<string, Finding>();
  const note = (findings: readonly Finding[], round: number) => {
    const closed = new Set(
      ruledDeclines(beforeReview(round)).map((d) => d.finding),
    );
    for (const f of findings) if (!closed.has(f.id)) raised.set(f.id, f);
  };
  for (const r of reviews) note(r.findings, r.round);
  /** What rulings settled so far, each as a review last returned it. */
  const settledNow = (): SettledFinding[] =>
    ruledDeclines().map((decline) => ({
      decline,
      finding: raised.get(decline.finding),
    }));
  /** Every answer this item's stages were given so far. */
  const answersNow = (): StageAnswer[] =>
    answered(directory, key).flatMap((a) => a.answers);
  /**
   * A phase's repair request: what was accepted, settled, sent back and
   * answered, and whether a review follows the repair.
   */
  const phaseRepair =
    (
      accepted: readonly AcceptedCheck[] = [],
      last = false,
      followUp?: { declines: readonly Decline[] },
    ) =>
    (context: RepairContext, turn: FindingsTurn) =>
      phaseRepairPrompt(
        context,
        accepted,
        {
          base: policy?.base,
          settled: settledNow(),
          ordered: ruledOrders(),
          asks: policy?.settle !== undefined,
          answered: answersNow(),
          last,
          message,
          decided: policy?.decided?.(),
          ...(followUp ? { followUp } : {}),
        },
        turn,
      );
  /**
   * Sends the implementer a repair turn as step `step`, and under a policy
   * that settles answers sends another for as long as it asks:
   * each later turn is a step of its own (`<step>/answer-<turn>`) that is
   * given the answers. `message` is that of the last turn from then on.
   */
  const repairStage = async (
    step: string,
    site: string,
    round: number,
    context: RepairContext,
    compose: (context: RepairContext, turn: FindingsTurn) => string,
  ): Promise<RepairOutput> => {
    const turn = async (id: string, input: RepairContext) => {
      const output = (await runtime.turn(
        session,
        "repair",
        id,
        cwd,
        input,
        schema,
        compose,
      )) as RepairOutput;
      // Also of one that asks: its next turn is shown the message it gave.
      message = output.message;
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
    const settled = ruledDeclines(beforeReview(round));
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
  /**
   * Whether the review `last`, of the round before, stands for a round that
   * has its very tree: it read the message too, a reviewer is behind it, it blocks on nothing, and
   * nothing came since that a review weighs: a decline it was not told of, or
   * an answer to a question. Any other ruling over a finding is over one that
   * blocks. Read off the journal, so that a resumed round decides the same.
   */
  const reusable = (last: SavedReview): boolean => {
    const history = events(directory);
    const ours = (type: string) => (e: (typeof history)[number]) =>
      e.type === type && (e.data as { key?: string }).key === key;
    return (
      !last.unreviewed &&
      last.message === message &&
      !reviewBlocks(judge(last, last.round)) &&
      declines.every((d) =>
        last.declines?.some(
          (told) => told.finding === d.finding && told.reason === d.reason,
        ),
      ) &&
      !history
        .slice(history.findLastIndex(ours("review")))
        .some(ours("answered"))
    );
  };
  /** The red checks that gated `review`'s round and no ruling on it accepted. */
  const stillRed = (review: SavedReview): string[] => {
    const accepted = ruled
      .filter((r) => r.round === review.round)
      .flatMap((r) => (r.accepted ?? []).map((a) => a.check));
    return (review.gating ?? []).filter((id) => !accepted.includes(id));
  };
  /**
   * The red checks the repair after `review`'s round was handed to fix. None
   * where the round asked for a commit: only the refusal is repaired then.
   */
  const handedRed = (review: SavedReview): string[] =>
    refusals.some((r) => r.site === `round-${review.round}`)
      ? []
      : stillRed(review);
  const commands = reviewChecks(item, runtime.manifest.options.checks);
  /**
   * Sends a refused commit back into the rounds: a second refusal, or one that
   * no round follows, is ruled on, and a hook's refusal is repaired with its
   * output as a failed check. The next round checks and reviews whatever tree
   * results.
   */
  const refused = async (refusal: RefusedCommit, round: number) => {
    // Whatever becomes of the tree now is reviewed before the next commit.
    unreviewed = false;
    policy?.refused?.(refusal.site);
    const count = refusal.attempt + 1;
    const hook = refusal.kind === "hook";
    const what = hook
      ? `git commit refused the reviewed tree: ${refusal.detail}`
      : refusal.kind === "empty"
        ? `there was nothing to commit: ${refusal.detail}`
        : `the tree was not the reviewed one, and a commit a hook rewrote was undone with its changes kept: ${refusal.detail}`;
    const again = refusal.attempt > 0 ? " again" : "";
    if (again || round + 1 >= STALL_CAP)
      await rule({
        id: `${hook ? "hook" : "commit"}-${count}`,
        round,
        kind: "commit",
        reason: `The commit was refused${again}${round + 1 >= STALL_CAP ? ", and no review is left for another tree" : ""}: ${what}`,
        findings: [],
        error: `Commit of ${key} refused${again}: ${what}`,
      });
    if (!hook) return;
    await repairStage(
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
      phaseRepair(),
    );
  };
  const saved = reviews.at(-1);
  if (saved) {
    previous = saved.previous;
    declines = saved.declines ?? [];
    message = saved.message;
    unreviewed = saved.unreviewed === true;
  }
  // Open medium/low findings earn one repair round of their own; a fresh
  // reviewer keeps finding nits, so whatever survives it is only reported.
  // A phase's commit is never its base: its tree has to differ from this.
  const base = await runtime.git.tree(parent);
  let polished = reviews.some(
    (r) =>
      r.round < (saved?.round ?? 0) &&
      !reviewBlocks(judge(r, r.round)) &&
      reviewOpen(judge(r, r.round)).length > 0 &&
      stillRed(r).length === 0,
  );
  for (let round = saved?.round ?? 0; round < STALL_CAP; round++) {
    if ((await runtime.git.run(["rev-parse", "HEAD"], cwd)) !== parent)
      throw new ManualRecovery("Agent changed HEAD before review");
    const checkedSchema = Type.Object({
      tree: Type.String(),
      bytes: Type.String(),
      checks: checkResultsSchema,
    });
    const recorded = saved?.round === round ? saved : undefined;
    const candidate = !recorded
      ? await runtime.candidate(`${key}/checks/round-${round}`, cwd, parent)
      : undefined;
    const snapshot =
      recorded ??
      (await runtime.retry(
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
          if (!candidate) throw new ManualRecovery("Missing staged candidate");
          const checks = await runtime.commands(
            cwd,
            commands,
            `${key}-checks-${round}`,
            candidate,
          );
          return {
            tree: candidate.tree,
            bytes: candidate.bytes,
            checks,
          };
        },
      ));
    const checks = snapshot.checks;
    const prior = reviews.findLast((r) => r.round === round - 1);
    const unchanged =
      prior?.tree === snapshot.tree && prior.bytes === snapshot.bytes;
    // A deleted file goes by its name alone: its lines say nothing of what the
    // change makes, and enough of them leave the reviewer no room to answer.
    const diff = recorded
      ? ""
      : await runtime.git.run(
          ["diff", "--cached", "--no-color", "--irreversible-delete", parent],
          cwd,
        );
    // The rulings' declines stay in the journaled context's `declines`, as
    // they always were; the prompt alone tells them apart, as settled.
    const settled = settledNow();
    // Likewise the accepted red checks: they gate nothing, and the
    // prompts say what was accepted.
    const waived = acceptedAt(round);
    for (const c of checks) {
      const accepted = waived.get(c.id);
      if (
        !c.ok &&
        accepted?.scope === "objective" &&
        !(await policy.proven(
          commands.find((cmd) => cmd.id === c.id) ?? missingCheck(c.id),
          c,
        ))
      )
        waived.delete(c.id);
    }
    const red = (over: ReadonlyMap<string, AcceptedCheck>) =>
      checks.filter((c) => !c.ok && !over.has(c.id));
    let failing = red(waived);
    // A phase that changed nothing has no subject to review: the finding is
    // the controller's, whatever an earlier journal recorded for the tree.
    const empty = snapshot.tree === base;
    if (
      empty &&
      policy.deliveredBefore &&
      checks.length &&
      checks.every((c) => c.ok)
    ) {
      await runtime.assertCandidate(
        cwd,
        { head: parent, tree: snapshot.tree, bytes: snapshot.bytes },
        "Already satisfied",
      );
      if (!recorded)
        event(directory, "review", {
          key,
          round,
          tree: snapshot.tree,
          bytes: snapshot.bytes,
          message,
          previous,
          findings: [],
          checks,
          declines,
          unreviewed: true,
        });
      event(directory, "already-satisfied", { key, commit: parent });
      return parent;
    }
    // After the minor pass the controller's checks are the only gate.
    const skipped = unreviewed && !empty;
    const reused =
      !recorded && !empty && !skipped && unchanged && reusable(prior);
    // A review of the very content and message the last one read: nothing came
    // of what lay between them.
    if (
      !recorded &&
      !empty &&
      !skipped &&
      unchanged &&
      !reused &&
      prior.message === message &&
      // A round nobody reviewed read nothing.
      !prior.unreviewed
    )
      runtime.note({
        key: `same-tree-review:${runtime.objective}:${key}`,
        phase: key,
        what: `Round ${round} of ${key} asks for a review of the tree the round before reviewed (${snapshot.tree.slice(0, 12)}): what was done in between changed nothing`,
        where: `attempt ${runtime.manifest.id}, ${key}/review/round-${round}`,
      });
    // A name of its own where the diff leaves out what a deleted file held:
    // an attempt whose review was asked with all of it, and never answered,
    // goes on, since a step replays only with its input.
    const reviewStep = hasDeleted(diff)
      ? `${key}/deleted-by-name/review/round-${round}`
      : `${key}/review/round-${round}`;
    const file = path.join(
      ...[directory, "request", `${key}-review-round-${round}.md`],
    );
    const ask = () =>
      runtime.stage(
        "code-review",
        policy.restored(reviewStep) ? `${reviewStep}/again` : reviewStep,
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
          ...(faked.length ? { faked: [...faked] } : {}),
        } satisfies ReviewContext,
        reviewSchema,
        (context) => {
          const rest = [
            settled,
            [...waived.values()],
            answersNow(),
            [...raised.keys()],
            {
              text: message,
              sameTree:
                unchanged && !prior.unreviewed && prior.message !== message,
            },
          ] as const;
          fs.mkdirSync(path.dirname(file), { recursive: true });
          atomicText(file, `${reviewBrief(context, ...rest)}\n`);
          return phaseReviewPrompt(context, ...rest, file);
        },
        rereadRequest(file),
      );
    // The independent review reads adversarial content and needs no
    // credentials: it runs with this run's secret links stripped.
    const review: Review = empty
      ? { findings: [emptyChange] }
      : recorded
        ? { findings: recorded.findings }
        : skipped
          ? { findings: [] }
          : reused
            ? { findings: prior.findings }
            : await runtime.withoutSecrets(cwd, () =>
                ask().catch(async (error) => {
                  if (
                    !(error instanceof InspectorChanged) ||
                    !(await policy.restore(reviewStep, candidate))
                  )
                    throw error;
                  return ask();
                }),
              );
    if (candidate) await runtime.assertCandidate(cwd, candidate, "Review");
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
        ...(failing.length ? { gating: failing.map((c) => c.id) } : {}),
        ...(skipped || empty ? { unreviewed: true } : {}),
        ...(reused ? { reused: true } : {}),
      };
      event(directory, "review", record);
      reviews.push(record);
    }
    note(review.findings, round);
    const handedBefore = prior ? handedRed(prior) : [];
    const stuck =
      unchanged &&
      failing.length > 0 &&
      failing.every((c) => handedBefore.includes(c.id));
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
    else {
      const failed = failing.map((c) => `check ${c.id} failed`);
      const stalled = stalledAt(round, judged);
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
      } else stop = failedCheckStop(key, round, failing, handedBefore);
    }
    // What is left open, which the gate goes by and the next repair is handed:
    // an amendment sent back to repair is fixed locally, and declined findings
    // are in neither.
    let left = judged;
    const gate = () => {
      const blocked = reviewBlocks(left) || failing.length > 0;
      return {
        blocked,
        // Not without a round left to check what it changed.
        polish:
          !blocked &&
          !polished &&
          round + 1 < STALL_CAP &&
          reviewOpen(left).length > 0,
      };
    };
    let { blocked, polish } = gate();
    // Under the stall rule a repair that leaves the phase empty stops it
    // whether or not it declined the finding, as a repeat over an unchanged
    // tree always did.
    if (empty && (stop || prior?.tree === snapshot.tree)) {
      const said = declines.find((d) => d.finding === emptyChange.id)?.reason;
      const why = `${
        prior?.tree === snapshot.tree
          ? "The repair left the phase with no change"
          : "The review rounds stalled and the phase holds no change"
      }: its tree is its base's${said ? `. The repair says: ${said}` : ""}`;
      stop = {
        id: `round-${round}`,
        round,
        kind: "empty",
        reason: `${why}. Nothing can be committed or marked done.`,
        findings: [],
        error: `No reviewable change on ${key}: ${why}`,
      };
    }
    const ruling = stop
      ? await rule({ ...stop, ...(stuck ? { stuck } : {}) }, failing)
      : undefined;
    // What is accepted or declined stops gating at once: the round commits its
    // reviewed tree when nothing else is open.
    if (stop && ruling) {
      if (ruling.kind === "accept")
        failing = failing.filter(
          (c) => !ruling.accepted.some((a) => a.check === c.id),
        );
      const declined = new Set(
        ruledDeclines(beforeRepair(round + 1)).map((d) => d.finding),
      );
      const escalatedIds = new Set(
        stop.kind === "amendment" ? stop.findings.map((f) => f.id) : [],
      );
      left = {
        findings: judged.findings
          .filter((f) => !declined.has(f.id))
          .map((f) =>
            escalatedIds.has(f.id)
              ? { ...f, fixLocation: "local-code" as const }
              : f,
          ),
      };
      // One more repair is made, whatever is left.
      if (ruling.kind !== "continue") ({ blocked, polish } = gate());
      if (ruling.kind === "decline" && reviewOpen(left).length) {
        // What a decline leaves open is repaired as what blocked beside it
        // would be: a review follows, and it is not the minor pass.
        blocked = true;
        polish = false;
      }
      // An Orca from before had such a tree reviewed once more. Where that
      // round began its checks stand, whatever they came to.
      if (
        ruling.kind === "decline" &&
        !blocked &&
        !refusals.some((r) => r.site === `round-${round}`) &&
        events(directory).some(
          (e) =>
            e.type === "candidate" &&
            (e.data as { id: string }).id ===
              `${key}/checks/round-${round + 1}`,
        )
      ) {
        previous = review;
        declines = mergeDeclines(
          declines,
          ruledDeclines(beforeReview(round + 1)),
        );
        continue;
      }
    }
    if (ruling?.kind === "commit" || (!blocked && !polish)) {
      const text = message;
      const outcome = await commit(`round-${round}`, () => ({
        tree: snapshot.tree,
        bytes: snapshot.bytes,
        checks,
        message: text,
      }));
      if (typeof outcome === "string") return outcome;
      previous = review;
      await refused(outcome, round);
      declines = mergeDeclines(
        declines,
        ruledDeclines(beforeReview(round + 1)),
      );
      continue;
    }
    polished ||= polish;
    // The minor pass, or the repair of an unreviewed round's checks: no
    // review follows it.
    unreviewed = polish || skipped;
    const last = unreviewed;
    previous = review;
    // What the round's fix turns are handed: the turn that follows a
    // rejected dispute gets all of it again.
    const handed: RepairContext = {
      spec,
      item,
      plan,
      parent,
      review: left,
      commands: commands.map(agentCheck),
      checks,
    };
    const acceptedRed = [...acceptedAt(round + 1).values()].filter(
      (a) => !failing.some((c) => c.id === a.check),
    );
    const repair = await repairStage(
      `${key}/repair/round-${round + 1}`,
      `repair-${round + 1}`,
      round + 1,
      handed,
      phaseRepair(acceptedRed, last),
    );
    // The repair's declines of blocking findings are disputes, ruled
    // on before the next review. Not one a ruling already sent
    // back, which no repair declines again, and not the controller's own
    // finding of an empty change, which the `empty` stop point reports.
    const sentBack = new Set(
      ruledOrders(beforeRepair(round + 1)).map((d) => d.finding),
    );
    const disputes = repair.declines.flatMap((decline) => {
      const finding = left.findings.find((f) => f.id === decline.finding);
      return finding &&
        blockingFinding(finding) &&
        finding.id !== emptyChange.id &&
        !sentBack.has(finding.id)
        ? [{ decline, finding }]
        : [];
    });
    const rejected: Finding[] = [];
    for (const { decline, finding } of disputes) {
      const what = `the repair declined ${summary(finding)}. Its reason: ${decline.reason}`;
      const ruling = await rule({
        id: `decline-${round + 1}-${finding.id}`,
        round: round + 1,
        kind: "decline",
        reason: `The repair declined a ${finding.severity} finding, which only a ruling settles: ${summary(finding)}. Its reason: ${decline.reason}`,
        findings: [finding],
        declined: decline,
        error: `Disputed finding on ${key}: ${what}`,
      });
      if (ruling.kind !== "decline") rejected.push(finding);
    }
    // A dispute the ruling rejected is fixed before the review that follows,
    // by a repair that is told why.
    if (rejected.length) {
      await repairStage(
        `${key}/repair/round-${round + 1}-fix`,
        `repair-${round + 1}-fix`,
        round + 1,
        // The whole round again, not the rejected findings alone: the turn
        // is complete in itself, so what it left out would read as closed,
        // and a session that lost the turn before (compacted, or new after
        // a crash) has the failed checks and their output from here only.
        handed,
        phaseRepair(acceptedRed, last, {
          declines: repair.declines.filter(
            (d) => !rejected.some((f) => f.id === d.finding),
          ),
        }),
      );
    }
    // What the next review weighs is the repair's own to decline: nothing
    // a ruling sent back, and what one declined for the ruling's reason.
    const back = new Set([
      ...ruledOrders().map((d) => d.finding),
      ...rejected.map((f) => f.id),
    ]);
    declines = mergeDeclines(
      repair.declines.filter(
        (d) =>
          review.findings.some((f) => f.id === d.finding) &&
          !back.has(d.finding),
      ),
      ruledDeclines(),
    );
  }
  // What is ruled after the last review commits the tree or throws.
  throw new Error(`The last review of ${key} was ruled to go on`);
}
