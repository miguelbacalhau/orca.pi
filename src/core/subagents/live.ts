import type { Transcript } from "./transcript.ts";
import type { SpawnAttribution } from "./types.ts";

/**
 * Every subagent this process is running or recently ran, with its live
 * transcript. It is process state, not a record: the durable trace stays
 * the session's `<id>.jsonl` recording, and nothing here survives a restart.
 *
 * The registry is one object on a `globalThis` anchor, created on first
 * access, for the reason `core/modal/registry.ts` gives: pi evaluates every
 * extension load graph, and every reload, separately, so a runner started
 * before a `/reload` must still reach the subscribers of the instance
 * loaded after it. Every function goes through `registry()`; nothing is
 * cached at module scope.
 */
export interface LiveAgent {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** The pi session whose ctx spawned it. */
  readonly sessionId: string;
  readonly model: string | null;
  readonly cwd: string;
  readonly workflow?: SpawnAttribution;
  /** Its spawner reports a failure itself (`SpawnOptions.reportsFailure`). */
  readonly reportsFailure?: boolean;
  status: "running" | "completed" | "failed" | "aborted";
  abortReason?: "owner";
  readonly startedAt: number;
  endedAt?: number;
  /**
   * The user had its transcript before them after it ended (`seeLiveAgent`):
   * whoever tells of ends still does, but calls for nobody.
   */
  seen?: boolean;
  /**
   * The user said that they need to hear of its end no more
   * (`acknowledgeLiveAgent`). An agent that a registry from before an update
   * marked so when its transcript was seen stays so.
   */
  acknowledged?: boolean;
  readonly transcript: Transcript;
}

/** Called with the ids of that session's agents that changed, were added, or left. */
export type LiveListener = (changed: ReadonlySet<string>) => void;

interface LiveEntry {
  agent: LiveAgent;
  leases: number;
  dismissed: boolean;
}

interface LiveRegistry {
  shape: 2;
  /** Insertion order is spawn order. */
  agents: Map<string, LiveEntry>;
  listeners: Set<{ sessionId: string; listener: LiveListener }>;
  /** Changed ids awaiting the next notification, with their session. */
  pending: Map<string, string>;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The session the last prune kept; others' settled agents are not kept. */
  current: string | undefined;
}

/**
 * The anchor carries the registry's generation. A build with another
 * registry shape can still be running in this process after a `/reload`: a
 * child it spawned, or its pending notification timer. Each generation
 * keeps to its own symbol, so neither ever sees, and replaces, the other's
 * registry.
 */
const LIVE_KEY = Symbol.for("orca.pi/live-agents/2");

/** One notification per frame at most: ~30 Hz. */
export const NOTIFY_INTERVAL_MS = 33;

/** Settled, unleased completions and cancellations kept for a late look. */
export const SETTLED_KEPT = 16;

function registry(): LiveRegistry {
  const holder = globalThis as Record<symbol, unknown>;
  const existing = holder[LIVE_KEY] as Partial<LiveRegistry> | undefined;
  if (existing?.shape === 2) return existing as LiveRegistry;
  // Absent, or not a registry of this shape: replaced, never reused.
  const fresh: LiveRegistry = {
    shape: 2,
    agents: new Map(),
    listeners: new Set(),
    pending: new Map(),
    timer: undefined,
    current: undefined,
  };
  holder[LIVE_KEY] = fresh;
  return fresh;
}

function flush(): void {
  const live = registry();
  live.timer = undefined;
  const pending = live.pending;
  live.pending = new Map();
  for (const { sessionId, listener } of [...live.listeners]) {
    const ids = new Set<string>();
    for (const [id, session] of pending) if (session === sessionId) ids.add(id);
    if (ids.size === 0) continue;
    try {
      listener(ids);
    } catch {
      // A broken view must not stop the others, or the child's stream.
    }
  }
}

function notify(agent: LiveAgent): void {
  const live = registry();
  live.pending.set(agent.id, agent.sessionId);
  if (live.timer !== undefined) return;
  live.timer = setTimeout(flush, NOTIFY_INTERVAL_MS);
  live.timer.unref?.();
}

/**
 * Applies the retention rules: running agents stay; a settled one stays
 * while leased, or while it is an undismissed genuine failure; the newest
 * `SETTLED_KEPT` other settled ones stay unleased; a dismissed one, or one
 * of a session this process has left, goes as soon as nothing leases it.
 */
function retain(): void {
  const live = registry();
  const evictable: LiveEntry[] = [];
  for (const entry of [...live.agents.values()]) {
    const { agent } = entry;
    if (agent.status === "running" || entry.leases > 0) continue;
    const orphaned =
      live.current !== undefined && agent.sessionId !== live.current;
    if (entry.dismissed || orphaned) {
      drop(entry);
      continue;
    }
    if (agent.status === "failed") continue;
    evictable.push(entry);
  }
  for (const entry of evictable.slice(0, -SETTLED_KEPT)) drop(entry);
}

function drop(entry: LiveEntry): void {
  registry().agents.delete(entry.agent.id);
  notify(entry.agent);
}

/** Adds a freshly spawned (or stillborn) agent. Runner-only. */
export function addLiveAgent(agent: LiveAgent): void {
  registry().agents.set(agent.id, { agent, leases: 0, dismissed: false });
  notify(agent);
  retain();
}

/** Marks an agent's transcript as changed. Runner-only. */
export function touchLiveAgent(id: string): void {
  const entry = registry().agents.get(id);
  if (entry !== undefined) notify(entry.agent);
}

/** Records an agent's final status. Runner-only. */
export function settleLiveAgent(
  id: string,
  status: Exclude<LiveAgent["status"], "running">,
  abortReason?: "owner",
): void {
  const entry = registry().agents.get(id);
  if (entry === undefined) return;
  entry.agent.status = status;
  if (abortReason !== undefined) entry.agent.abortReason = abortReason;
  entry.agent.endedAt = Date.now();
  notify(entry.agent);
  retain();
}

/** The session's agents in spawn order; dismissed ones are never listed. */
export function liveAgents(sessionId: string): readonly LiveAgent[] {
  const agents: LiveAgent[] = [];
  for (const entry of registry().agents.values()) {
    if (entry.agent.sessionId === sessionId && !entry.dismissed)
      agents.push(entry.agent);
  }
  return agents;
}

/** One agent by id, undefined once dismissed or evicted. */
export function liveAgent(id: string): LiveAgent | undefined {
  const entry = registry().agents.get(id);
  return entry === undefined || entry.dismissed ? undefined : entry.agent;
}

/** Notifies `listener`, coalesced, of the session's changes; returns the unsubscribe. */
export function subscribeLiveAgents(
  sessionId: string,
  listener: LiveListener,
): () => void {
  const subscription = { sessionId, listener };
  registry().listeners.add(subscription);
  return () => {
    registry().listeners.delete(subscription);
  };
}

/**
 * A view's hold on an agent: while any lease is out the agent is never
 * evicted, even dismissed. The release is idempotent.
 */
export function retainLiveAgent(id: string): () => void {
  const entry = registry().agents.get(id);
  if (entry === undefined) return () => {};
  entry.leases++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.leases--;
    retain();
  };
}

/**
 * Hides a settled agent from every listing; it is freed once the last lease
 * on it is released. A running agent cannot be dismissed.
 */
export function dismissLiveAgent(id: string): void {
  const entry = registry().agents.get(id);
  if (entry === undefined || entry.agent.status === "running") return;
  entry.dismissed = true;
  notify(entry.agent);
  retain();
}

/**
 * Notes that the user had the transcript of a settled agent before them.
 * It stays listed as it is, and whoever tells of ends goes on telling of
 * it, as of one that is known.
 */
export function seeLiveAgent(id: string): void {
  const entry = registry().agents.get(id);
  if (
    entry === undefined ||
    entry.agent.status === "running" ||
    entry.agent.seen
  )
    return;
  entry.agent.seen = true;
  notify(entry.agent);
}

/**
 * Notes that the user wants to hear of a settled agent's end no more. It
 * stays listed as it is: only whoever tells of ends leaves it out from
 * then on.
 */
export function acknowledgeLiveAgent(id: string): void {
  const entry = registry().agents.get(id);
  if (
    entry === undefined ||
    entry.agent.status === "running" ||
    entry.agent.acknowledged
  )
    return;
  entry.agent.acknowledged = true;
  notify(entry.agent);
}

/**
 * Makes `currentSessionId` the session this process is in, dropping every
 * settled, unleased agent of any other. A running one of another session
 * stays until it settles and is then dropped, but is never listed here.
 */
export function pruneLiveAgents(currentSessionId: string): void {
  registry().current = currentSessionId;
  retain();
}
