import type { ObjectiveOwner } from "./objective-owner.ts";
import type { Repository } from "./store.ts";

/** A planning pass this session runs, until its plan waits for the user. */
export interface PlanningPass {
  key: string;
  /** Ends it, for the user, who is shown no plan of it. */
  stop(): void;
}
/** How a pass ended that came to no plan: `replaced` by another, which goes on in its place. */
export type PassEnded = { status: "stopped" } | { status: "replaced" };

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
    {
      end(how: PassEnded["status"]): void;
      over: AbortController;
      done: Promise<unknown>;
    }
  >();

  constructor(private readonly owner: Pick<ObjectiveOwner, "hold">) {}

  /**
   * Runs `work` as the pass of objective `key`, which ends once `signal`
   * aborts. One that runs already is refused, unless this one `replaces` it:
   * then it is this one's from now on, which begins once that one is gone, and
   * whatever that one came to meanwhile is no plan of it.
   */
  async run<T>(
    repo: Repository,
    key: string,
    work: (signal: AbortSignal) => Promise<T>,
    replaces = false,
  ): Promise<T | PassEnded> {
    const before = this.running.get(this.active.get(key) as PlanningPass);
    if (before && !replaces)
      throw new Error("A planning pass for this objective is already running");
    const release = this.owner.hold(repo, key, "its planning");
    const over = new AbortController();
    let ended: PassEnded["status"] | undefined;
    const end = (how: PassEnded["status"]) => {
      ended ??= how;
      over.abort(new Error("Planning was stopped"));
    };
    const pass: PlanningPass = { key, stop: () => end("stopped") };
    this.active.set(key, pass);
    before?.end("replaced");
    const done = (async () => {
      try {
        await before?.done.catch(() => undefined);
        over.signal.throwIfAborted();
        const result = await work(over.signal);
        // What it came to as it was replaced is not what the user wants made.
        return ended === "replaced" ? { status: ended } : result;
      } catch (error) {
        if (ended) return { status: ended };
        throw error;
      } finally {
        if (this.active.get(key) === pass) this.active.delete(key);
        this.running.delete(pass);
        release();
      }
    })();
    this.running.set(pass, { end, over, done });
    return done;
  }

  /** Ends every pass as the session ends, and waits until nothing of them is left. */
  async stopAll(): Promise<void> {
    const running = [...this.running.values()];
    for (const { over } of running) over.abort(new Error("The session ended"));
    await Promise.allSettled(running.map(({ done }) => done));
  }
}
