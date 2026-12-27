import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { announce, type RowSource } from "../../core/notice/api.ts";
import {
  type NotificationSource,
  selectIn,
} from "../../core/notifications/api.ts";
import type { LiveAgent } from "../../core/subagents/api.ts";
import { AGENT_COLOR, type ModeColor, ONE_DARK } from "../../core/theme/api.ts";
import { type AgentsSource, liveSource } from "./source.ts";

/**
 * The color of the agents mode, else pi's periwinkle: of its box, and of what
 * the notifications say of an agent, which so reads as the mode that holds
 * its transcript.
 */
export const AGENTS_COLOR: ModeColor = {
  hue: ONE_DARK.pink,
  fallback: "thinkingMedium",
};

/** Who says in the chat that an agent failed. */
export const AGENTS: RowSource = {
  name: "Agent",
  color: AGENT_COLOR,
};

/** The entry type of a failed subagent's line in the transcript. */
export const AGENTS_NOTICE = "agents:notice";

/** The name of the agents view, where a failed agent's transcript is. */
const AGENTS_MODE = "agents";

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

/** Whether `agent` failed and nobody else says so: no workflow owns it, and its spawner does not report it. */
const untold = (agent: LiveAgent): boolean =>
  agent.status === "failed" && !agent.workflow && !agent.reportsFailure;

/**
 * The subagents of `sessionId` that failed, as notifications: one each,
 * until the user dismisses it or the session ends. One whose transcript
 * they had before them in the agents mode is seen, and stays. The chat of a terminal gets no line of it. A workflow's agents are left to
 * the workflow, which reports its run's outcome itself and may retry them,
 * and an agent spawned with `reportsFailure` to its spawner. It is what the
 * live registry says now, so a reload says the same.
 */
export function failures(
  sessionId: string,
  source: AgentsSource = liveSource,
): NotificationSource {
  const failed = (): LiveAgent[] =>
    source
      .liveAgents(sessionId)
      .filter((agent) => untold(agent) && !agent.acknowledged);
  const ids = (agents: readonly LiveAgent[]): string =>
    agents.map((agent) => `${agent.id} ${agent.seen === true}`).join("\n");
  // What the list was given last: a change is told against that, since a
  // read may come before the registry says what it found.
  let last = "";
  return {
    name: "agent",
    color: AGENTS_COLOR,
    list: () => {
      const agents = failed();
      last = ids(agents);
      return agents.map((agent) => {
        const ended = agent.endedAt ?? agent.startedAt;
        return {
          id: agent.id,
          title: agent.name,
          reason: `failed after ${elapsed(ended - agent.startedAt)}`,
          urgency: "failed" as const,
          since: ended,
          ...(agent.seen ? { seen: true } : {}),
          open: (mode) => {
            // Also from a room: the mode shows whose agent it was asked for.
            selectIn(AGENTS_MODE, agent.id);
            mode.switchTo(AGENTS_MODE);
            return undefined;
          },
          dismiss: () => source.acknowledge?.(agent.id),
        };
      });
    },
    // The registry tells of every token an agent streams: only another
    // set of failures, or one of them seen, is another list.
    follow: (listener) => {
      last = ids(failed());
      return source.subscribe(sessionId, () => {
        const next = ids(failed());
        if (next === last) return;
        last = next;
        listener();
      });
    },
  };
}

/**
 * Says in the chat when one of `sessionId`'s subagents fails, pointing at
 * the agents mode, where its transcript is: for a session nobody sits at
 * in a terminal, whose chat is all its reader has, as an objective's. A workflow's agents are left to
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
