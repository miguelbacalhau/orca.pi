import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SpawnParent } from "../../core/subagents/api.ts";
import { logs } from "./logs.ts";

/** The session's id; a context without a session manager has none. */
export function sessionIdOf(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager?.getSessionId();
  } catch {
    return undefined;
  }
}

/**
 * What a spawn from this session inherits: its cwd, its model and thinking
 * level, and its id, read off `ctx` at the moment of the call, with the
 * session's log root and its own recording, which the child names as its
 * parent. Throws before `session_start` resolved the log root: a child is
 * never recorded anywhere else.
 */
export function spawnOptions(ctx: ExtensionContext): SpawnParent {
  const current = logs.get();
  if (current === undefined)
    throw new Error(
      "The session's log root is not resolved yet, so a subagent cannot be recorded",
    );
  return {
    cwd: ctx.cwd,
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
    thinking: ctx.thinkingLevel,
    sessionId: sessionIdOf(ctx),
    logRoot: current.root,
    ...(current.recording === undefined
      ? {}
      : { recording: current.recording }),
  };
}
