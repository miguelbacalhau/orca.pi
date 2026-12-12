import { smallerScope } from "../../agents/instructions.ts";
import {
  type AcceptedCheck,
  type BriefContent,
  briefCitations,
  type Command,
  type Decline,
  type Finding,
  fixLocation,
  type Item,
  type Review,
  type Spec,
} from "./contracts.ts";

/**
 * What agents see of a run's contract. The controller owns the gates: which
 * project checks an item's integration must pass, how long a check may run,
 * and the launch options are its instructions, not an agent's. Agents get the
 * requirements, items, files and what each acceptance check runs, and check
 * results only as evidence the controller recorded.
 */
export interface AgentCheck {
  id: string;
  run: string;
}
export interface CheckResult {
  id: string;
  ok: boolean;
  detail: string;
}
export function agentCheck(command: Command): AgentCheck {
  return { id: command.id, run: [command.command, ...command.args].join(" ") };
}
export function agentItem(item: Item) {
  const { integrationChecks: _gates, acceptance, ...rest } = item;
  return { ...rest, acceptance: acceptance.map(agentCheck) };
}
const bindingRule =
  "Binding on every stage, as much as the requirements and interfaces: work toward the outcome, never violate a constraint, follow the direction, and resolve ambiguity to the smaller scope. They carry the objective and its decisions, which no stage reads otherwise.";
/**
 * The agent view of the spec: its outcome, constraints, direction and the
 * smaller-scope rule grouped and labeled as binding, and the items without
 * the controller's gates.
 */
export function agentSpec(spec: Spec) {
  const { outcome, constraints, direction, items, finalAcceptance, ...rest } =
    spec;
  return {
    binding: {
      rule: bindingRule,
      outcome,
      constraints,
      direction,
      smallerScope,
    },
    ...rest,
    items: items.map(agentItem),
    finalAcceptance: finalAcceptance.map(agentCheck),
  };
}
/**
 * The agent view of the run's brief, for verification, which judges the
 * delivery against it: its constraints and direction under the IDs spec
 * entries cite, and without what only runs from before objectives recorded.
 */
export function agentBrief(brief: BriefContent) {
  const {
    checkpoint: _checkpoint,
    doubtRule: _doubtRule,
    constraints: _constraints,
    direction: _direction,
    ...rest
  } = brief;
  return { ...rest, ...briefCitations(brief) };
}
const cited = (entries: Spec["constraints"]): string[] =>
  entries.map((entry) => `${entry.briefIds.join(", ")}: ${entry.text}`);
/** The spec's binding block as Markdown sections: what every stage after spec review is held to. */
export function bindingSections(spec: Spec): string[] {
  return [
    `Outcome: ${spec.outcome}`,
    `Constraints (binding):\n${list(cited(spec.constraints))}`,
    `Direction (binding):\n${list(cited(spec.direction))}`,
    `Smaller scope (binding): ${smallerScope}`,
  ];
}
/**
 * Said once wherever an agent receives the contract, so an agent that finds
 * Orca's own contract code in the repository does not take the view's gaps
 * for a defect.
 */
export const contractViewNote =
  "This is the agent view of the contract: controller-only fields (check gates, timeouts, launch options and the like) are left out on purpose; the controller enforces them and they are not your concern. Orca contract code in the repository describes the controller's schema, not this view.";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The agent view of a JSON stage context: its `spec` and `item` without the
 * controller's gates, saying so, and launch `options` reduced to the project
 * checks a spec names in each item's integrationChecks.
 */
export function agentContext(context: unknown): unknown {
  if (!isRecord(context)) return context;
  const { options, ...view } = context;
  let contract = false;
  if (isRecord(view.spec) && Array.isArray(view.spec.items)) {
    view.spec = agentSpec(view.spec as Spec);
    contract = true;
  }
  if (isRecord(view.item) && Array.isArray(view.item.acceptance)) {
    view.item = agentItem(view.item as Item);
    contract = true;
  }
  if (isRecord(options) && Array.isArray(options.checks))
    view.projectChecks = (options.checks as Command[]).map(agentCheck);
  return contract ? { contractView: contractViewNote, ...view } : view;
}

/** The context an item review is composed from; it is journaled as the step input. */
export interface ReviewContext {
  spec: Spec;
  item: Item;
  /** The item's plan, or every item's plans for a run-wide repair item. */
  plan: unknown;
  previous: Review;
  declines: Decline[];
  parent: string;
  tree: string;
  bytes: string;
  commands: AgentCheck[];
  checks: CheckResult[];
  diff: string;
}
/** The context a repair is composed from: review findings, a conflict, or a failed verification. */
export interface RepairContext {
  spec: Spec;
  item: Item;
  plan: unknown;
  parent?: string;
  review?: Review;
  commands?: AgentCheck[];
  checks?: CheckResult[];
  conflict?: { source: string; target: string; files: string[] };
  /** A failed whole-feature verification: the verifier's assessment, keyed by brief requirement IDs. */
  verification?: { assessment: unknown };
  /** A loop stage's turn after it asked the user: every answer so far. */
  answers?: StageAnswer[];
  /** What the turn that asked said it had done. */
  progress?: string;
}
/** A question a loop's stage put to the user, and the user's answer. */
export interface StageAnswer {
  question: string;
  answer: string;
}
/**
 * How a loop's implementer and repair reach the user, which they cannot do
 * directly: the `status` of their answer.
 */
export const stageStatus =
  "You cannot ask the user anything directly: the `status` of your answer is the only way to reach them. `needs_input`: a decision only the user can make stands in the way, such as two readings that ship different behavior and that neither the code nor the contract settles. Build neither: put each question in `questions`, answerable on its own, and say in the summary what is built so far. The answers come back to this stage, which runs again over the work tree as you leave it. Never ask what the code, the contract or the narrower reading settles. `infeasible`: the phase cannot be built at all as planned (the code fights it, or it needs work far outside the phase). Say exactly why in the summary: the phase is blocked on an open decision for the user, and the loop stops. `done`, with no questions, in every other case.";
/**
 * What the user answered a phase's stages so far, as a later stage reads
 * it; `turn` when this stage is the next turn of one that asked.
 */
function answeredSection(
  answers: readonly StageAnswer[],
  turn?: { progress?: string },
): string {
  return [
    "## Answered by the user",
    "Stages of this phase stopped to ask the user these questions. The answers bind like the contract's direction: build to them, and never ask one again.",
    list(answers.map((a) => `${a.question} → ${a.answer}`)),
    ...(turn
      ? [
          `An earlier turn of this stage asked the last of them. The work tree holds what it built: read \`git status\` and \`git diff HEAD\` first, keep that work and build on it.${turn.progress ? ` What it said it had done: ${turn.progress}` : ""}`,
        ]
      : []),
  ].join("\n\n");
}

const list = (lines: readonly string[], none = "None."): string =>
  lines.length ? lines.map((line) => `- ${line}`).join("\n") : none;
/** A fenced block no line of `body` can close early. */
function fenced(body: string, info = ""): string {
  const longest = Math.max(
    2,
    ...[...body.matchAll(/`+/g)].map((m) => m[0].length),
  );
  const fence = "`".repeat(longest + 1);
  return `${fence}${info}\n${body}\n${fence}`;
}
/** The end of a check's output: where runners print their verdict. */
function tail(detail: string, limit: number): string {
  const trimmed = detail.trim();
  return trimmed.length > limit
    ? `…${trimmed.slice(trimmed.length - limit)}`
    : trimmed;
}

/**
 * Whose files an agent may change. A run's item owns its files exactly: items
 * run side by side and merge. An objective phase runs alone in the objective's
 * worktree and owns nothing: its files are where the plan expected the change
 * to land, a guide and not a fence.
 */
export type Scope = "owned" | "phase";
function owned(item: Item, scope: Scope): string {
  // An objective's ad-hoc phase names no files: it owns what its task needs.
  if (!item.files.length)
    return "No files are owned exclusively: change what the task needs and nothing more.";
  if (scope === "phase")
    return `No files are owned exclusively. The plan expected the change to land in ${item.files.join(", ")}: a guide, not a fence. Change whatever the phase needs, including tests and callers elsewhere that the change breaks, and nothing the phase does not ask for.`;
  return `Owned files: ${item.files.join(", ")}. Changing any other file is out of contract.`;
}
/** Where a phase reviewer places a fix: the change's own, or a follow-up. */
const phaseFixLocation = [
  "## Where a fix belongs",
  "This phase owns no files exclusively, so the fix locations work differently from the system prompt's. Use `local-code` for anything the phase's change can fix, wherever it lies: a test or caller elsewhere that the change breaks is the change's to fix. Use `another-item` only for a defect in code the change did not touch, or for work the phase does not ask for: it is reported to the user as a follow-up and never gates the phase. Never use `plan-approach` or `spec-interfaces`.",
].join("\n\n");
/** An objective phase's goal: an item built from a phase carries one. */
function goal(item: Item): string[] {
  const value = (item as Item & { goal?: unknown }).goal;
  return typeof value === "string" ? [`Goal: ${value}`] : [];
}
/**
 * The item's requirements and acceptance, the spec's binding outcome,
 * constraints, direction and the smaller-scope rule, its interfaces and
 * non-goals, and the plan's intent.
 */
function yardstick(
  spec: Spec,
  item: Item,
  plan: unknown,
  scope: Scope,
): string {
  const requirements = item.requirements.map((id) => {
    const requirement = spec.requirements.find((r) => r.id === id);
    return requirement ? `${id}: ${requirement.text}` : id;
  });
  // A phase owns nothing, so no other phase's files fence it in.
  const others = (scope === "phase" ? [] : spec.items)
    .filter(
      (other) =>
        other.id !== item.id &&
        !other.files.every((file) => item.files.includes(file)),
    )
    .map((other) => `${other.id} (${other.title}): ${other.files.join(", ")}`);
  return [
    "## Yardstick",
    contractViewNote,
    ...goal(item),
    `Requirements this item implements:\n${list(requirements)}`,
    `Acceptance checks:\n${list(item.acceptance.map((c) => `${c.id}: \`${agentCheck(c).run}\``))}`,
    ...bindingSections(spec),
    `Spec interfaces (a hard contract):\n${list(spec.interfaces, "None declared.")}`,
    `Spec non-goals:\n${list(spec.nonGoals)}`,
    planIntent(plan),
    ...(others.length
      ? [`Other work items, which own their files:\n${list(others)}`]
      : []),
  ].join("\n\n");
}
/**
 * A plan's steps, interfaces and carried objections. Its own validation
 * list is left out: checks are the controller's to run, not a reviewer's
 * to demand.
 */
function planIntent(plan: unknown): string {
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string")
      : [];
  const one = (value: unknown): string[] => {
    if (!isRecord(value)) return [];
    const objections = strings(value.objections);
    return [
      `Steps:\n${list(strings(value.steps))}`,
      `Interfaces:\n${list(strings(value.interfaces))}`,
      ...(objections.length
        ? [
            `Reconciliation objections carried on the plan; check each against the diff:\n${list(objections)}`,
          ]
        : []),
    ];
  };
  if (!Array.isArray(plan)) return ["Plan intent:", ...one(plan)].join("\n\n");
  return [
    "Plans of the items involved:",
    ...plan.flatMap((entry) =>
      isRecord(entry)
        ? [
            `### ${String(entry.id)}`,
            ...one({
              ...(isRecord(entry.plan) ? entry.plan : {}),
              objections: entry.objections,
            }),
          ]
        : [],
    ),
  ].join("\n\n");
}
function checkLines(
  commands: readonly AgentCheck[],
  checks: readonly CheckResult[],
  passedTail: number,
  failedTail: number,
): string {
  return checks
    .map((check) => {
      const run = commands.find((c) => c.id === check.id)?.run;
      const head = `### ${check.id}${run ? ` (\`${run}\`)` : ""}: ${check.ok ? "passed" : "FAILED"}`;
      const output = tail(check.detail, check.ok ? passedTail : failedTail);
      return output ? `${head}\n\n${fenced(output)}` : head;
    })
    .join("\n\n");
}
function findingLine(f: Finding): string {
  const where = fixLocation(f);
  return `${f.id} (${f.severity}, ${f.disposition}${where === "local-code" ? "" : `, fix in ${where}`}) at ${f.location}: ${f.rationale} Evidence: ${f.evidence}${f.rebuttal ? ` Rebuttal of the decline: ${f.rebuttal}` : ""}`;
}

/** An accepted red check, as a prompt names it. */
function acceptedLine(a: AcceptedCheck): string {
  return a.scope === "objective"
    ? `${a.check}: known red at the objective's base${a.entry ? ` (${a.entry})` : ""}: ${a.description ?? a.reason}`
    : `${a.check}: accepted by the user for this phase: ${a.reason}`;
}
/** The line a repair's summary says a check is red at the base too with. */
export const RED_AT_BASE = "Red at base:";
/**
 * The checks a repair's summary says fail the same way without the phase's
 * change, by check id, with what it says is red in each.
 */
export function redAtBase(summary: string): Map<string, string> {
  const named = new Map<string, string>();
  for (const match of summary.matchAll(
    /^[ \t]*(?:[-*][ \t]*)?red at base:[ \t]*`?([A-Za-z0-9][A-Za-z0-9-]*)`?[ \t]*(?:—|–|-|:)[ \t]*(.+)$/gim,
  ))
    named.set(match[1], match[2].trim());
  return named;
}

/** A finding the user declined at a ruling, as the journal recorded it. */
export interface SettledFinding {
  decline: Decline;
  /** The finding as a review last returned it. */
  finding?: Finding;
}
function settledLine({ decline, finding }: SettledFinding): string {
  const what = finding
    ? ` (${finding.severity}) at ${finding.location}: ${finding.rationale}`
    : "";
  return `${decline.finding}${what} Declined by the user: ${decline.reason}`;
}

/**
 * The review request: the subject, the yardstick, the controller's check
 * results as evidence, the previous findings, and the repair's declines: a
 * run's reviewer may rebut one, a phase's never raises one again (in a loop
 * they are medium or low, the user having ruled on the rest).
 * `used` are the finding IDs the item's earlier reviews gave out, which a
 * new finding must not take: a loop matches findings across rounds by ID.
 * `settled` are the findings the user declined at a ruling: they are listed
 * as closed, and left out of the previous findings and the repair's declines,
 * which the context still carries them in.
 * The brief is not in it: the spec already carries the objective, outcome,
 * constraints, direction and the smaller-scope rule included, and the item
 * is judged against its own share of it.
 */
export function reviewPrompt(
  context: ReviewContext,
  scope: Scope = "owned",
  settled: readonly SettledFinding[] = [],
  accepted: readonly AcceptedCheck[] = [],
  answered: readonly StageAnswer[] = [],
  used: readonly string[] = [],
): string {
  const { item } = context;
  const waived = accepted.filter((a) =>
    context.checks.some((c) => c.id === a.check && !c.ok),
  );
  const closed = new Set(settled.map((s) => s.decline.finding));
  const previous = context.previous.findings.filter((f) => !closed.has(f.id));
  const taken = used.length
    ? `An ID names one finding for the whole phase, and the controller reads a blocking finding under an earlier ID as that finding come back. Give a new finding an ID none of these used: ${used.join(", ")}.`
    : undefined;
  const declines = context.declines.filter((d) => !closed.has(d.finding));
  return [
    `# Review work item ${item.id}: ${item.title}`,
    [
      "## Subject",
      `The staged changes of work item ${item.id} against parent commit ${context.parent} (tree ${context.tree}). ${owned(item, scope)} Read surrounding code as you need; judge this diff and its tests.`,
      context.diff.trim() ? fenced(context.diff, "diff") : "The diff is empty.",
    ].join("\n\n"),
    ...(scope === "phase" ? [phaseFixLocation] : []),
    yardstick(context.spec, item, context.plan, scope),
    ...(answered.length
      ? [
          [
            "## Answered by the user",
            "The stages that built this change asked the user these questions. The answers are direction for it, binding like the contract's: judge the change with them, and never raise a finding against what an answer chose.",
            list(answered.map((a) => `${a.question} → ${a.answer}`)),
          ].join("\n\n"),
        ]
      : []),
    [
      "## Check results (evidence)",
      "The controller ran these checks itself, on exactly this staged tree, before this review. They are evidence, not requests. The controller runs the project checks again, and the merge gate, when it integrates the item; that is not this review's concern. Never raise a finding that asks for check output, a CI run or other evidence of process.",
      checkLines(context.commands, context.checks, 600, 4000) ||
        "No checks ran.",
    ].join("\n\n"),
    ...(waived.length
      ? [
          [
            "## Accepted red checks",
            "The user accepted these failures: they do not gate this change, and a failure an entry describes is never a finding. Raise a finding about one of these checks only when its output above shows a failure the entry does not describe and this change causes: that one is new, and is judged as any other finding.",
            list(waived.map(acceptedLine)),
          ].join("\n\n"),
        ]
      : []),
    ...(previous.length
      ? [
          [
            "## Previous findings",
            `Re-check each against the current diff. Keep the ID of a finding that persists; mark it fixed only when the current diff proves it.${taken ? ` ${taken}` : ""}`,
            list(previous.map(findingLine)),
          ].join("\n\n"),
        ]
      : taken
        ? [`## Finding IDs\n\n${taken}`]
        : []),
    ...(settled.length
      ? [
          [
            "## Settled by the user",
            "The user ruled on these findings and declined them. Each is settled and not open to rebuttal: never raise one again, in any wording, under any ID, at any severity, and never give its ID to another finding.",
            list(settled.map(settledLine)),
          ].join("\n\n"),
        ]
      : []),
    ...(declines.length
      ? [
          [
            "## Declined by the repair stage",
            scope === "phase"
              ? "The repair stage left these medium or low findings deliberately, with its reasons. Its declines stand: never raise one of them again, in any wording, under any ID, at any severity, and set no rebuttal. A critical or high finding is never declined this way: the user rules on it."
              : "The repair stage rejected these findings, with its reasons. Re-raise a declined finding only if its reason is wrong: keep its ID and say why in its rebuttal. Otherwise drop it, or mark a medium or low one accepted.",
            list(declines.map((d) => `${d.finding}: ${d.reason}`)),
          ].join("\n\n"),
        ]
      : []),
    "Return every finding; an empty list is a legitimate clean pass.",
  ].join("\n\n");
}

/** What a phase's repair is told when no review follows it. */
const lastPass = [
  "## No review follows",
  "The review no longer blocks this phase, and no reviewer sees what you change now: the controller runs the checks on your result and commits it. Fix or decline the medium and low findings below, and any failed check, with the smallest change that does it. Change nothing else.",
].join("\n\n");
/** What the user ruled in a loop that a phase's repair is told. */
export interface RepairRulings {
  /** The findings the user declined: closed, and not a repair's to reopen. */
  settled?: readonly SettledFinding[];
  /** The findings a repair declined and the user sent back, with the user's reason. */
  ordered?: readonly Decline[];
  /** The repair's answer has a status: it may ask the user, or call the phase unbuildable. */
  asks?: boolean;
  /** What the user answered the phase's stages so far. */
  answered?: readonly StageAnswer[];
  /** No review follows this repair: the controller checks and commits it. */
  last?: boolean;
}
/**
 * The repair request: what to resolve, in which files, against which
 * yardstick. A phase's repair may decline only a medium or low finding; its
 * decline of a critical or high one is a dispute the user rules on. It is
 * told which of its findings the user sent back, and what the user settled.
 */
export function repairPrompt(
  context: RepairContext,
  scope: Scope = "owned",
  accepted: readonly AcceptedCheck[] = [],
  rulings: RepairRulings = {},
): string {
  const { item } = context;
  const where = scope === "phase" ? "" : " in the owned files";
  // A critical or high finding cannot be accepted away: it blocks until
  // fixed, so the repair must see it whatever the reviewer marked it.
  const findings = (context.review?.findings ?? []).filter(
    (f) =>
      fixLocation(f) === "local-code" &&
      (f.disposition === "open" ||
        (f.disposition === "accepted" &&
          (f.severity === "critical" || f.severity === "high"))),
  );
  const ordered = (rulings.ordered ?? []).filter((d) =>
    findings.some((f) => f.id === d.finding),
  );
  const settled = rulings.settled ?? [];
  // A turn's own answers are among the phase's; its context alone has them
  // where nothing else was handed in.
  const answered = rulings.answered?.length
    ? rulings.answered
    : (context.answers ?? []);
  const red = (context.checks ?? []).filter((c) => !c.ok);
  const failed = red.filter((c) => !accepted.some((a) => a.check === c.id));
  const waived = accepted.filter((a) => red.some((c) => c.id === a.check));
  const task = context.conflict
    ? `Resolve the merge in progress in this worktree: ${context.conflict.source} merged into ${context.conflict.target}. Conflicted files:\n${list(context.conflict.files)}`
    : context.verification
      ? "Repair the whole-feature verification failures below."
      : `Resolve the review findings and failed checks below. The item's changes are staged against parent commit ${context.parent ?? "HEAD"}; \`git diff HEAD\` shows them.`;
  return [
    `# Repair work item ${item.id}: ${item.title}`,
    ["## Task", task, owned(item, scope)].join("\n\n"),
    ...(rulings.last ? [lastPass] : []),
    yardstick(context.spec, item, context.plan, scope),
    ...(findings.length
      ? [
          [
            "## Findings to resolve",
            scope === "phase"
              ? "Fix each, adding the tests a finding says are missing. A medium or low finding you judge incorrect you may decline with a concrete reason: your decline stands, and no later review raises the finding again. A critical or high finding is never yours to decline away: declining one disputes it, with your reason concrete and against the code, and the user rules on it before the next review, settling it or sending it back to be fixed."
              : `Fix each${where}, adding the tests a finding says are missing, or decline it with a concrete reason.`,
            list(findings.map(findingLine)),
          ].join("\n\n"),
        ]
      : []),
    ...(ordered.length
      ? [
          [
            "## Sent back by the user",
            "A repair declined these findings and the user ruled that each is to be fixed, for the reason given. Fix them: none can be declined again.",
            list(ordered.map((d) => `${d.finding}: ${d.reason}`)),
          ].join("\n\n"),
        ]
      : []),
    ...(settled.length
      ? [
          [
            "## Settled by the user",
            "The user ruled on these findings and declined them. Each is settled: change nothing for it, and never undo what it leaves in place while you fix something else.",
            list(settled.map(settledLine)),
          ].join("\n\n"),
        ]
      : []),
    ...(failed.length
      ? [
          [
            "## Failed checks",
            `The controller ran these on the staged tree and they failed. Fix the cause${where}; the controller runs every check again on your result.`,
            ...(scope === "phase"
              ? [
                  `A check that fails the same way without this phase's change, at parent commit ${context.parent ?? "HEAD"} too, predates it and is not this phase's to fix. Leave it red, and say so in your summary on a line of its own: \`${RED_AT_BASE} <check id> — <what in it is red, in stable terms: the failing rule and the items it names>\`. The user decides whether to accept it for the whole objective.`,
                ]
              : []),
            checkLines(context.commands ?? [], failed, 600, 8000),
          ].join("\n\n"),
        ]
      : []),
    ...(waived.length
      ? [
          [
            "## Accepted red checks",
            "The user accepted these failures. They are not yours to fix: leave them red, and add nothing new to what fails in them.",
            list(waived.map(acceptedLine)),
          ].join("\n\n"),
        ]
      : []),
    ...(answered.length
      ? [
          answeredSection(
            answered,
            context.answers?.length
              ? { progress: context.progress }
              : undefined,
          ),
        ]
      : []),
    ...(rulings.asks ? [`## Reaching the user\n\n${stageStatus}`] : []),
    ...(context.verification
      ? [
          [
            "## Verification",
            `The assessment names brief requirement IDs; these spec requirements carry them:\n${list(context.spec.requirements.map((r) => `${r.briefIds.join(", ")} → ${r.id}: ${r.text}`))}`,
            `Assessment of the assembled feature:\n\n${fenced(JSON.stringify(context.verification.assessment, null, 2), "json")}`,
          ].join("\n\n"),
        ]
      : []),
  ].join("\n\n");
}

/** An objective phase's review request: `reviewPrompt` in the phase's scope. */
export function phaseReviewPrompt(
  context: ReviewContext,
  settled: readonly SettledFinding[] = [],
  accepted: readonly AcceptedCheck[] = [],
  answered: readonly StageAnswer[] = [],
  used: readonly string[] = [],
): string {
  return reviewPrompt(context, "phase", settled, accepted, answered, used);
}
/** An objective phase's repair request: `repairPrompt` in the phase's scope. */
export function phaseRepairPrompt(
  context: RepairContext,
  accepted: readonly AcceptedCheck[] = [],
  rulings: RepairRulings = {},
): string {
  return repairPrompt(context, "phase", accepted, rulings);
}
/**
 * An objective phase's implement request: the phase's scope, then the agent
 * view of its context, as a run's implementer gets it.
 */
export function phaseImplementPrompt(context: {
  item: Item;
  answers?: StageAnswer[];
  progress?: string;
}): string {
  const { answers, progress, ...rest } = context;
  return [
    `# Implement phase ${context.item.id}: ${context.item.title}`,
    `## Scope\n\n${owned(context.item, "phase")}`,
    ...(answers?.length ? [answeredSection(answers, { progress })] : []),
    JSON.stringify({ context: agentContext(rest) }),
  ].join("\n\n");
}
