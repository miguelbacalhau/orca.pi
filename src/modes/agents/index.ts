import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type ModeDefinition,
  modeByName,
  registerMode,
  registerViewCommand,
} from "../../core/modal/api.ts";
import { createAgentsMode } from "./mode.ts";

const AGENTS_MODE: unique symbol = Symbol.for("orca.pi/agents-mode");
type AgentsMode = ModeDefinition & { reset?(): void; [AGENTS_MODE]?: true };

/**
 * Registers the live agents view before the modal substrate installs its
 * editor. The chat line that says when a subagent fails, and pruning the
 * live registry for the new session, belong to `session/agents`. `/agents`
 * opens the view, as its key does.
 */
export default function agentsModeExtension(pi: ExtensionAPI): void {
  registerViewCommand(pi, {
    name: "agents",
    description: "Open the agents view, as a does: /agents",
  });
  pi.on("session_start", (_event, ctx) => {
    const existing = modeByName("agents") as AgentsMode | undefined;
    // View state never outlives its session.
    if (existing?.[AGENTS_MODE]) existing.reset?.();
    if (ctx.mode !== "tui") return;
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
}
