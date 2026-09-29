import type { TokenUsage } from "./transcript.ts";
import type { AgentMetadata } from "./types.ts";

/** Usage summed over sidecars: in total, and per agent definition by outcome. */
export interface UsageSummary {
  total: TokenUsage;
  byAgent: Record<
    string,
    { completed: TokenUsage; failedOrAborted: TokenUsage; attempts: number }
  >;
  /** Sidecars without valid usage: older than usage accounting, or never settled. */
  unreported: number;
}

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

/** `usage` when every field is a finite number ≥ 0; anything else is unreported. */
export function validUsage(usage: unknown): TokenUsage | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const { input, output, cacheRead, cacheWrite, cost } = usage as Record<
    string,
    unknown
  >;
  const counts = [input, output, cacheRead, cacheWrite, cost];
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (!counts.every(valid)) return undefined;
  return {
    input: input as number,
    output: output as number,
    cacheRead: cacheRead as number,
    cacheWrite: cacheWrite as number,
    cost: cost as number,
  };
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
  };
}

/**
 * Sums every attempt's spend, grouped by the sidecar's `name` (the agent
 * definition) and split by outcome. A sidecar still `running`, or one whose
 * usage is missing or malformed, counts as an attempt and as unreported.
 */
export function sumUsage(agents: readonly AgentMetadata[]): UsageSummary {
  const summary: UsageSummary = {
    total: emptyUsage(),
    byAgent: {},
    unreported: 0,
  };
  for (const agent of agents) {
    const group = summary.byAgent[agent.name] ?? {
      completed: emptyUsage(),
      failedOrAborted: emptyUsage(),
      attempts: 0,
    };
    summary.byAgent[agent.name] = group;
    group.attempts++;
    const usage =
      agent.status === "running" ? undefined : validUsage(agent.usage);
    if (usage === undefined) {
      summary.unreported++;
      continue;
    }
    summary.total = addUsage(summary.total, usage);
    if (agent.status === "completed")
      group.completed = addUsage(group.completed, usage);
    else group.failedOrAborted = addUsage(group.failedOrAborted, usage);
  }
  return summary;
}
