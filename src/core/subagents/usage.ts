import { type TokenUsage, tokensOf } from "./events.ts";
import type { RecordingSummary } from "./recording.ts";

/** Usage summed over recordings: in total, and per agent definition by outcome. */
export interface UsageSummary {
  total: TokenUsage;
  byAgent: Record<
    string,
    { completed: TokenUsage; failedOrAborted: TokenUsage; attempts: number }
  >;
  /** Recordings without usage: never settled, or the harness reported none. */
  unreported: number;
  /** Recordings whose usage `total` sums; with none, `total` says nothing. */
  reported: number;
}

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/**
 * `usage`'s four counts when each is a finite number ≥ 0; anything else is
 * unreported. Any other field it carries is left behind.
 */
export function validUsage(usage: unknown): TokenUsage | undefined {
  return tokensOf(usage);
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

/** What of `total` is beyond `part`, no count below zero. */
export function usageBeyond(total: TokenUsage, part: TokenUsage): TokenUsage {
  return {
    input: Math.max(0, total.input - part.input),
    output: Math.max(0, total.output - part.output),
    cacheRead: Math.max(0, total.cacheRead - part.cacheRead),
    cacheWrite: Math.max(0, total.cacheWrite - part.cacheWrite),
  };
}

/**
 * Sums every session's tokens, grouped by the agent definition's name and
 * split by outcome. Each recording counts once by id, whatever its outcome
 * and however often it is listed; a main session's own recording never counts.
 * One still `running`, or whose usage is missing or malformed, counts as an
 * attempt and as unreported.
 */
export function sumUsage(agents: readonly RecordingSummary[]): UsageSummary {
  const summary: UsageSummary = {
    total: emptyUsage(),
    byAgent: {},
    unreported: 0,
    reported: 0,
  };
  const seen = new Set<string>();
  for (const agent of agents) {
    // An interactive session's own recording is no child's spend.
    if (agent.main) continue;
    if (seen.has(agent.id)) continue;
    seen.add(agent.id);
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
    summary.reported++;
    summary.total = addUsage(summary.total, usage);
    if (agent.status === "completed")
      group.completed = addUsage(group.completed, usage);
    else group.failedOrAborted = addUsage(group.failedOrAborted, usage);
  }
  return summary;
}

/** `950`, `38.2k`, `1.2M`: one decimal from a thousand up. */
export function formatCount(count: number): string {
  if (count < 1000) return String(count);
  // 999,950 would round to `1000.0k`; it reads as `1.0M` instead.
  if (count < 999_950) return `${(count / 1000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/**
 * `↑12.3k ↓4.5k`: fresh input and output. Cache reads and writes are not
 * input here: they are the footer's own `R` and `W`.
 */
export function formatUsage(usage: TokenUsage): string {
  return `↑${formatCount(usage.input)} ↓${formatCount(usage.output)}`;
}
