import {
  acknowledgeLiveAgent,
  dismissLiveAgent,
  type LiveAgent,
  liveAgents,
  retainLiveAgent,
  seeLiveAgent,
  subscribeLiveAgents,
} from "../../core/subagents/api.ts";

/**
 * Where a session's subagents are read from: the live registry of
 * `core/subagents`, which is already anchored across reloads, so no
 * per-session host is needed. Tests hand in their own.
 */
export interface AgentsSource {
  liveAgents(sessionId: string): readonly LiveAgent[];
  subscribe(sessionId: string, listener: () => void): () => void;
  retain(id: string): () => void;
  dismiss(id: string): void;
  /** Notes that the user had the transcript of agent `id` before them after it ended; absent where nobody tells of ends. */
  see?(id: string): void;
  /** Notes that the user wants to hear of the end of agent `id` no more; absent where nobody tells of ends. */
  acknowledge?(id: string): void;
}

export const liveSource: AgentsSource = {
  liveAgents,
  subscribe: subscribeLiveAgents,
  retain: retainLiveAgent,
  dismiss: dismissLiveAgent,
  see: seeLiveAgent,
  acknowledge: acknowledgeLiveAgent,
};
