import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { shellRenderers } from "./render.ts";
import { SessionShellGroups } from "./session.ts";

/**
 * The model's `bash` calls in the chat: one SHELL row per reply, which counts
 * its commands, and each command with its output only when opened. Which
 * calls are one reply's is read from the session (`session.ts`).
 */
export default function shellExtension(pi: ExtensionAPI): void {
  const groups = new SessionShellGroups();
  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    return toolName === "bash" && base ? shellRenderers(base, groups) : base;
  });
  pi.on("session_start", (_event, ctx) => groups.attach(ctx.sessionManager));
  pi.on("session_tree", () => groups.reread());
  pi.on("agent_start", () => groups.setRunning(true));
  pi.on("agent_end", () => groups.setRunning(false));
}
