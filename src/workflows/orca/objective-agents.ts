import { currentRoom, type Room } from "../../core/modal/api.ts";
import {
  type FollowedRecording,
  followRecording,
  type LiveAgent,
  type RecordingSummary,
  SETTLED_KEPT,
} from "../../core/subagents/api.ts";
import { type AgentsSource, logRoot } from "../../session/agents/api.ts";
import { objectiveOwnership, recordingRuns } from "./objective-view.ts";
import { visitedObjective } from "./objective-visits.ts";
import { objectiveSessions, recordedAgents } from "./sessions.ts";
import type { Repository } from "./store.ts";

/** How often the recordings are looked at while someone watches. */
export const LOOK_MS = 500;

interface Held {
  agent: LiveAgent;
  file: string;
  leases: number;
  /** Read from the first look at its transcript until the last lease ends. */
  followed?: FollowedRecording;
}

/**
 * The subagents of objective `key` as the live registry would list them. They
 * run in the objective's own Pi, whose registry this process cannot see, so
 * they are read from their recordings: the ones started since a Pi has the
 * objective, each brought up to date with every record written. A reply shows
 * once it is recorded, not as it streams.
 */
export function objectiveAgents(
  repo: Repository,
  key: string,
  logs: () => string | undefined = logRoot,
): AgentsSource {
  const known = new Map<string, Held>();
  const dismissed = new Set<string>();
  let listed: LiveAgent[] = [];

  const hold = (summary: RecordingSummary): Held => {
    const held: Held = {
      file: summary.file,
      leases: 0,
      agent: {
        id: summary.id,
        name: summary.name,
        description: summary.description,
        sessionId: key,
        model: summary.model,
        cwd: summary.cwd,
        ...(summary.workflow ? { workflow: summary.workflow } : {}),
        status: "running",
        startedAt: Date.parse(summary.startedAt),
        get transcript() {
          held.followed ??= followRecording(held.file, summary.id);
          return held.followed.transcript;
        },
      },
    };
    known.set(summary.id, held);
    return held;
  };

  /** Looks again; whether anything on screen may have changed. */
  const look = (): boolean => {
    const owned = objectiveOwnership(repo, key);
    const since = owned.ownedSince;
    const summaries =
      since === undefined
        ? []
        : recordedAgents(logs(), objectiveSessions(repo, key))
            .filter((s) => s.startedAt >= since && !dismissed.has(s.id))
            .reverse();
    let changed = false;
    const agents = summaries.map((summary) => {
      const held = known.get(summary.id) ?? hold(summary);
      const { agent } = held;
      // One whose Pi is gone ended with it, whatever its recording says.
      const status =
        summary.status !== "running" || recordingRuns(summary, owned)
          ? summary.status
          : "aborted";
      if (agent.status !== status) {
        agent.status = status;
        agent.endedAt =
          status === "running"
            ? undefined
            : summary.endedAt === undefined
              ? Date.now()
              : Date.parse(summary.endedAt);
        changed = true;
      }
      if (held.followed?.read()) changed = true;
      return agent;
    });
    const settled = agents.filter(
      (a) => a.status === "completed" || a.status === "aborted",
    );
    const dropped = new Set(settled.slice(0, -SETTLED_KEPT));
    const next = agents.filter(
      (a) => !dropped.has(a) || (known.get(a.id)?.leases ?? 0) > 0,
    );
    if (
      next.length !== listed.length ||
      next.some((agent, i) => agent !== listed[i])
    )
      changed = true;
    listed = next;
    return changed;
  };
  const tryLook = (): boolean => {
    try {
      return look();
    } catch {
      // Records in the middle of a change, or unreadable: what is shown stays.
      return false;
    }
  };

  return {
    liveAgents: () => listed,
    subscribe(_sessionId, listener) {
      tryLook();
      const timer = setInterval(() => {
        if (tryLook()) listener();
      }, LOOK_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    },
    retain(id) {
      const held = known.get(id);
      if (held === undefined) return () => {};
      held.leases++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held.leases--;
        if (held.leases === 0) held.followed = undefined;
      };
    },
    dismiss(id) {
      if (known.get(id)?.agent.status === "running") return;
      dismissed.add(id);
      listed = listed.filter((agent) => agent.id !== id);
    },
  };
}

/** One per stay's room, so what was dismissed stays dismissed. */
const sources = new WeakMap<Room, AgentsSource>();

/** The agents of the objective the user is in; undefined in the hub. */
export function visitedAgents(): AgentsSource | undefined {
  const room = currentRoom();
  const visited = visitedObjective();
  if (room === undefined || visited === undefined) return undefined;
  let source = sources.get(room);
  if (source === undefined) {
    source = objectiveAgents(visited.repo, visited.key);
    sources.set(room, source);
  }
  return source;
}
