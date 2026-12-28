import { blockingFinding, phaseReview } from "./contracts.ts";
import {
  type Decision,
  type Ended,
  type InstalledPlan,
  intermittentAt,
  intermittentOf,
  type JournalEvent,
  type JournalPayload,
  notRunAt,
  notRunOf,
  type ObjectiveReport,
  type Verification,
} from "./objective.ts";

/**
 * What the user is told of a build: how it ended, and what it decided for them.
 * The chat, the room, the `o` view, the hub, the report and `/obj status` all
 * take the words and the order from here. Pure.
 */

export const clip = (value: string, limit = 400): string =>
  value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
const flat = (value: string): string => value.trim().replace(/\s+/g, " ");
const counted = (n: number, noun: string, more = `${noun}s`): string =>
  `${n} ${n === 1 ? noun : more}`;
/** `a, b and c`. */
const listed = (names: readonly string[]): string =>
  names.length < 2
    ? names.join()
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** What the journal has of the last build. */
export interface LastBuild {
  /** How it ended; none while it runs, or when it was cut off. */
  ended?: Ended;
  /** The decisions that were told as an earlier one ended. */
  earlier: string[];
}
/**
 * A build tells its decisions in its last message. What one could not tell, as
 * it was cut off or its session ended, the build after it tells as its own.
 */
export function lastBuildOf(
  history: readonly Pick<JournalEvent, "type" | "data">[],
): LastBuild {
  const start = history.findLastIndex((e) => e.type === "executor-started");
  const stop = history.findLastIndex((e) => e.type === "executor-stopped");
  const told = history
    .slice(0, Math.max(0, start))
    .findLastIndex(
      (e) =>
        e.type === "executor-stopped" &&
        (e.data as JournalPayload<"executor-stopped">).told,
    );
  const { ended } =
    stop > start
      ? (history[stop].data as JournalPayload<"executor-stopped">)
      : {};
  return {
    ...(ended ? { ended } : {}),
    earlier: [
      ...new Set(
        history
          .slice(0, told + 1)
          .flatMap((e) =>
            e.type === "decision" ? [(e.data as { id: string }).id] : [],
          ),
      ),
    ],
  };
}

type Own = Decision & Required<Pick<Decision, "own">>;
/** What Orca decided for the user, as they are told it. */
export interface Decided {
  /** What matters most comes first. */
  listed: Own[];
  /** One more round and nothing else: only counted. */
  routine: Own[];
  /** Those that an earlier build told. */
  earlier: readonly string[];
}
const rank = ({ own: { behavior, about, refused } }: Own): number =>
  behavior && !refused
    ? 0
    : about === "check" || about === "aside"
      ? 1
      : about === "finding"
        ? 2
        : 3;
/**
 * The decisions of Orca's own that still stand; one that the user changed is
 * theirs. Those that are `earlier` come after the others, and say so in a line.
 */
export function decidedForYou(
  decisions: readonly Decision[],
  earlier: readonly string[] = [],
): Decided {
  const own = decisions.filter((d): d is Own => d.own !== undefined);
  const routine = own.filter((d) => d.own.about === "round" && !d.own.behavior);
  const order = (d: Own) => (earlier.includes(d.id) ? 10 : 0) + rank(d);
  return {
    listed: own
      .filter((d) => !routine.includes(d))
      .sort((a, b) => order(a) - order(b)),
    routine,
    earlier,
  };
}
/** How many there are: `3, and 2 more rounds of fixes`; nothing when there is none. */
export function decidedCount({
  listed,
  routine,
}: Pick<Decided, "listed" | "routine">): string | undefined {
  const rounds = counted(
    routine.length,
    "more round of fixes",
    "more rounds of fixes",
  );
  if (!listed.length) return routine.length ? `only ${rounds}` : undefined;
  return `${listed.length}${routine.length ? `, and ${rounds}` : ""}`;
}
/** The phase that a decision was made in; none for one on a final acceptance. */
export const phaseOf = ({ source }: Pick<Decision, "source">) =>
  /^P[0-9]+(?= )/.exec(source)?.[0];
/**
 * What was decided, with what was asked where the answer alone says too little:
 * whole, or no longer than `most` and `asks`.
 */
export function choiceOf(
  decision: Decision,
  most = Number.POSITIVE_INFINITY,
  asks = most,
): string {
  const { question, options, decision: made } = decision;
  if (made === undefined) return "Set aside";
  const asked = phaseOf(decision) === undefined || !options.length;
  return `${asked ? `${clip(flat(question), asks)} → ` : ""}${clip(flat(made), most)}`;
}
/** What is said of a decision of Orca's own before the choice itself. */
export const decidedNotes = (decision: Decision): string[] =>
  [
    phaseOf(decision),
    decision.own?.refused && "nothing came of it, as the commit was refused",
    decision.own?.behavior && "changes behavior",
  ].filter((note) => typeof note === "string");
/**
 * A decision of Orca's own in one line, no part of it longer than `most`:
 * whole, what was asked too, when that is no number.
 */
export function decidedLine(
  decision: Decision,
  most = 400,
  earlier = false,
): string {
  const { id, why } = decision;
  const notes = [
    ...(earlier ? ["earlier build"] : []),
    ...decidedNotes(decision),
  ];
  return `${[id, ...notes].join(" · ")}: ${[
    choiceOf(
      decision,
      most,
      Number.isFinite(most) ? Math.min(most, 160) : most,
    ),
    ...(why ? [clip(flat(why), most)] : []),
  ].join(" · ")}`;
}
/** `lines`, at most `most` of them, and how many the report has besides. */
const some = (lines: readonly string[], most: number): string[] =>
  lines.length > most
    ? [...lines.slice(0, most), `… ${lines.length - most} more in the report`]
    : [...lines];
/** A line for each that is listed. */
export const listedLines = (
  { listed, earlier }: Decided,
  width?: number,
): string[] => listed.map((d) => decidedLine(d, width, earlier.includes(d.id)));
/** What was decided for a screen: the count, then a line each for the first `most`. */
export function decidedLines(
  decided: Decided,
  most: number,
  width: number,
): string[] {
  const count = decidedCount(decided);
  return count === undefined
    ? []
    : [
        `Decided for you: ${count}`,
        ...some(listedLines(decided, width), most).map((line) => `  ${line}`),
      ];
}

/** The records that say what a build came to. */
export interface EndRecords {
  plan?: InstalledPlan;
  report: ObjectiveReport;
  verification: Verification;
  decisions: readonly Decision[];
  lastBuild: LastBuild;
}
/** What only the build itself knows of its end. */
export interface BuildEnd {
  cause: JournalPayload<"executor-stopped">["cause"];
  /** The phase it was at, if it was at one. */
  at?: string;
  /**
   * Final acceptance is settled for the branch's tip as it is now. The records
   * have only the last one that was, of whatever tip.
   */
  settled: boolean;
}
/** An error is said, whatever was finished before it. */
const isFinished = ({ cause, settled }: BuildEnd): boolean =>
  settled && cause !== "failed";

/** What was decided in the last build, and what in those before it. */
const byBuild = ({ decisions, lastBuild: { earlier } }: EndRecords) =>
  [false, true].map((before) =>
    decidedForYou(decisions.filter((d) => earlier.includes(d.id) === before)),
  );

/** What nobody can take for verified: how much of it, and each thing in a line. */
export function unverified(
  records: Pick<EndRecords, "plan" | "report" | "verification">,
  finished: boolean,
): {
  says?: string;
  lines: string[];
} {
  const { report, verification } = records;
  const { deliverable, final } = report;
  // What is only set aside is not in the delivery, nor what was dropped.
  const dropped = (records.plan?.phases ?? []).filter((p) => p.dropped);
  const phases = report.phases.filter(
    (p) => p.commit && !dropped.some(({ id }) => id === p.id),
  );
  if (deliverable.state !== "unverified") return { lines: [] };
  // A final acceptance runs every check again, so the last word is its own.
  const judged = finished && verification.last?.passed === false;
  const red = finished
    ? []
    : phases.flatMap((p) =>
        p.checks.flatMap(({ id, passed, known }) =>
          passed || known ? [] : [{ id, phase: p.id }],
        ),
      );
  const checks = judged
    ? (final?.checks ?? [])
    : [...new Set(red.map(({ id }) => id))];
  const entries = judged ? (final?.entries ?? []) : [];
  // What only the user can clear stays open whatever passes.
  const findings = deliverable.restorable
    ? []
    : phases.flatMap((p) =>
        phaseReview({ findings: p.unresolved })
          .findings.filter(blockingFinding)
          .map((f) => `${p.id}, ${f.location}: ${f.rationale}`),
      );
  const counts = [
    ...(checks.length ? [counted(checks.length, "check")] : []),
    ...(entries.length
      ? [counted(entries.length, "point of the spec", "points of the spec")]
      : []),
  ];
  const parts = [
    ...(counts.length ? [`${listed(counts)} unverified`] : []),
    ...(findings.length
      ? [`${counted(findings.length, "finding")} left open`]
      : []),
  ];
  const lines = [
    ...(judged ? (final?.open ?? []) : []),
    ...red.map(({ id, phase }) => `Check ${id} is red in ${phase}`),
    ...findings,
  ];
  return {
    says: parts.join(", ") || "unverified",
    lines: (lines.length
      ? lines
      : [`${deliverable.phase} ${deliverable.why}`]
    ).map(flat),
  };
}

/** How a build ended. The first words say whether it finished. */
export function endOf(records: EndRecords, end: BuildEnd): Ended {
  const { cause, at } = end;
  const phases = records.plan?.phases ?? [];
  const state = phases.find((p) => p.id === at)?.state;
  const aside = phases.flatMap((p) => (p.state === "blocked" ? [p.id] : []));
  const finished = isFinished(end);
  const { says } = unverified(records, finished);
  const where = phases.every((p) => p.state === "done")
    ? " in the final acceptance"
    : state === "active"
      ? ` in ${at}`
      : state === "pending"
        ? ` before ${at}`
        : state === "done"
          ? ` after ${at}`
          : "";
  const decided = decidedCount(byBuild(records)[0]);
  const asAsked = cause === "until" && state === "done";
  const [first, ...rest] = [
    finished
      ? "Finished"
      : asAsked
        ? `Finished ${at}, as asked`
        : cause === "failed"
          ? `Stopped by an error${where}`
          : cause === "blocked"
            ? "Stopped"
            : `Stopped${where || " before it was finished"}`,
    ...(aside.length ? [`${listed(aside)} set aside`] : []),
    ...(says ? [says] : []),
  ];
  // Said wherever the end is, so that no "Finished" stands for a check that
  // did not run. It is how the acceptance was meant to go, and no warning.
  const notRun = finished ? notRunOf(records.verification).length : 0;
  // Nor for one that was red the first time it ran.
  const intermittent = finished
    ? intermittentOf(records.verification).length
    : 0;
  const all = [
    ...rest,
    ...(notRun ? [`${counted(notRun, "check")} not run`] : []),
    ...(intermittent
      ? [`${counted(intermittent, "check")} passed only when run again`]
      : []),
  ];
  return {
    says: `${first}${all.length ? `${first === "Stopped" ? ": " : ", "}${all.join(", ")}` : ""}`,
    level:
      cause === "failed"
        ? "error"
        : (finished || asAsked) && !rest.length
          ? "success"
          : "warning",
    ...(decided ? { decided } : {}),
  };
}

/** The most that a build's last message lists of what is open, and of what was decided. */
const OPEN = 5;
const LISTED = 10;
/** The longest part of a line there. */
const PART = 200;
/**
 * The message a build ends with: whoever reads nothing else knows by it what it
 * came to, what is not verified, what was decided for them and how to change it.
 */
export function endMessage(
  records: EndRecords,
  build: {
    end: BuildEnd;
    ended: Ended;
    title: string;
    branch: string;
    tip?: string;
    /** The phases it built. */
    done: readonly string[];
    /** Why it ended, and what to do. */
    reason: string;
    /** Where the report is. */
    report: string;
  },
): string {
  const { end, ended, title, branch, tip, done, reason, report } = build;
  const left = (records.plan?.phases ?? []).filter((p) => p.state !== "done");
  const waiting = left.filter((p) => p.state !== "blocked").map((p) => p.id);
  const finished = isFinished(end);
  const open = unverified(records, finished).lines.map((line) =>
    clip(line, PART),
  );
  const [decided, before] = byBuild(records);
  const told = decidedCount(before);
  const [one] = [decided, before].flatMap((d) => [...d.listed, ...d.routine]);
  const lines = decidedLines(decided, LISTED, PART);
  // Where it finished what it was to, the first line says all of it.
  const explains =
    ended.says.startsWith("Stopped") || left.length > waiting.length;
  const notRun = finished ? notRunAt(records.verification) : undefined;
  const intermittent = finished
    ? intermittentAt(records.verification)
    : undefined;
  return [
    `${ended.says} · ${title}`,
    `${branch}${tip ? ` at ${tip.slice(0, 12)}` : ""}${done.length ? ` · built ${listed(done)}` : ""}${waiting.length ? ` · still to build: ${waiting.join(", ")}` : ""}`,
    ...(explains ? [reason] : []),
    ...(open.length
      ? ["Not verified:", ...some(open, OPEN).map((line) => `  ${line}`)]
      : []),
    ...(notRun ? [clip(notRun)] : []),
    // Whole: the first line has the count, and this is where each is named.
    ...(intermittent ? [intermittent] : []),
    ...lines,
    ...(told ? [`Decided for you in earlier builds: ${told}`] : []),
    ...(one
      ? [
          `To change one, write here what you want instead, such as "${one.id}: …". Why each was decided, and what else could be, is in ${report}`,
        ]
      : open.length
        ? [`All of it is in ${report}`]
        : []),
    ...(finished && records.verification.last?.passed === false
      ? ["/obj start runs the final acceptance again"]
      : []),
  ].join("\n");
}

/**
 * What the last build decided that still stands and is no phase set aside,
 * which its own line and the build's end name: each has a notice of its own
 * in the chat that the build ran in.
 */
export const decidedNow = (records: EndRecords): Decision[] => {
  const [{ listed, routine }] = byBuild(records);
  return [...listed, ...routine].filter((d) => d.state !== "open");
};
/**
 * What the row of a build's last message says until it is opened: its first
 * line, which is how it ended, and what is wrong: why it stopped and what goes
 * on from there, and how a failed final acceptance is run again. Nothing of
 * what was decided but how much, and that only unless the rows of the
 * decisions say it (`counted`). Whatever else `message` has is for the opened
 * row.
 */
export function endClosed(
  message: string,
  records: EndRecords,
  build: { end: BuildEnd; reason: string; counted: boolean },
): string {
  const { end, reason, counted: told } = build;
  const [first = ""] = message.split("\n");
  const aside = (records.plan?.phases ?? []).some((p) => p.state === "blocked");
  const count = told ? undefined : decidedCount(byBuild(records)[0]);
  const verified = records.verification.last?.passed === true;
  return [
    // The model is told no more than that it finished: it has the report.
    verified && first.startsWith("Finished · ")
      ? first.replace("Finished", "Finished, verified")
      : first,
    // As `endMessage` says it: where it finished what it was to, the first line says all.
    ...(first.startsWith("Stopped") || aside ? [reason] : []),
    ...(isFinished(end) && records.verification.last?.passed === false
      ? ["/obj start runs the final acceptance again"]
      : []),
    ...(count ? [`Decided for you: ${count}`] : []),
  ].join("\n");
}

/**
 * What the conversation is told as a build ended. The chat has how it ended
 * and only how many decisions it made, so the model is to tell them
 * (`conversation.md`, After a build ended).
 */
export const endRequest = ({ says, decided }: Ended, reason: string): string =>
  `The build ended: ${says}. ${reason}${decided ? `. It decided for the user (${decided}), and the chat shows them only that number: in your next reply, tell them as "After a build ended" says` : ""}`;
