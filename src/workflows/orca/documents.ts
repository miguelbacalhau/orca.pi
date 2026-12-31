import { plainText, wordsCapped } from "../../core/layout/api.ts";
import { formatUsage } from "../../core/subagents/api.ts";
import { runsOn } from "../../session/spawn/api.ts";
import type { Command } from "./contracts.ts";
import {
  type BaselineEntry,
  type Decision,
  type Executor,
  type InstalledPlan,
  inForce,
  intermittentAt,
  intermittentOf,
  keptPhases,
  notRunAt,
  type Objective,
  type ObjectiveReport,
  type ObjectiveState,
  type Phase,
  type PlanDraft,
  type ReportPhase,
  type Spike,
  saveFailure,
  spikeMark,
  staleDesign,
  staleDesignLine,
  takenFollowUps,
  type Verification,
  verdict,
  verificationLine,
} from "./objective.ts";
import {
  choiceOf,
  type Decided,
  decidedCount,
  decidedForYou,
  decidedLines,
  decidedNotes,
  deliverySays,
  finalGroups,
  type LastBuild,
  phaseOf,
} from "./outcome.ts";

/** At most `most` of `names`, and how many more there are. */
export const few = (names: readonly string[], most: number): string =>
  names.length > most
    ? `${names.slice(0, most).join(", ")} and ${names.length - most} more`
    : names.join(", ");

/**
 * The objective's Markdown documents, rendered from its records on every
 * write and only ever read. Pure: each takes the records it shows.
 */

const short = (sha: string): string => sha.slice(0, 7);
function list(entries: readonly string[], none = "None."): string {
  return entries.length ? entries.map((e) => `- ${e}`).join("\n") : none;
}
function section(title: string, body: string): string {
  return `## ${title}\n\n${body}\n`;
}
/** A command as a shell line, quoting the arguments that need it. */
export function commandLine(command: Command): string {
  const quote = (arg: string) =>
    /^[A-Za-z0-9_./:=@%+,-]+$/.test(arg) ? arg : JSON.stringify(arg);
  return [command.command, ...command.args].map(quote).join(" ");
}
/** Words that bash or sh runs itself, or reads as syntax, where a command begins. */
const SHELL_WORDS = new Set(
  ". : [ alias bg bind break builtin caller case cd command compgen complete compopt continue coproc declare dirs disown do done echo elif else enable esac eval exec exit export false fc fg fi for function getopts hash help history if in jobs kill let local logout mapfile popd printf pushd pwd read readarray readonly return select set shift shopt source suspend test then time times trap true type typeset ulimit umask unalias unset until wait while".split(
    " ",
  ),
);
/**
 * What a command is, exactly: two that have the same one start the same
 * executable with the same arguments, and checks all run in one directory and
 * environment. A shell given one command of plain words does no more than
 * start that, as a repository's checks are given to it (`toCommand`), so it is
 * read as the words. Any other line of a shell is only itself. What a start file
 * of the user's own (`BASH_ENV`) does before the line is not looked at.
 */
export function commandIdentity({ command, args }: Command): string {
  const [flag, line, ...rest] = args;
  if (
    ["bash", "sh"].includes(command) &&
    flag === "-c" &&
    line !== undefined &&
    !rest.length
  ) {
    const words = line.replace(/^[ \t]+|[ \t]+$/g, "").split(/[ \t]+/);
    if (
      words.every((word) => /^[A-Za-z0-9_./:@%+,=-]+$/.test(word)) &&
      !words[0].includes("=") &&
      !SHELL_WORDS.has(words[0])
    )
      return JSON.stringify(words);
  }
  return JSON.stringify([command, ...args]);
}
/**
 * What a command runs, the same whether a shell is given its line or not. It
 * drops quotes and spaces, so two may read alike and not be the same: for
 * holding a check back, never for sharing a result (`commandIdentity`).
 */
export function commandRun(command: Command): string {
  const [flag, line, ...rest] = command.args;
  const shell = ["bash", "sh"].includes(command.command) && flag === "-c";
  return (
    shell && line !== undefined && !rest.length
      ? line
      : [command.command, ...command.args].join(" ")
  )
    .trim()
    .replace(/\s+/g, " ");
}

export function renderObjective(objective: Objective): string {
  const archive = objective.archive;
  const archived = !archive
    ? ""
    : archive.outcome === "landed"
      ? `Archived: landed, ${archive.at}\n`
      : `Archived: set aside, ${archive.at}${archive.ref ? `; tip kept at \`${archive.ref}\`` : ""}\n`;
  return [
    `# ${objective.title}\n`,
    `Objective \`${objective.key}\` · branch \`${objective.branch}\` · worktree \`${objective.worktree}\`\n` +
      `Base: \`${objective.base.ref}\` (${short(objective.base.commit)}) · created ${objective.createdAt}\n${archived}`,
    section("Idea", objective.idea),
  ].join("\n");
}

/**
 * `spec.md`: what the objective is to deliver and how, as the discussion
 * wrote it. Phases cite its requirements, constraints and design points.
 */
const evidenceLine = (entry: { evidence?: string[] }): string =>
  entry.evidence?.length ? `\n\nEvidence: ${entry.evidence.join(", ")}` : "";
export function renderSpec(objective: Objective): string {
  return [
    `# Spec: ${objective.title}\n`,
    section("Outcome", objective.outcome || "Not written yet."),
    section(
      "Requirements",
      list(
        objective.requirements.map((r) => `${r.id}: ${r.text}`),
        "None yet.",
      ),
    ),
    section("Non-goals", list(objective.nonGoals)),
    section(
      "Constraints",
      list(objective.constraints.map((c) => `${c.id}: ${c.text}`)),
    ),
    section(
      "Design",
      objective.design.length
        ? objective.design
            .map(
              (g) => `### ${g.id}: ${g.title}\n\n${g.text}${evidenceLine(g)}`,
            )
            .join("\n\n")
        : "None yet.",
    ),
  ].join("\n");
}

/** `spikes/S<n>.md`: one spike's question and what it found. */
export function renderSpike(spike: Spike): string {
  const failed = saveFailure(spike);
  const verdict = `Verdict: ${spike.verdict ?? "inconclusive"}`;
  const state =
    spike.state === "running"
      ? spike.turns
        ? `Running another turn · ${verdict}`
        : "Running"
      : spike.state === "abandoned"
        ? `Abandoned: ${spike.error ?? "no reason recorded"}`
        : spike.state === "waiting"
          ? `Waits for your judgement · ${verdict}`
          : verdict;
  const ended = spike.state === "done" || spike.state === "abandoned";
  return [
    `# Spike ${spike.id}\n`,
    `${state} · ${spike.minutes} min timebox · at ${short(spike.commit)}${spike.runs ? ` · ${runsOn(spike.runs)}` : ""}\n`,
    ...(spike.state === "waiting" && spike.worktree && !spike.preparing
      ? [
          `Look at it in ${spike.worktree}. What you want changed continues it; what you make of it ends it, and removes that worktree.\n`,
        ]
      : []),
    ...(spike.state !== "abandoned" && spike.turns && spike.error
      ? [
          `Its last turn came to nothing (${spike.error}): this is what it had found before.\n`,
        ]
      : []),
    ...(ended && spike.judge && !spike.judgement
      ? ["It was ended without your judgement.\n"]
      : []),
    ...(ended && spike.worktree
      ? [
          spike.undrained
            ? `Its scratch worktree is kept, because its processes could not be ended (${spike.undrained}): remove ${spike.worktree} once they are gone${failed ? `. Its code could not be saved (${failed}): removing it gives the code up` : spike.ref ? "" : ", and once its code is saved, which the next spike or an archive does then"}\n`
            : failed
              ? `Its scratch worktree is kept, because its code could not be saved (${failed}): ${spike.worktree}\n`
              : `Its scratch worktree is not removed yet: ${spike.worktree}\n`,
        ]
      : []),
    ...(!ended && failed
      ? [`Its code could not be saved yet (${failed}).\n`]
      : []),
    ...(spike.ref
      ? [
          (failed && spike.worktree) || spike.refEarlier
            ? `An earlier state of its code is kept on ${spike.ref}, for reference only: git show ${spike.ref}\n`
            : `Its code is kept on ${spike.ref}, for reference only: git show ${spike.ref}\n`,
        ]
      : []),
    section("Question", spike.question),
    ...(spike.judgement ? [section("Your judgement", spike.judgement)] : []),
    ...(spike.answer ? [section("Answer", spike.answer)] : []),
    ...(spike.look ? [section("Look", spike.look)] : []),
    ...(spike.state === "running" && !spike.turns
      ? []
      : [
          section("Tried", list(spike.tried)),
          section("Learned", list(spike.learned)),
          section("Limits", list(spike.limits)),
          ...(spike.faked?.length ? [section("Faked", list(spike.faked))] : []),
        ]),
    ...(spike.feedback?.length
      ? [section("Your feedback", list(spike.feedback))]
      : []),
  ].join("\n");
}

const DECIDED_BY: Record<NonNullable<Decision["own"]>["by"], string> = {
  conversation: "in the conversation",
  default: "by default",
  agent: "by the agent that builds the phase",
};
function renderDecision(d: Decision): string {
  return [
    `### ${d.id}: ${d.question}`,
    `Source: ${d.source}`,
    ...(d.options.length ? [`Options:\n${list(d.options)}`] : []),
    ...(d.decision ? [`Decision: ${d.decision}`] : []),
    ...(d.own
      ? [
          `${d.state === "open" ? "Set aside" : "Decided"} by Orca, ${DECIDED_BY[d.own.by]}${d.own.behavior ? "; it changes behavior" : ""}.`,
        ]
      : []),
    ...(d.own?.replaced ? [`Replaced by ${d.own.replaced}.`] : []),
    ...(d.why ? [`Why: ${d.why}`] : []),
    ...(d.evidence?.length ? [`Evidence: ${d.evidence.join(", ")}`] : []),
  ].join("\n\n");
}
export function renderDecisions(decisions: readonly Decision[]): string {
  const group = (title: string, state: Decision["state"]) => {
    const entries = decisions.filter((d) => d.state === state);
    return section(
      title,
      entries.length ? entries.map(renderDecision).join("\n\n") : "None.",
    );
  };
  return [
    "# Decisions\n",
    group("Open", "open"),
    group("Decided", "decided"),
    group("Deferred", "deferred"),
  ].join("\n");
}

/** `dropped by D5`, of a phase that a decision dropped. */
export const droppedBy = ({ dropped }: Pick<Phase, "dropped">): string =>
  `dropped by ${dropped}`;
/** How many of `phases` are done, and beside them how many were dropped. */
export function phaseCounts(phases: readonly Phase[]): {
  done: number;
  total: number;
  /** `, 1 dropped`, or nothing. */
  dropped: string;
} {
  const kept = keptPhases({ phases });
  const dropped = phases.length - kept.length;
  return {
    done: kept.filter((p) => p.state === "done").length,
    total: kept.length,
    dropped: dropped ? `, ${dropped} dropped` : "",
  };
}
export function executorLabel(executor: Executor): string {
  return executor.kind;
}
/** A phase's row mark: `✓ done <sha>`, `– dropped by D5`, `● active`, `◌ pending`, `✕ blocked on D7`. */
export function phaseMark(phase: Phase): string {
  if (phase.dropped) return `– ${droppedBy(phase)}`;
  switch (phase.state) {
    case "done":
      return `✓ done${phase.commit ? ` ${short(phase.commit)}` : ""}`;
    case "active":
      return `● active${phase.executor ? ` · ${executorLabel(phase.executor)}` : ""}`;
    case "blocked":
      return `✕ blocked on ${phase.blockedOn}`;
    default:
      return "◌ pending";
  }
}
function renderPhase(phase: Phase): string {
  const realizes = [...phase.requirements, ...phase.decisions, ...phase.design];
  return [
    `### ${phase.id}: ${phase.title}`,
    `${phaseMark(phase)}${phase.source === "loop" ? " · ad hoc" : phase.source === "verify" ? " · fix, from final acceptance" : ""}`,
    phase.goal,
    `Depends on: ${phase.dependencies.join(", ") || "nothing"}`,
    `Realizes: ${realizes.join(", ") || "nothing cited"}`,
    `Files:\n${list(
      phase.files.map((f) => `\`${f}\``),
      "None named.",
    )}`,
    `Acceptance:\n${list(phase.acceptance.map((c) => `\`${c.id}\`: \`${commandLine(c)}\``))}`,
    ...(phase.retires?.length && !phase.dropped
      ? [
          `Retires, so that nothing in this objective runs it once the phase is done:\n${list(phase.retires.map((r) => `\`${r.check}\` (\`${commandLine({ id: r.check, command: r.ran[0], args: r.ran.slice(1), timeout: 0 })}\`): ${r.why}`))}`,
        ]
      : []),
  ].join("\n\n");
}
/**
 * `phases.md`: the installed plan, or a proposal the user is shown.
 * `title` names which one it is.
 */
export function renderPhases(
  plan: PlanDraft | InstalledPlan | undefined,
  title = "Phases",
): string {
  if (!plan) return `# ${title}\n\nNo plan installed yet.\n`;
  const header =
    "installedAt" in plan
      ? `Installed ${plan.installedAt} from proposal ${plan.proposal}.\n`
      : "Proposed; not installed.\n";
  const counts = phaseCounts(plan.phases);
  const cited = (entries: PlanDraft["constraints"]) =>
    list(entries.map((e) => `${e.text} (${e.cites.join(", ")})`));
  return [
    `# ${title}\n`,
    header,
    section(
      "Phases",
      `${counts.total} phases: ${counts.done} done${counts.dropped}.\n\n${plan.phases.map(renderPhase).join("\n\n")}`,
    ),
    section("Interfaces", list(plan.interfaces)),
    section("Constraints", cited(plan.constraints)),
    section("Direction", cited(plan.direction)),
    section("Assumptions", list(plan.assumptions)),
    section("Risks", list(plan.risks)),
    section(
      "Final acceptance",
      list(
        plan.finalAcceptance.map((c) => `\`${c.id}\`: \`${commandLine(c)}\``),
      ),
    ),
  ].join("\n");
}

export interface ReportSources {
  objective: Objective;
  decisions: readonly Decision[];
  plan?: InstalledPlan;
  /** The checks accepted as red at the objective's base. */
  baseline?: readonly BaselineEntry[];
  /** Where the final acceptance stands; said once every phase is done. */
  verification?: Verification;
  lastBuild?: LastBuild;
}
/** What was decided for the user, whole: the choice, why, what else could be, and where it went. */
function renderDecided({ listed, routine }: Decided): string {
  const entry = (d: Decided["listed"][number]) => {
    const { own, why, question, options } = d;
    const notes = decidedNotes(d).join(", ");
    const choice = choiceOf(d);
    return [
      `- **${d.id}**${notes ? ` (${notes})` : ""} ${choice}`,
      // Of the others the choice has it.
      ...(phaseOf(d) && (options.length || d.state === "open")
        ? [`About: ${question}`]
        : []),
      ...(why ? [`Why: ${why}`] : []),
      ...(own.instead.length ? [`Not taken: ${own.instead.join("; ")}`] : []),
      ...(own.commit
        ? [`In commit ${short(own.commit)}`]
        : own.ref
          ? [`Its work is on \`${own.ref}\``]
          : []),
    ]
      .map((line) => line.replace(/\s+/g, " "))
      .join("\n  - ");
  };
  return [
    ...(listed.length ? [listed.map(entry).join("\n")] : []),
    ...(routine.length
      ? [
          `${listed.length ? "And " : ""}${decidedCount({ listed: [], routine })}: ${routine.map((d) => d.id).join(", ")}.`,
        ]
      : []),
  ].join("\n\n");
}
/** What the report opens with, those of the last build first. */
function decidedSection(
  decisions: readonly Decision[],
  earlier: readonly string[] = [],
): string[] {
  const count = decidedCount(decidedForYou(decisions));
  if (count === undefined) return [];
  const [now, before] = [false, true].map((told) =>
    renderDecided(
      decidedForYou(decisions.filter((d) => earlier.includes(d.id) === told)),
    ),
  );
  return [
    section(
      "Decided for you",
      [
        `Decided while it was built, without asking you: ${count}. To change one, say in the objective's conversation what you want instead.`,
        ...(now ? [now] : []),
        ...(before ? [`In earlier builds:\n\n${before}`] : []),
      ].join("\n\n"),
    ),
  ];
}
/** A check's mark in a phase line: `lint ✓`, `test ✕`, and why a red one was let through. */
function checkMark(check: ReportPhase["checks"][number]): string {
  if (check.passed) return `${check.id} ✓`;
  if (check.known) return `${check.id} ✕ (known red at base: ${check.known})`;
  return `${check.id} ✕${check.accepted ? " (accepted for this phase)" : ""}`;
}
function outputLinks(outputs?: Array<{ check: string; directory: string }>) {
  return (outputs ?? []).map((o) => `[${o.check} output](<${o.directory}>)`);
}
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
export function renderReport(
  report: ObjectiveReport,
  {
    objective,
    decisions,
    plan,
    baseline = [],
    verification,
    lastBuild,
  }: ReportSources,
): string {
  const settled = plan?.phases.every((p) => p.state === "done") ?? false;
  const judged = (verification?.failure ?? verification?.last)?.commit;
  // Beside the line that says how the acceptance went, and never in it.
  const notRun = settled ? notRunAt(verification, true) : undefined;
  // So is a check that passed on its second run: "verified" alone would
  // call it cleanly passed. The link is to all that its first run printed.
  // Also of an acceptance that failed and whose fix phase is still to
  // build, where nothing else here speaks of it.
  const assessed = settled ? undefined : verification?.failure;
  const word = verdict(report, verification);
  // A saved document cannot follow the branch: it names the commit it speaks of.
  const named = judged !== undefined && ["verified", "failed"].includes(word);
  const deliverable = named
    ? `${word} on ${short(judged)}`
    : deliverySays({ plan, report, verification });
  // And wherever that verdict is still said, as while a phase added since
  // has not begun.
  const intermittent =
    settled || assessed || named
      ? intermittentAt(verification, true)
      : undefined;
  const title = new Map((plan?.phases ?? []).map((p) => [p.id, p.title]));
  const gone = new Map(
    (plan?.phases ?? []).flatMap((p) =>
      p.dropped ? [[p.id, droppedBy(p)] as const] : [],
    ),
  );
  const phases = report.phases.map((p) => {
    return [
      `### ${p.id}${title.has(p.id) ? ` ${title.get(p.id)}` : ""} (${executorLabel(p.executor)})${p.commit ? ` ${short(p.commit)}` : ""}${gone.has(p.id) ? ` · ${gone.get(p.id)}` : ""}`,
      ...(gone.has(p.id)
        ? [
            "No part of the delivery: what is below is of the work as it was built.",
          ]
        : []),
      `Decisions: ${p.decisions.join(", ") || "none"}`,
      `Review rounds: ${p.rounds} · fix turns: ${p.repairs}${
        p.implementer
          ? ` · implementer: ${plural(p.implementer.sessions, "session")}, ${plural(p.implementer.turns, "turn")}`
          : ""
      }`,
      `Checks: ${p.checks.map(checkMark).join(", ") || "none recorded"}`,
      ...outputLinks(p.outputs),
      `Declines:\n${list(
        p.declines.map((x) => `${x.finding}: ${x.reason}`),
        "None.",
      )}`,
      `Unresolved findings:\n${list(
        p.unresolved.map(
          (f) => `${f.id} (${f.severity}) ${f.location} — ${f.rationale}`,
        ),
        "None.",
      )}`,
      ...(p.usage ? [`Usage: ${formatUsage(p.usage)}`] : []),
    ].join("\n\n");
  });
  const question = new Map(decisions.map((x) => [x.id, x.question]));
  const blocked = (plan?.phases ?? [])
    .filter((p) => p.state === "blocked")
    .map(
      (p) =>
        `${p.id} ${p.title}: waits on ${p.blockedOn}${question.has(p.blockedOn ?? "") ? ` (${question.get(p.blockedOn ?? "")})` : ""}`,
    );
  const taken = takenFollowUps(report.followUps, decisions);
  const open = report.followUps.filter((f) => !taken.has(f.id));
  const takenLines = report.followUps
    .filter((f) => taken.has(f.id))
    .map(
      (f) => `${f.id}, taken by ${taken.get(f.id)}: ${f.text} (${f.source})`,
    );
  return [
    `# Report: ${objective.title}\n`,
    ...(lastBuild?.ended ? [`The last build: ${lastBuild.ended.says}\n`] : []),
    ...decidedSection(decisions, lastBuild?.earlier),
    "## Delivery\n",
    `Deliverable \`${objective.branch}\`: ${deliverable}\n`,
    ...(verification && settled
      ? [`Final acceptance: ${verificationLine(verification)}\n`]
      : []),
    ...(notRun ? [`${notRun}\n`] : []),
    ...(intermittent
      ? [
          `${assessed ? `Final acceptance failed on ${short(assessed.commit)}. ` : ""}${intermittent}\n`,
          ...intermittentOf(verification).map(
            (c) => `[${c.id} first run](<${c.output}>)`,
          ),
        ]
      : []),
    ...outputLinks(verification?.outputs),
    ...(report.final && finalGroups(report.final).length
      ? [
          section(
            `Open at final acceptance on ${short(report.final.commit)}`,
            finalGroups(report.final)
              .map(({ title, lines }) => `${title}:\n\n${list(lines)}`)
              .join("\n\n"),
          ),
        ]
      : []),
    ...(report.final?.notes?.length
      ? [
          section(
            `Noted at final acceptance on ${short(report.final.commit)}`,
            list(report.final.notes),
          ),
        ]
      : []),
    ...(report.takenOut?.length
      ? [section("Taken out of the worktree", list(report.takenOut))]
      : []),
    section("Phases", phases.length ? phases.join("\n\n") : "None built yet."),
    section("Blocked", list(blocked)),
    ...(baseline.length
      ? [
          section(
            "Known red at base",
            list(
              baseline.map(
                (b) =>
                  `${b.id} \`${b.check}\`: ${b.description} — ${b.reason} (${b.source})`,
              ),
            ),
          ),
        ]
      : []),
    section(
      "Follow-ups",
      `${list(open.map((f) => `${f.id}: ${f.text} (${f.source})`))}${
        takenLines.length ? `\n\nTaken by a decision:\n${list(takenLines)}` : ""
      }`,
    ),
  ].join("\n");
}

export interface DigestSources {
  objective: Objective;
  decisions: readonly Decision[];
  plan?: InstalledPlan;
  /** The pending proposal's number, if any. */
  proposal?: number;
  /** Where the final acceptance stands; said once every phase is done. */
  verification?: Verification;
  spikes?: readonly Spike[];
  lastBuild?: LastBuild;
  ahead?: { words: string; limits: readonly string[] };
}
/** The user's own words as a line quotes them back: short, and on that line. */
export const quotedWords = (words: string): string =>
  `“${wordsCapped(plainText(words).replace(/\s+/g, " ").trim(), QUOTED)}”`;
const QUOTED = 120;
/** The phase a build is to stop after, where these are what it may not go past. */
export const limitSays = (limits: readonly string[]): string =>
  `${limits.join(" or ")}${limits.length > 1 ? ", whichever comes first in the plan" : ""}`;
/** The same as the end of a sentence; nothing without one. */
export const upTo = (limits: readonly string[]): string =>
  limits.length ? `, up to ${limitSays(limits)}` : "";
/** Where a build that runs stops now that the user said so: at the end of the plan without a phase. */
export const movedSays = (until: string | undefined): string =>
  `The build goes on · ${until === undefined ? "to the end of the plan" : `it stops after ${until}`}`;
/** That an approval in advance stands, on which of the user's words, and what comes of it. */
export const aheadSays = (
  { words, limits }: { words: string; limits: readonly string[] },
  whose: "your" | "their" = "your",
): string =>
  `Approved in advance, on ${whose} word ${quotedWords(words)}: the next plan is built as soon as it is ready${upTo(limits)}`;
/** The most decisions of Orca's own that a digest lists, and the longest part of one. */
const DECIDED = 5;
const PART = 100;
/**
 * The objective at a glance, as `/obj open` and `/obj status` print it and
 * the conversation reads it: identity and state, how the last build ended and
 * what was decided for the user, the discussion's coverage, every phase's
 * mark, and the open decisions.
 */
export function renderDigest(
  {
    objective,
    decisions,
    plan,
    proposal,
    verification,
    spikes = [],
    lastBuild,
    ahead,
  }: DigestSources,
  state: ObjectiveState,
  /** Live phase marks by id, in place of the recorded ones. */
  marks?: ReadonlyMap<string, string>,
  /**
   * For a model, which writes the lists by their ids: each count of the
   * scope with the ids it stands for. A person reads the counts alone.
   */
  forModel = false,
): string {
  const count = (n: number, noun: string) =>
    `${n} ${noun}${n === 1 ? "" : "s"}`;
  const ids = (entries: readonly { id: string }[]) =>
    forModel && entries.length
      ? ` (${entries.map((e) => e.id).join(", ")})`
      : "";
  const open = decisions.filter((d) => d.state === "open");
  const phases = plan?.phases ?? [];
  const { done, total, dropped } = phaseCounts(phases);
  return [
    `${objective.title} · ${state}`,
    `${objective.branch} from ${objective.base.ref} (${short(objective.base.commit)}) · ${objective.worktree}`,
    ...(lastBuild?.ended ? [`Last build: ${lastBuild.ended.says}`] : []),
    ...decidedLines(
      decidedForYou(decisions, lastBuild?.earlier),
      DECIDED,
      PART,
    ),
    `Outcome: ${objective.outcome || "not written yet"}`,
    `Scope: ${count(objective.requirements.length, "requirement")}${ids(objective.requirements)}, ${count(objective.constraints.length, "constraint")}${ids(objective.constraints)}, ${count(objective.nonGoals.length, "non-goal")}, ${count(objective.design.length, "design point")}${ids(objective.design)}`,
    `Decisions: ${open.length} open, ${inForce(decisions).filter((d) => d.state === "decided").length} decided, ${decisions.filter((d) => d.state === "deferred").length} deferred`,
    ...open.map((d) => `  ${d.id}: ${d.question}`),
    ...(spikes.length ? [`Spikes: ${spikes.map(spikeMark).join(", ")}`] : []),
    plan
      ? `Phases: ${done}/${total} done${dropped}`
      : "Phases: no plan installed",
    ...phases.map(
      (p) => `  ${p.id} ${p.title} · ${marks?.get(p.id) ?? phaseMark(p)}`,
    ),
    ...(plan ? staleDesign(plan, objective.design) : []).map(
      (s) => `  ${staleDesignLine(s)}: replan`,
    ),
    ...(verification && total > 0 && done === total
      ? [
          `Final acceptance: ${verificationLine(verification)}`,
          ...[notRunAt(verification) ?? []].flat(),
          ...[intermittentAt(verification) ?? []].flat(),
        ]
      : []),
    ...(proposal !== undefined
      ? [
          `Proposed plan ${proposal} is not installed; /obj start builds it while it waits, or plans again when the objective changed`,
        ]
      : []),
    ...(ahead ? [aheadSays(ahead, forModel ? "their" : "your")] : []),
  ].join("\n");
}
