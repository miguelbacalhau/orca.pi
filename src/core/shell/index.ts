import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ownCommand } from "../execution/api.ts";
import { followCalls } from "./follow.ts";
import { shellRenderers } from "./render.ts";

/**
 * The model's `bash` calls in the chat: one SHELL row per reply, which counts
 * its commands, and each command with its output only when opened. Which
 * calls are one reply's is read from the session (`session.ts`). And the
 * user's own `!` commands are told to whoever ends them as the process quits.
 */
export default function shellExtension(pi: ExtensionAPI): void {
  const groups = followCalls(pi, { counts: (name) => name === "bash" });
  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    return toolName === "bash" && base ? shellRenderers(base, groups) : base;
  });
  // Pi runs it, or whichever extension takes it after this one: nothing is
  // decided here. Pi ends its shell only late in its shutdown, which a quit
  // that a tool holds back never reaches.
  pi.on("user_bash", (event, ctx) => {
    const since = Date.now();
    // Pi writes a command into the session once it ended, or with the end
    // of the turn it ran beside.
    ownCommand(event.command, () =>
      ctx.sessionManager.getEntries().some((entry) => {
        if (entry.type !== "message") return false;
        const { message } = entry;
        return (
          message.role === "bashExecution" &&
          message.command === event.command &&
          message.timestamp >= since
        );
      }),
    );
  });
}
