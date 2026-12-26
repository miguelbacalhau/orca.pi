import {
  acknowledgeLiveAgent,
  dismissLiveAgent,
  type LiveAgent,
  liveAgents,
  retainLiveAgent,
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
  /** Notes that the user took note of how agent `id` ended; absent where nobody tells of ends. */
  acknowledge?(id: string): void;
}

export const liveSource: AgentsSource = {
  liveAgents,
  subscribe: subscribeLiveAgents,
  retain: retainLiveAgent,
  dismiss: dismissLiveAgent,
  acknowledge: acknowledgeLiveAgent,
};
