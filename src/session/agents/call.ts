/**
 * What a tool that runs one agent and holds its turn for the answer shares:
 * the wait, with everything that may end it early, and the title of its row.
 */
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import {
  onQuit,
  quitAtShutdown,
  quitOver,
  quitWait,
} from "../../core/execution/api.ts";
import { plainText, wordsCapped } from "../../core/layout/api.ts";
import { ChipLines, chip } from "../../core/notice/api.ts";
import {
  liveActivity,
  liveAgent,
  type SubagentHandle,
  type SubagentResult,
  spawnAgent,
  subscribeLiveAgents,
} from "../../core/subagents/api.ts";
import { AGENTS } from "./notice.ts";

/** What a test stands in for; each defaults to the real thing. */
export interface CallDeps {
  spawn(
    ...args: [
      Parameters<typeof spawnAgent>[0],
      Parameters<typeof spawnAgent>[1],
      Parameters<typeof spawnAgent>[2] & { outputSchema?: undefined },
    ]
  ): SubagentHandle;
  /** Tells what agent `id` of `sessionId` does as it changes; returns the end of that. */
  follow(
    sessionId: string,
    id: string,
    tell: (activity: string) => void,
  ): () => void;
  /** How long the agent may take before it is stopped. */
  timeLimitMs: number;
}

/**
 * The real thing: a spawn, and the agent's live transcript, told only when
 * it says another thing.
 */
export function callDeps(timeLimitMs: number): CallDeps {
  return {
    spawn: (parent, definition, opts) => spawnAgent(parent, definition, opts),
    follow(sessionId, id, tell) {
      let last: string | undefined;
      return subscribeLiveAgents(sessionId, (changed) => {
        if (!changed.has(id)) return;
        const agent = liveAgent(id);
        const now = agent && liveActivity(agent);
        if (now === undefined || now === last) return;
        last = now;
        tell(now);
      });
    },
    timeLimitMs,
  };
}

/** What one call says of itself as it begins. */
export interface CallStart {
  /** The call's own signal: its abort ends the call. */
  signal: AbortSignal | undefined;
  /** How long the whole call may take, its setup included. */
  timeLimitMs: number;
  /** Why no answer came of a call that was ended, `late` when by its limit. */
  ended(late: boolean): string;
}

/** What a call that was ended rejects with: `CallStart.ended`'s words. */
export class CallEnded extends Error {}

/** One call, from before its first wait to its answer. */
export interface AgentCall {
  /**
   * What `work` of the call's setup comes to, or a rejection as soon as the
   * call ended: a lookup that stalls holds no turn past its abort, its
   * limit or the session's end, and none begins after it.
   */
  during<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Launches the agent, unless the call ended meanwhile, and waits for it:
   * the result of one that completed or failed. One that the call's end
   * stopped rejects with what `ended` says, unless it failed even so: that
   * the agent could not be stopped is the runner's word, and may mean that
   * it still runs, so it is never hidden behind a cancellation.
   */
  run(
    launch: () => SubagentHandle,
    hears: {
      sessionId: string | undefined;
      follow: CallDeps["follow"];
      tell(activity: string): void;
    },
  ): Promise<SubagentResult>;
  /** The call is over, however it went: nothing of it is tracked any longer. */
  close(): void;
}

/**
 * The calls of a tool that wait for an agent each. A call is tracked from
 * `begin`, before anything is awaited, so whatever ends it, its signal, its
 * time limit or `stop`, ends it wherever it is: nothing is launched after
 * that, and an agent that runs is killed, which settles it as aborted.
 * `stop` ends every call as the session does, refuses those that begin
 * after it, and resolves once the agents are gone; `open` is a session's
 * start, after which calls begin again.
 */
export function agentCalls(): {
  begin(start: CallStart): AgentCall;
  stop(): Promise<void>;
  open(): void;
} {
  const calls = new Set<{ end(late: boolean): void; gone: Promise<unknown> }>();
  const NONE = Promise.resolve();
  let stopped = false;
  return {
    begin(start) {
      /** Set once the call ended early: whether by its limit. */
      let over: { late: boolean } | undefined;
      let handle: SubagentHandle | undefined;
      const ended = Promise.withResolvers<never>();
      ended.promise.catch(() => {});
      const end = (late: boolean): void => {
        if (over !== undefined) return;
        over = { late };
        ended.reject(new CallEnded(start.ended(late)));
        handle?.kill();
      };
      const cancel = () => end(false);
      // No agent yet, so none to wait for.
      const call: { end(late: boolean): void; gone: Promise<unknown> } = {
        end,
        gone: NONE,
      };
      calls.add(call);
      const timer = setTimeout(() => end(true), start.timeLimitMs);
      start.signal?.addEventListener("abort", cancel, { once: true });
      if (stopped || start.signal?.aborted) cancel();
      return {
        during(work) {
          if (over !== undefined) return ended.promise;
          const begun = work();
          // Lost to the call's end, its rejection is nobody's.
          begun.catch(() => {});
          return Promise.race([begun, ended.promise]);
        },
        async run(launch, hears) {
          if (over !== undefined) return ended.promise;
          handle = launch();
          const settled = handle.wait();
          call.gone = settled.catch(() => {});
          const unfollow = hears.follow(
            hears.sessionId ?? "",
            handle.id,
            hears.tell,
          );
          try {
            const result = await settled;
            // Whoever else killed it cancelled it.
            if (result.status === "aborted") end(false);
            return over === undefined || result.status === "failed"
              ? result
              : await ended.promise;
          } finally {
            unfollow();
          }
        },
        close() {
          clearTimeout(timer);
          start.signal?.removeEventListener("abort", cancel);
          calls.delete(call);
        },
      };
    },
    async stop() {
      stopped = true;
      const all = [...calls];
      for (const call of all) call.end(false);
      await Promise.all(all.map((call) => call.gone));
    },
    open() {
      stopped = false;
    },
  };
}

/**
 * Wires `calls` to its session: they begin from its start, and its end, or
 * the quit that is heard of first, ends them all and waits until their
 * agents are gone, for as long as a quit lets it.
 */
export function endCallsWithSession(
  pi: ExtensionAPI,
  calls: Pick<ReturnType<typeof agentCalls>, "stop" | "open">,
): void {
  let unlisten: (() => void) | undefined;
  pi.on("session_start", () => {
    // A process in which a session starts did not quit, whatever ended before.
    quitOver();
    calls.open();
    unlisten?.();
    // A quit ends them before Pi has aborted the turn that waits for one.
    unlisten = onQuit(() => void calls.stop());
  });
  pi.on("session_shutdown", (event) => {
    unlisten?.();
    unlisten = undefined;
    quitAtShutdown(event.reason);
    return quitWait(calls.stop());
  });
}

/** The most characters of a task that a row shows before it is opened. */
const TASK_SHOWN = 160;

/** A task in short: the start of its first line, and how many lines follow. */
function inShort(task: string): string {
  const [first = "", ...rest] = task.trim().split("\n");
  const shown = wordsCapped(first, TASK_SHOWN);
  return rest.length ? `${shown} +${rest.length}` : shown;
}

/**
 * The title of such a call's row: the chip of the mode that holds the
 * agent's transcript, what the tool is called, `aside` dimmed after it, and
 * under it the task the model gave, in short until the row is opened. The
 * task is drawn as plain text.
 */
export class CallTitle implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly label: string,
    private readonly aside: string,
    private readonly task: string,
    private readonly expanded: boolean,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const theme = this.theme;
    const task = plainText(this.task).replace(/\t/g, "  ");
    const lines = this.expanded ? task.trim().split("\n") : [inShort(task)];
    return new ChipLines(
      `${chip(theme, AGENTS)} `,
      theme.fg("toolTitle", theme.bold(this.label)) +
        (this.aside && theme.fg("dim", ` · ${this.aside}`)),
      lines.map((line) => theme.fg("muted", line)),
    ).render(width);
  }
}

/** What a call's result says as text, safe to draw. */
export function resultText(output: {
  content: readonly { type: string; text?: string }[];
}): string {
  return plainText(
    output.content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n"),
  ).trim();
}
