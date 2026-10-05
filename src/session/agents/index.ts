import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerNotices } from "../../core/notice/api.ts";
import { pruneLiveAgents } from "../../core/subagents/api.ts";
import { AGENTS, AGENTS_NOTICE, watchFailures } from "./notice.ts";
import { sessionIdOf } from "./spawn.ts";

/**
 * Session module of the orca.pi extension: this session's subagents. On
 * every `session_start` it makes the session the live registry's current
 * one, dropping the settled agents of the session just left (the registry
 * outlives the re-import, so nothing else would), and in the TUI it says in
 * the chat when one of this session's subagents fails.
 */
export default function agentsExtension(pi: ExtensionAPI): void {
  registerNotices(pi, AGENTS_NOTICE, AGENTS);
  let unwatch: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    const sessionId = sessionIdOf(ctx) ?? "";
    pruneLiveAgents(sessionId);
    if (ctx.mode !== "tui") return;
    unwatch?.();
    unwatch = watchFailures(pi, sessionId);
  });
  pi.on("session_shutdown", () => {
    unwatch?.();
    unwatch = undefined;
  });
}
