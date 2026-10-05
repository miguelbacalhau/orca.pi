import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SpawnParent } from "../../core/subagents/api.ts";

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
 * level, and its id, read off `ctx` at the moment of the call.
 */
export function spawnOptions(ctx: ExtensionContext): SpawnParent {
  return {
    cwd: ctx.cwd,
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
    thinking: ctx.thinkingLevel,
    sessionId: sessionIdOf(ctx),
  };
}
