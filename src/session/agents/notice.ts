import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { announce, type NoticeSource } from "../../core/notice/api.ts";
import { type AgentsSource, liveSource } from "./source.ts";

/**
 * The agents voice: the `modeAgents` key its themes define (pink), else
 * pi's periwinkle. The agents mode draws its box in the same color, so a
 * line in the chat reads as the mode that holds the transcript.
 */
export const AGENTS: NoticeSource = {
  name: "agents",
  color: { key: "modeAgents", fallback: ["thinkingMedium", "syntaxVariable"] },
};

/** The entry type of a failed subagent's line in the transcript. */
export const AGENTS_NOTICE = "agents:notice";

/** `4m12s`, `1h03m`, `9s`. */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Where a failed agent's transcript is, as every failure report says it. */
export const TRANSCRIPT_HINT =
  "Its transcript is in the agents mode: press a in normal mode";

/**
 * Says in the chat when one of `sessionId`'s subagents fails, pointing at
 * the agents mode, where its transcript is. A workflow's agents are left to
 * the workflow, which reports its run's outcome itself and may retry them,
 * and an agent spawned with `reportsFailure` to its spawner; failures
 * already settled when the watch starts were an earlier instance's to
 * report. Returns the unsubscribe.
 */
export function watchFailures(
  pi: ExtensionAPI,
  sessionId: string,
  source: AgentsSource = liveSource,
): () => void {
  const told = new Set(
    source
      .liveAgents(sessionId)
      .filter((agent) => agent.status !== "running")
      .map((agent) => agent.id),
  );
  return source.subscribe(sessionId, () => {
    for (const agent of source.liveAgents(sessionId)) {
      if (
        agent.status !== "failed" ||
        agent.workflow ||
        agent.reportsFailure ||
        told.has(agent.id)
      )
        continue;
      told.add(agent.id);
      announce(
        pi,
        AGENTS_NOTICE,
        `${agent.name} failed after ${elapsed((agent.endedAt ?? agent.startedAt) - agent.startedAt)}\n${TRANSCRIPT_HINT}`,
        "error",
      );
    }
  });
}
