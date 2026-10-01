import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type ModeDefinition,
  modeByName,
  registerMode,
} from "../../core/modal/api.ts";
import { registerNotices } from "../../core/notice/api.ts";
import { pruneLiveAgents } from "../../core/subagents/api.ts";
import { createAgentsMode, sessionIdOf } from "./mode.ts";
import { AGENTS, AGENTS_NOTICE, watchFailures } from "./notice.ts";

const AGENTS_MODE: unique symbol = Symbol.for("orca.pi/agents-mode");
type AgentsMode = ModeDefinition & { reset?(): void; [AGENTS_MODE]?: true };

/**
 * Registers the live agents view before the modal substrate installs its
 * editor, and the chat line that says when a subagent of this session fails.
 */
export default function agentsModeExtension(pi: ExtensionAPI): void {
  registerNotices(pi, AGENTS_NOTICE, AGENTS);
  let unwatch: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    const existing = modeByName("agents") as AgentsMode | undefined;
    // View state never outlives its session; the live registry does, so
    // agents of the session just left are dropped from it here.
    if (existing?.[AGENTS_MODE]) existing.reset?.();
    pruneLiveAgents(sessionIdOf(ctx));
    if (ctx.mode !== "tui") return;
    unwatch?.();
    unwatch = watchFailures(pi, sessionIdOf(ctx));
    // Keep the registered identity, but refresh its callbacks on reload too.
    if (existing?.[AGENTS_MODE]) {
      delete existing.render;
      delete existing.renderAbove;
      Object.assign(existing, createAgentsMode());
      return;
    }
    const mode: AgentsMode = createAgentsMode();
    mode[AGENTS_MODE] = true;
    registerMode(mode);
  });
  pi.on("session_shutdown", () => {
    unwatch?.();
    unwatch = undefined;
  });
}
