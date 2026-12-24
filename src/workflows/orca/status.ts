import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { SessionState } from "./objective-host.ts";
import type { ChatQuestion } from "./objective-questions.ts";
import type { Outage } from "./outage.ts";

/** The running symbol's frames; every other state has one fixed symbol. */
export const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** Where a run stands, as every Orca surface names it. */
export type RunStatusKind =
  | "running"
  | "needs-input"
  | "unobserved"
  | "interrupted"
  | "cancelling"
  | "done"
  | "blocked"
  | "failed";

export interface RunStatus {
  kind: RunStatusKind;
  /** `✓ ✕ ■ ! ?`, or the spinner's frame while running. */
  symbol: string;
  word: string;
  color: ThemeColor;
}

/**
 * The one table of run states: the footer indicator, the `o` view, `/obj
 * open`'s picker, `/obj status`, and the run-end notices all say a state with its
 * row. Green means done and nothing else; a running run is `accent`.
 */
const TABLE: Record<
  Exclude<RunStatusKind, "running">,
  Omit<RunStatus, "kind">
> = {
  "needs-input": { symbol: "!", word: "needs you", color: "warning" },
  unobserved: { symbol: "?", word: "unobserved", color: "warning" },
  interrupted: { symbol: "■", word: "interrupted", color: "warning" },
  cancelling: { symbol: "■", word: "cancelling", color: "warning" },
  done: { symbol: "✓", word: "done", color: "success" },
  blocked: { symbol: "✕", word: "blocked", color: "error" },
  failed: { symbol: "✕", word: "failed", color: "error" },
};

/** The table's row for `kind`; `frame` turns the running spinner. */
export function statusRow(kind: RunStatusKind, frame = 0): RunStatus {
  if (kind === "running")
    return {
      kind,
      symbol: SPINNER[frame % SPINNER.length] ?? "⠋",
      word: "running",
      color: "accent",
    };
  return { kind, ...TABLE[kind] };
}

/**
 * The color the footer draws Orca's indicator in, read off its leading
 * symbol: the footer strips a status's own escapes, so the indicator gets
 * its row's color back through this.
 */
export function indicatorColor(text: string): ThemeColor | undefined {
  const symbol = [...text.trimStart()][0];
  if (symbol === undefined) return undefined;
  if (SPINNER.includes(symbol)) return statusRow("running").color;
  return Object.values(TABLE).find((row) => row.symbol === symbol)?.color;
}

const PHASES: Record<string, string> = {
  Preflight: "preflight",
  Specification: "spec",
  Planning: "plan",
  Implementation: "implement",
  Verification: "verify",
};

/**
 * A stored phase as every surface shows it: `spec`, `plan`, `implement`.
 * Display only; journals and run state keep the stored name.
 */
export function phaseName(phase: string): string {
  return PHASES[phase] ?? phase.toLowerCase();
}

/** What an active phase is doing now, read off its stage events. */
export interface PhaseActivity {
  /** The stage it is in: `plan`, `implement`, `review`, `repair`, … */
  stage?: string;
  /** The review round it reached, counted from 1. */
  round?: number;
}

/**
 * `phase`'s activity in a stage journal: its stage events are keyed
 * `<phase>/…`, or `<phase>-conflict-<n>/…` for a run's conflict repair;
 * a review's key ends `review/round-<n>`, counted from 0.
 */
export function phaseActivity(
  history: readonly { type: string; data: unknown }[],
  phase: string,
): PhaseActivity {
  let stage: string | undefined;
  let round = 0;
  for (const entry of history) {
    if (entry.type !== "stage") continue;
    const { key, stage: named } = entry.data as { key: string; stage: string };
    if (key.split("/")[0]?.split("-conflict-")[0] !== phase) continue;
    stage = named;
    const review = /\/review\/round-([0-9]+)$/.exec(key);
    if (review) round = Math.max(round, Number(review[1]) + 1);
  }
  return {
    ...(stage === undefined ? {} : { stage }),
    ...(round ? { round } : {}),
  };
}

/** A build under way: a loop on a phase, or on final acceptance without one. */
export interface Build extends PhaseActivity {
  phase?: string;
  /** How many phases the plan holds. */
  total: number;
  /** Its process lives, but its lock has not beaten for a while. */
  silent?: boolean;
  /** Whose checks it waits for, to run its own. */
  waitsFor?: string;
  /** Its wait for a provider that it could not reach, or that refused to serve it. */
  outage?: Outage;
  /** It waits for its conversation to decide how it goes on, for some minutes at most. */
  decides?: boolean;
  /** What it asked the user, and waits for. */
  asks?: ChatQuestion;
}

/** The time of day of `at`, with its date when that is not today's. */
function clock(at: string): string {
  const date = new Date(at);
  const time = [date.getHours(), date.getMinutes()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString("en", { month: "short", day: "numeric" })} ${time}`;
}

/** What a build that waits for the provider says of it. */
export const outageLabel = ({ since, until }: Outage): string =>
  `waits for the connection to the provider since ${clock(since)}, tries again at ${clock(until)}`;

/** Where a build stands, the same words everywhere: `P3/6 code-review r2`. */
export function buildLabel(build: Build): string {
  const { phase, total, stage, round, silent, waitsFor, outage, decides } =
    build;
  const at =
    phase === undefined
      ? ["final acceptance"]
      : [
          `${phase}/${total}`,
          // The last stage is over while it waits.
          ...(waitsFor === undefined
            ? [stage, stage === "code-review" && round && `r${round}`]
            : []),
        ];
  const waits =
    waitsFor !== undefined
      ? `, waits for the checks of ${waitsFor}`
      : outage
        ? `, ${outageLabel(outage)}`
        : decides
          ? ", decides how to go on"
          : "";
  return `${at.filter(Boolean).join(" ")}${waits}${silent ? ", does not answer" : ""}`;
}

/** What the footer says about an objective's executor running in this session. */
export interface ExecutorIndicator extends Build {
  /** A question waits on the user. */
  waiting?: boolean;
  stopping?: boolean;
}

/**
 * The footer's indicator for an objective's executor: `⠋ orca P3/6 review`
 * for a loop, `! orca needs you` while a question waits, `■ orca stopping` once
 * asked to stop.
 */
export function executorIndicator(
  indicator: ExecutorIndicator,
  frame: number,
): string {
  if (indicator.waiting) {
    const row = statusRow("needs-input");
    return `${row.symbol} orca ${row.word}`;
  }
  if (indicator.stopping)
    return `${statusRow("cancelling").symbol} orca stopping`;
  return `${statusRow("running", frame).symbol} orca ${buildLabel(indicator)}`;
}

/** The footer's while something in this chat waits for the user's answer. */
export const QUESTION_INDICATOR = `${statusRow("needs-input").symbol} orca ${statusRow("needs-input").word}`;

/** The footer's indicator while an objective is planned in this session. */
export const PLANNING_INDICATOR = `${statusRow("running").symbol} orca planning`;

/** The same for the investigations that run. */
export const investigatingIndicator = (count: number): string =>
  `${statusRow("running").symbol} ${count} investigation${count === 1 ? "" : "s"}`;

/** What is known of an objective beside its records, for `standingOf`. */
export interface StandingFacts {
  /** The session this Pi hosts for it, the last one launched. */
  session?: {
    state: SessionState;
    over: boolean;
    up: boolean;
    /** Ended because it was asked to. */
    stopped?: boolean;
    /** Whether it is at work, and on which command of the user's. */
    busy: boolean;
    command?: string;
  };
  /** The title of the first question of that session the user can answer. */
  question?: string;
  /**
   * The last line of that session's last reply, while the user is not in its
   * room and nothing runs beside its conversation.
   */
  reply?: { says: string; read: boolean };
  build?: Build;
  /** A planning pass runs. */
  planning?: boolean;
  /** This very conversation is the objective's. */
  here?: boolean;
  /** Which other Pi owns it. */
  owner?: string;
}

/** What an objective's session does, as every surface says it. */
export interface Standing {
  /** What comes first in a list: who needs the user, then what runs. */
  rank: 0 | 1 | 2 | 3;
  symbol: string;
  word: string;
  color: ThemeColor;
  /** The question, the command, why it ended, or who owns it. */
  detail?: string;
}

/**
 * What an objective's session does. The first row of the objective, the
 * footer, the `o` view, the picker and the notices all ask this. An open
 * question needs the user whatever runs, and a reply they have not read once
 * nothing does. A build that runs is what counts beside the conversation, which
 * takes prompts meanwhile.
 */
export function standingOf(facts: StandingFacts): Standing {
  const { session, question, reply, build, planning, here, owner } = facts;
  const { symbol, word, color } = statusRow("needs-input");
  if (question !== undefined)
    return { rank: 0, symbol, word, color, detail: question };
  if (session && !session.up) {
    const { state } = session;
    if ("reason" in state) {
      if (!session.stopped && owner === undefined)
        return {
          ...{ rank: 3, symbol: "✕", color: "error" },
          word: state.name === "failed" ? "did not start" : "ended",
          detail: state.reason,
        };
    } else
      return session.over
        ? { rank: 1, symbol: "■", word: "stopping", color: "warning" }
        : { rank: 1, symbol: "●", word: "starting", color: "accent" };
  }
  if (build)
    return {
      ...{ rank: 1, symbol: "●", color: "accent" },
      word: `building ${buildLabel(build)}`,
      ...(owner === undefined ? {} : { detail: `in another Pi, ${owner}` }),
    };
  if (planning)
    return {
      ...{ rank: 1, symbol: "●", word: "planning", color: "accent" },
      ...(owner === undefined ? {} : { detail: `in another Pi, ${owner}` }),
    };
  if (owner !== undefined)
    return {
      ...{ rank: 2, symbol: "◇", color: "muted" },
      word: "in another Pi",
      detail: owner,
    };
  if (session?.up) {
    if (session.busy)
      return {
        ...{ rank: 1, symbol: "●", word: "working", color: "accent" },
        ...(session.command === undefined ? {} : { detail: session.command }),
      };
    if (!reply)
      return {
        ...{ rank: 2, symbol: "○", color: "muted" },
        word: "waits for a prompt",
      };
    return {
      ...(reply.read
        ? { rank: 2, symbol: "○", word: "your turn", color: "muted" }
        : { rank: 0, symbol, word, color }),
      ...(reply.says === "" ? {} : { detail: reply.says }),
    };
  }
  if (here)
    return { rank: 2, symbol: "○", word: "this conversation", color: "muted" };
  return { rank: 3, symbol: "·", word: "not running", color: "dim" };
}

/** `standing` in one line, with its detail. */
export const standingText = ({ word, detail }: Standing): string =>
  detail === undefined ? word : `${word}: ${detail}`;
