import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  announce,
  type NoticeLevel,
  type NoticeSource,
} from "../../core/notice/api.ts";

/**
 * Orca's voice: the `modeOrca` key its themes define, else pi's custom
 * message purple, so the mode box and every Orca line in the chat read as
 * one.
 */
export const ORCA: NoticeSource = {
  name: "orca",
  color: { key: "modeOrca", fallback: "customMessageLabel" },
};

/** The entry type of Orca's lasting outcomes in the transcript. */
export const ORCA_NOTICE = "orca:notice";

/** Records a lasting Orca outcome in the transcript. */
export function orcaNotice(
  pi: ExtensionAPI,
  text: string,
  level: NoticeLevel = "info",
): void {
  announce(pi, ORCA_NOTICE, text, level);
}

/**
 * The objective's lasting chat lines, one shape whichever executor wrote
 * them: a phase done or blocked, the branch fast-forwarded by a run, and a
 * plan installed.
 */
export const objectiveLines = {
  phaseDone: (phase: { id: string; title: string }, commit: string) =>
    `${phase.id} done · ${commit.slice(0, 12)} · ${phase.title}`,
  phaseBlocked: (
    phase: { id: string; title: string },
    decision: string,
    question?: string,
  ) =>
    `${phase.id} blocked on ${decision} · ${phase.title}${question ? `\n${question}` : ""}`,
  fastForwarded: (branch: string, from: string, to: string, run: string) =>
    `${branch} fast-forwarded · ${from.slice(0, 12)}..${to.slice(0, 12)} · run ${run}`,
  planInstalled: (
    title: string,
    proposal: number,
    phases: readonly { id: string; title: string }[],
  ) =>
    `Plan ${proposal} installed · ${phases.length} phase${phases.length === 1 ? "" : "s"} · ${title}${phases.length ? `\n${phases.map((p) => `${p.id} ${p.title}`).join(" · ")}` : ""}`,
};
