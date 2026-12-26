import * as fs from "node:fs";
import * as path from "node:path";
import {
  acquireOwnership,
  type Holder,
  holderOf,
  type Ownership,
  OwnershipUnavailable,
} from "../../core/execution/api.ts";
import { executorLock, objectiveDir, planningLock } from "./objective-store.ts";
import type { Repository } from "./store.ts";

/**
 * Who may write an objective: the one Pi session that owns it. Ownership is
 * a lease, a lock in the objective's records directory, apart from the
 * executor and records locks. A session takes it when it loads the objective
 * and keeps it while the objective is loaded or its own work on it runs. Every
 * path that changes an objective runs in `during`; reading asks nothing.
 *
 * The lease belongs to the process, so what it holds is one table on a
 * `globalThis` anchor. Every extension instance that needs a lease is in it,
 * and one is released only once no instance does: a call a replaced instance
 * has in flight keeps the lease its last write rests on, and the instance after
 * it shares that lease and releases it in the end.
 */
export function sessionLock(repo: Repository, key: string): string {
  return path.join(objectiveDir(repo, key), "session");
}

/** What a session says of itself beside its lease, for the others' messages. */
export interface SessionLabel {
  name?: string;
  cwd: string;
}
interface Leases {
  held: Map<string, { key: string; lock: Ownership }>;
  /** The instances that need one of them. */
  instances: Set<Pick<ObjectiveOwner, "loaded" | "work">>;
}
const LEASES_KEY = Symbol.for("orca.pi/objective-leases");
function leases(): Leases {
  const holder = globalThis as Record<symbol, Leases | undefined>;
  holder[LEASES_KEY] ??= { held: new Map(), instances: new Set() };
  return holder[LEASES_KEY];
}
/** Whether this process holds the lease at `lock`, on disk as in the table. */
function held(lock: string): boolean {
  const token = leases().held.get(lock)?.lock.token;
  return token !== undefined && holderOf(lock)?.owner.token === token;
}
/** What works on objective `key` in this process, whichever instance began it. */
const workOn = (key: string): string[] =>
  [...leases().instances].flatMap((instance) => instance.work(key));

const labelFile = (lock: string) => path.join(lock, "session.json");

/** ` (pid 12, "name" in /cwd)`, as far as the owner said. */
function ownerName(lock: string, holder: Holder): string {
  let label: Partial<SessionLabel> = {};
  try {
    label = JSON.parse(fs.readFileSync(labelFile(lock), "utf8")) ?? {};
  } catch {
    // Not written yet, or gone: the pid names it.
  }
  // Typed by a user, and shown on one line.
  const line = (text: unknown) =>
    typeof text === "string"
      ? text
          .replace(/[\p{Cc}\s]+/gu, " ")
          .trim()
          .slice(0, 200)
      : "";
  const name = line(label.name);
  const cwd = line(label.cwd);
  const session = [name && `"${name}"`, cwd && `in ${cwd}`]
    .filter(Boolean)
    .join(" ");
  return `pid ${holder.owner.pid}${session && `, ${session}`}`;
}

/** Why `what`, whose lock is `directory`, waits for a dead owner's lock to go stale; undefined when it does not. */
function recovering(directory: string, what: string): string | undefined {
  const holder = holderOf(directory);
  if (holder?.recoversIn === undefined) return undefined;
  return `The previous session (pid ${holder.owner.pid}) ended while it held ${what}, which is being recovered: try again in about ${Math.ceil(holder.recoversIn / 1000)} s`;
}

/** Why the executor lock refuses: `running`, unless its owner is dead and it is about to be free. */
export function executorRefusal(
  repo: Repository,
  key: string,
  running: string,
): string {
  return (
    recovering(executorLock(repo, key), "the objective's build") ?? running
  );
}

/** The same for the planning lock. */
export function passRefusal(
  repo: Repository,
  key: string,
  running: string,
): string {
  return (
    recovering(planningLock(repo, key), "the objective's planning") ?? running
  );
}

/**
 * The build that runs on objective `key`, by the token of its lock, which no
 * other build has: its process lives, whether or not its lock beats. Whatever
 * would end a build asks this, and names the build it found. No timer does:
 * `holderOf` may spawn.
 */
export function runningBuild(
  repo: Repository,
  key: string,
): string | undefined {
  const holder = holderOf(executorLock(repo, key));
  return holder?.recoversIn === undefined ? holder?.owner.token : undefined;
}

/**
 * What a hub holds while it starts an objective's session, until that session
 * owns the objective: two that started at once would both write to its one
 * conversation, as Pi does before any extension runs. Throws, with who holds
 * it, when another hub does.
 */
export function holdLaunch(repo: Repository, key: string): Ownership {
  const lock = path.join(objectiveDir(repo, key), "launch");
  try {
    return acquireOwnership(lock);
  } catch (error) {
    if (!(error instanceof OwnershipUnavailable)) throw error;
    throw new ObjectiveUnavailable(
      recovering(lock, `the launch of objective ${key}`) ??
        `Objective ${key} is being opened by another Pi session (pid ${error.probe.owner?.pid ?? "unknown"})`,
    );
  }
}

/** Why this session may not change an objective now, in one line. */
export class ObjectiveUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ObjectiveUnavailable";
  }
}

/** Who keeps this session from changing objective `key`; undefined when nobody does. */
export function ownedElsewhere(
  repo: Repository,
  key: string,
): string | undefined {
  const lock = sessionLock(repo, key);
  const holder = holderOf(lock);
  if (!holder || held(lock)) return undefined;
  return (
    recovering(lock, `objective ${key}`) ??
    `Objective ${key} is owned by another Pi session (${ownerName(lock, holder)}): it is read-only here until that session ends`
  );
}

/** Throws unless this process holds the lease of objective `key`, on disk too: gone is not held. */
export function assertHeld(repo: Repository, key: string): void {
  if (!held(sessionLock(repo, key)))
    throw new ObjectiveUnavailable(
      ownedElsewhere(repo, key) ??
        `Objective ${key} is not this session's any more`,
    );
}

/** Which other Pi owns objective `key` and lives, in a few words. */
export function otherOwner(repo: Repository, key: string): string | undefined {
  const lock = sessionLock(repo, key);
  if (held(lock)) return undefined;
  const holder = holderOf(lock);
  return holder && holder.recoversIn === undefined
    ? ownerName(lock, holder)
    : undefined;
}

/** Who owns objective `key`, as the model is told. */
export function ownerLine(repo: Repository, key: string): string {
  return (
    ownedElsewhere(repo, key) ??
    (held(sessionLock(repo, key))
      ? "this session"
      : "no session: the next change made here takes it")
  );
}

/** What `/git worktree remove` holds an objective as: nothing else works on it then. */
export const REMOVAL = "/git worktree remove";
/** What the user's approval of a plan holds it as, until all it leads to has begun: the same. */
export const ANSWER = "the user's approval of its plan";

/** What one extension instance needs leases for. */
export class ObjectiveOwner {
  /** This instance's actions in flight. */
  private readonly actions = new Set<{ key: string; what: string }>();

  constructor(
    /** Whether the instance's session has objective `key` loaded. */
    readonly loaded: (key: string) => boolean,
    /** What runs on objective `key` beyond the call that started it. */
    private readonly running: (key: string) => string[],
    private readonly label: () => SessionLabel,
    /** Hears that the lease of objective `key` was taken, whatever for. */
    private readonly taken: (repo: Repository, key: string) => void = () => {},
  ) {}

  /** What this instance does on objective `key` now, by name. */
  work(key: string): string[] {
    return [
      ...this.running(key),
      ...[...this.actions].filter((a) => a.key === key).map((a) => a.what),
    ];
  }

  /** Takes the lease of objective `key`, or shares this process's; throws `ObjectiveUnavailable`. */
  claim(repo: Repository, key: string): void {
    const table = leases();
    const directory = sessionLock(repo, key);
    const mine = held(directory);
    if (!mine) {
      // Lost with its directory: it only has to stop beating.
      table.held.get(directory)?.lock.release();
      table.held.delete(directory);
      let lock: Ownership;
      try {
        lock = acquireOwnership(directory);
      } catch (error) {
        if (!(error instanceof OwnershipUnavailable)) throw error;
        throw new ObjectiveUnavailable(
          ownedElsewhere(repo, key) ??
            `Objective ${key} is being taken by another Pi session; try again`,
        );
      }
      table.held.set(directory, { key, lock });
      try {
        fs.writeFileSync(labelFile(directory), JSON.stringify(this.label()));
      } catch {
        // Only names the session to the others; the pid does too.
      }
    }
    table.instances.add(this);
    if (!mine) this.taken(repo, key);
  }

  /**
   * Claims objective `key` for the action `what` until the returned function
   * is called. A removal of its worktree and any other work exclude each other,
   * and nothing begins beside the user's approval of a plan.
   */
  hold(repo: Repository, key: string, what: string): () => void {
    const work = workOn(key);
    if (
      work.includes(REMOVAL) ||
      work.includes(ANSWER) ||
      (what === REMOVAL && work.length)
    )
      throw new ObjectiveUnavailable(
        `Objective ${key} is in use here by ${work.join(", ")}: wait for it to end, or stop it first`,
      );
    this.claim(repo, key);
    const action = { key, what };
    this.actions.add(action);
    return () => {
      this.actions.delete(action);
      this.settle();
    };
  }

  /** Runs `act`, the action `what` that changes objective `key`, as its owner. */
  async during<T>(
    repo: Repository,
    key: string,
    what: string,
    act: () => Promise<T>,
  ): Promise<T> {
    const release = this.hold(repo, key, what);
    try {
      return await act();
    } finally {
      release();
    }
  }

  /** Releases every lease no instance needs, and forgets the instances that need none. */
  settle(): void {
    const { held, instances } = leases();
    const needs = (instance: Pick<ObjectiveOwner, "loaded" | "work">) =>
      [...held.values()].filter(
        ({ key }) => instance.loaded(key) || instance.work(key).length > 0,
      );
    const needed = new Set([...instances].flatMap(needs));
    for (const [directory, lease] of held) {
      if (needed.has(lease)) continue;
      try {
        lease.lock.release();
        held.delete(directory);
      } catch {
        // Still held: the next settling tries again.
      }
    }
    for (const instance of instances)
      if (!needs(instance).length) instances.delete(instance);
  }
}
