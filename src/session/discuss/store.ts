import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ToolPolicy, ToolRule } from "../../core/policy/api.ts";
import { defineStore, readonly } from "../../core/state/api.ts";

/** A session in discuss mode. */
export interface Discussion {
  /** The tools that were active when it was entered, active again after it. */
  tools: string[];
}

/** The entry of pi's session that holds the mode: the last one counts. */
export const DISCUSS_STATE = "discuss:state";

/**
 * Written only by this module. Pi's session is the durable source: the
 * wiring appends a `DISCUSS_STATE` entry on every change and fills this from
 * the last one in `session_start`.
 */
export const store = defineStore<Discussion | undefined>(undefined);

/** Whether this session is discussing: undefined when it is not. */
export const discussing = readonly(store);

/** What a `DISCUSS_STATE` entry holds. */
export interface DiscussState {
  on: boolean;
  /** The tools that are active while it is off: from before it, or since. */
  tools: string[];
}

/** The state `entry` holds; undefined when it is another kind of entry. */
export function stateOf(entry: { type: string }): DiscussState | undefined {
  const custom = entry as { customType?: string; data?: DiscussState };
  return entry.type === "custom" && custom.customType === DISCUSS_STATE
    ? custom.data
    : undefined;
}

/** The last state among `entries`; undefined when there is none. */
export function lastState(
  entries: readonly { type: string }[],
): DiscussState | undefined {
  const entry = entries.findLast((e) => stateOf(e) !== undefined);
  return entry && stateOf(entry);
}

/**
 * Puts the mode into `session`, a new session that takes this one's place
 * without its history: what a worktree switch opens when there is no
 * conversation to fork yet.
 */
export function carryDiscussion(
  session: Pick<SessionManager, "appendCustomEntry">,
): void {
  const discussion = store.get();
  if (discussion !== undefined)
    session.appendCustomEntry(DISCUSS_STATE, {
      on: true,
      tools: discussion.tools,
    });
}

/**
 * The changes in flight: the user's commands that are `running`, and the
 * `calls` the model made. The mode is entered only when there is neither, and
 * while changes are `held` none starts, so nothing that began outside the
 * mode changes anything inside it. The wiring alone sets `held`: for as long
 * as the mode is on, and while it waits for the model's calls to settle.
 */
export const changes = {
  held: false,
  running: [] as string[],
  /** Each with the signal its questions are asked under, no other call's. */
  calls: new Map<Promise<unknown>, AbortSignal>(),
};

/**
 * Runs `run` as the user's command `what`, which `/discuss` does not start
 * beside. On its own for what discuss mode allows and must not lose track of.
 */
export async function trackCommand<T>(
  what: string,
  run: () => Promise<T>,
): Promise<T> {
  changes.running.push(what);
  try {
    return await run();
  } finally {
    changes.running.splice(changes.running.indexOf(what), 1);
  }
}

/**
 * Whether our tool `name` may change something, called with `input`: what
 * discuss mode refuses, and what only an objective's owner may do.
 */
export function mayChange(
  name: string,
  input: Record<string, unknown>,
): boolean {
  const rule = rules.get(name);
  return rule === undefined || rule.accepts?.(input) === false;
}

/**
 * Runs `run`, the execution of our tool `name` with `input`. One discuss mode
 * would refuse is waited for by `/discuss`: a tool that made the call may end
 * without it, and pi is idle then while the call still runs. `run` gets the
 * signal to work under: `signal`, as one of this call's own.
 */
export function trackCall<T>(
  name: string,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  if (!mayChange(name, input)) return run(signal);
  const own = AbortSignal.any(signal ? [signal] : []);
  const call = run(own);
  changes.calls.set(call, own);
  const settled = () => changes.calls.delete(call);
  call.then(settled, settled);
  return call;
}

/**
 * Runs `run`, a user's command `what` that changes something, from its first
 * lookup to its last write. Returns why it did not when discuss mode is on.
 * Every path that changes something without a tool call goes through here.
 */
export async function runChange(
  what: string,
  run: () => Promise<void>,
): Promise<string | undefined> {
  if (changes.held)
    return `${what} is refused in discuss mode, which changes nothing. /discuss off ends it.`;
  await trackCommand(what, run);
  return undefined;
}

const rules = new Map<string, ToolRule>(
  ["read", "grep", "find", "ls"].map((name) => [name, { tool: "builtin" }]),
);

/** The tools discuss mode allows: pi's reading ones, and those registered here. */
export const discussPolicy: ToolPolicy = rules;

/**
 * Lets discuss mode call `tool`, with any input or only what `accepts` says.
 * For a tool that changes nothing, said where it is registered with pi;
 * returns it, for `pi.registerTool`.
 */
export function allowInDiscussion<
  T extends { name: string; parameters: unknown },
>(tool: T, accepts?: ToolRule["accepts"]): T {
  rules.set(tool.name, {
    tool: { parameters: tool.parameters },
    ...(accepts === undefined ? {} : { accepts }),
  });
  return tool;
}
