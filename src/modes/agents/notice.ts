import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { announce, type NoticeSource } from "../../core/notice/api.ts";
import { type AgentsSource, liveSource } from "./mode.ts";
import { ACCENT, elapsed } from "./panel.ts";

/** The agents mode's voice in the chat: its own accent, as on its mode box. */
export const AGENTS: NoticeSource = { name: "agents", color: ACCENT };

/** The entry type of a failed subagent's line in the transcript. */
export const AGENTS_NOTICE = "agents:notice";

/**
 * Says in the chat when one of `sessionId`'s subagents fails, pointing at
 * the agents mode, where its transcript is. A workflow's agents are left to
 * the workflow, which reports its run's outcome itself and may retry them;
 * failures already settled when the watch starts were an earlier instance's
 * to report. Returns the unsubscribe.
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
      if (agent.status !== "failed" || agent.workflow || told.has(agent.id))
        continue;
      told.add(agent.id);
      announce(
        pi,
        AGENTS_NOTICE,
        `${agent.name} failed after ${elapsed((agent.endedAt ?? agent.startedAt) - agent.startedAt)}\nIts transcript is in the agents mode: press a in normal mode`,
        "error",
      );
    }
  });
}
