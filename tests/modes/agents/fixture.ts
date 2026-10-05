/**
 * Live agents for the agents-mode tests, held by a source the tests drive
 * by hand. Not a test file: vitest does not collect it.
 */
import type {
  LiveAgent,
  Transcript,
  TranscriptEntry,
} from "../../../src/core/subagents/api.ts";
import type { AgentsSource } from "../../../src/session/agents/api.ts";

let revs = 0;

/** A transcript of settled one-line replies, one per label. */
export function transcriptOf(labels: readonly string[]): Transcript {
  const entries: TranscriptEntry[] = labels.map((label, index) => ({
    id: index + 1,
    rev: ++revs,
    kind: "assistant",
    streaming: false,
    message: {
      role: "assistant",
      content: [{ type: "text", text: label }],
      api: "faux",
      provider: "faux",
      model: "scripted",
      usage: {
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1500,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 0,
    },
  }));
  return {
    entries,
    rev: revs,
    usage: {
      input: 1000 * labels.length,
      output: 500 * labels.length,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.01 * labels.length,
    },
    bytes: 0,
  };
}

export function liveAgent(
  id: string,
  overrides: Partial<LiveAgent> = {},
): LiveAgent {
  return {
    id,
    name: id,
    description: "",
    sessionId: "s1",
    model: "faux/scripted",
    cwd: `/r/${id}`,
    status: "running",
    startedAt: 0,
    transcript: transcriptOf([`${id} says hello`]),
    ...overrides,
  };
}

/** A registry stand-in: agents are listed in order, leases are counted. */
export class FakeSource implements AgentsSource {
  agents: LiveAgent[] = [];
  leases = new Map<string, number>();
  dismissed: string[] = [];
  listeners = new Set<() => void>();

  liveAgents(sessionId: string): readonly LiveAgent[] {
    return this.agents.filter(
      (agent) =>
        agent.sessionId === sessionId && !this.dismissed.includes(agent.id),
    );
  }

  subscribe(_sessionId: string, listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  retain(id: string): () => void {
    this.leases.set(id, (this.leases.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leases.set(id, (this.leases.get(id) ?? 0) - 1);
    };
  }

  dismiss(id: string): void {
    this.dismissed.push(id);
  }

  /** Every agent currently leased, sorted. */
  leased(): string[] {
    return [...this.leases]
      .filter(([, count]) => count > 0)
      .map(([id]) => id)
      .sort();
  }

  emit(): void {
    for (const listener of this.listeners) listener();
  }
}
