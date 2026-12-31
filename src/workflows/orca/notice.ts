import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  announce,
  type NoticeData,
  type NoticeLevel,
  type RowSource,
} from "../../core/notice/api.ts";
import { ONE_DARK } from "../../core/theme/api.ts";
import { quotedWords } from "./documents.ts";
import type { Objective } from "./objective.ts";

/**
 * Orca's voice: magenta, else pi's custom message purple, so the mode box
 * and every Orca line in the chat read as one.
 */
export const ORCA: RowSource = {
  name: "Orca",
  color: { hue: ONE_DARK.magenta, fallback: "customMessageLabel" },
};

/**
 * The objective's voice: what `/obj` and the `obj_*` tools say has this
 * label, in Orca's color, while `ORCA` stays with the repository: the stale
 * host, and what a chat already has. What sets a repository up and fixes it
 * speaks as `HEALTH` (`health-runner.ts`).
 */
export const OBJECTIVE: RowSource = {
  name: "Obj",
  color: ORCA.color,
};

/** The voice of the hub, in the conversation of an objective it writes to. */
export const HUB: RowSource = { name: "Hub", color: ORCA.color };

/**
 * The entry type of Orca's repository-level outcomes in the transcript. Kept
 * registered as it is: sessions persist its entries, objective ones
 * included from before `OBJ_NOTICE`.
 */
export const ORCA_NOTICE = "orca:notice";

/**
 * Records a lasting repository-level Orca outcome in the transcript. `more`
 * is what its row goes by: `closed`, the less it says until it is opened.
 */
export function orcaNotice(
  pi: ExtensionAPI,
  text: string,
  level: NoticeLevel = "info",
  more: Pick<NoticeData, "closed"> = {},
): void {
  announce(pi, ORCA_NOTICE, text, level, undefined, more);
}

/** What a message that has a context loaded keeps for its row. */
export interface ContextDetails {
  summary: string;
  /** What the row says besides once it is opened. */
  more?: string;
  /** Whether it tells of something that went wrong. */
  level?: NoticeLevel;
}

/** The entry type of an objective's lasting outcomes in the transcript. */
export const OBJ_NOTICE = "obj:notice";

/** What a notice of an objective may keep beside what every notice has. */
export interface ObjectiveNotice extends NoticeData {
  /**
   * The decision of a build that it tells, by its id (`D8`): with the
   * finished phases around it, it is one row (`phase-rows.ts`).
   */
  decision?: string;
  /** The one whose place it took: a row that has both says this one alone. */
  replaces?: string;
}

/**
 * Records a lasting outcome of an objective in the transcript. `more` is what
 * its row goes by: `closed`, the less it says until it is opened, `decision`
 * and `replaces`.
 */
export function objNotice(
  pi: ExtensionAPI,
  text: string,
  level: NoticeLevel = "info",
  id?: string,
  more: Pick<ObjectiveNotice, "closed" | "decision" | "replaces"> = {},
): void {
  announce(pi, OBJ_NOTICE, text, level, id, more);
}

/** Whether the session has the objective notice `id`. */
export function objNoticed(ctx: ExtensionContext, id: string): boolean {
  return ctx.sessionManager
    .getEntries()
    .some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === OBJ_NOTICE &&
        (entry.data as NoticeData).id === id,
    );
}

/**
 * Whether the chat shows the objective notice `id` now: not one of a branch
 * that `/tree` left, nor one that a compaction took out of it.
 */
export function objShown(ctx: ExtensionContext, id: string): boolean {
  const session = ctx.sessionManager;
  // A session without a chat of its own has only what was written.
  const shown = session.buildContextEntries?.() ?? session.getEntries();
  return shown.some(
    (entry) =>
      entry.type === "custom" &&
      entry.customType === OBJ_NOTICE &&
      (entry.data as NoticeData).id === id,
  );
}

/**
 * The objective's lasting chat lines, one shape whichever executor wrote
 * them: that it was made, a phase done or blocked, and a plan that is built, whose title and
 * phases are its detail.
 */
export const objectiveLines = {
  /** `more` is what is still in its way, which its first line says too. */
  created: (
    { title, branch, worktree }: Objective,
    more: readonly string[] = [],
  ) =>
    `${["Created", title, ...more].join(" · ")}\n${branch} · worktree ${path.basename(worktree)}`,
  phaseDone: (phase: { id: string; title: string }, commit: string) =>
    `${phase.id} done · ${commit.slice(0, 12)} · ${phase.title}`,
  phaseBlocked: (
    phase: { id: string; title: string },
    decision: string,
    question?: string,
  ) =>
    `${phase.id} blocked on ${decision} · ${phase.title}${question ? `\n${question}` : ""}`,
  /** A plan the user approved, once its build has started. */
  planBuilding: (
    title: string,
    proposal: number,
    phases: readonly { id: string; title: string }[],
    /** The approval they gave before there was a plan, and the serious findings of its review that stand open. */
    ahead?: { words: string; serious: readonly string[] },
  ) =>
    [
      `Building plan ${proposal} · ${phases.length} phase${phases.length === 1 ? "" : "s"}${
        ahead
          ? ` · as you said before it was ready: ${quotedWords(ahead.words)}`
          : ""
      }`,
      ...(ahead?.serious.length
        ? [
            `! ${ahead.serious.length} serious finding${ahead.serious.length === 1 ? " of its review stands" : "s of its review stand"} open. /obj stop now ends the build.`,
            ...ahead.serious.map((one) => `- ${one}`),
          ]
        : []),
      title,
      ...phases.map((p) => `${p.id} ${p.title}`),
    ].join("\n"),
};
