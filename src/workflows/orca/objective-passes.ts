import type { ObjectiveOwner } from "./objective-owner.ts";
import { withdrawAhead } from "./objective-store.ts";
import type { Repository } from "./store.ts";

/** A planning pass this session runs, until its plan waits for the user. */
export interface PlanningPass {
  key: string;
  /**
   * Ends it, for the user, who is shown no plan of it. It takes back the
   * approval they gave in advance: the session's end alone leaves that.
   */
  stop(): void;
}

/**
 * The planning passes one session instance runs, one per objective, beside its
 * conversation: bound to no turn and no tool call. Only `stop` and the
 * session's end end one early, and then nothing of it is kept.
 */
export class PlanningRunner {
  /** By objective key. */
  readonly active = new Map<string, PlanningPass>();
  private readonly running = new Map<
    PlanningPass,
    { over: AbortController; done: Promise<unknown> }
  >();

  constructor(private readonly owner: Pick<ObjectiveOwner, "hold">) {}

  /** Runs `work` as the pass of objective `key`, which ends once `signal` aborts. */
  async run<T>(
    repo: Repository,
    key: string,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | { status: "stopped" }> {
    if (this.active.has(key))
      throw new Error("A planning pass for this objective is already running");
    const release = this.owner.hold(repo, key, "its planning");
    const over = new AbortController();
    let stopped = false;
    const pass: PlanningPass = {
      key,
      stop: () => {
        stopped = true;
        over.abort(new Error("Planning was stopped"));
        withdrawAhead(repo, key);
      },
    };
    this.active.set(key, pass);
    const done = (async () => {
      try {
        return await work(over.signal);
      } catch (error) {
        if (stopped) return { status: "stopped" as const };
        throw error;
      } finally {
        this.active.delete(key);
        this.running.delete(pass);
        release();
      }
    })();
    this.running.set(pass, { over, done });
    return done;
  }

  /** Ends every pass as the session ends, and waits until nothing of them is left. */
  async stopAll(): Promise<void> {
    const running = [...this.running.values()];
    for (const { over } of running) over.abort(new Error("The session ended"));
    await Promise.allSettled(running.map(({ done }) => done));
  }
}
