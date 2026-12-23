import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ObjectiveInvestigation } from "./objective.ts";
import {
  type InvestigationRequest,
  investigateObjective,
  type SnapshotAgent,
} from "./objective-research.ts";
import type { Repository } from "./store.ts";

/** How an investigation went: recorded, stopped by the user, or not to be recorded. */
export type InvestigationEnd =
  | { record: ObjectiveInvestigation }
  | { stopped: true }
  | { error: unknown };

/** An investigation this session runs. */
export interface ActiveInvestigation extends InvestigationRequest {
  key: string;
  /** Resolves once it is over and told, however it went. */
  done: Promise<void>;
}

/**
 * The investigations one session instance runs, beside its conversation:
 * bound to no turn and no tool call. Only `stop` and the session's end end
 * one early, and then nothing of it is kept.
 */
export class InvestigationRunner {
  private readonly active = new Map<ActiveInvestigation, AbortController>();

  constructor(
    /** Called once one is over; not for those the session's end stopped. */
    private readonly onEnd: (
      ctx: ExtensionContext,
      repo: Repository,
      key: string,
      request: InvestigationRequest,
      end: InvestigationEnd,
    ) => void,
  ) {}

  /** Those that run on objective `key`, oldest first. */
  of(key: string): ActiveInvestigation[] {
    return [...this.active.keys()].filter((one) => one.key === key);
  }

  /** Starts one and returns while it works, or throws why it cannot. */
  async start(
    run: Omit<SnapshotAgent, "signal" | "discard">,
    key: string,
    request: InvestigationRequest,
  ): Promise<ActiveInvestigation> {
    const controller = new AbortController();
    const { signal } = controller;
    const begun = Promise.withResolvers<void>();
    let runs = false;
    const work = investigateObjective(
      { ...run, signal, discard: true },
      key,
      request,
      () => {
        runs = true;
        begun.resolve();
      },
    );
    const one: ActiveInvestigation = {
      ...request,
      key,
      done: work
        .then(
          (record): InvestigationEnd => ({ record }),
          (error): InvestigationEnd =>
            signal.aborted ? { stopped: true } : { error },
        )
        .then((end) => {
          this.active.delete(one);
          if (!runs || signal.reason === SESSION_OVER) return;
          this.onEnd(run.ctx, run.repo, key, request, end);
        }),
    };
    this.active.set(one, controller);
    // Its caller hears of a refusal; an observer that throws, nobody.
    one.done.catch(() => {});
    await Promise.race([begun.promise, work]);
    return one;
  }

  /** Stops those of objective `key`, for the user; returns how many ran. */
  stop(key: string): number {
    const running = this.of(key);
    for (const one of running)
      this.active.get(one)?.abort(new Error("The investigation was stopped"));
    return running.length;
  }

  /** Stops every one as the session ends, and waits until nothing of them is left. */
  async stopAll(): Promise<void> {
    const running = [...this.active];
    for (const [, controller] of running) controller.abort(SESSION_OVER);
    await Promise.allSettled(running.map(([one]) => one.done));
  }
}

/** Why the session's end stops one: there is no conversation left to tell. */
const SESSION_OVER = new Error("The session ended");
