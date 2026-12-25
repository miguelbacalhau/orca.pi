import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { followCalls } from "./follow.ts";
import { shellRenderers } from "./render.ts";

/**
 * The model's `bash` calls in the chat: one SHELL row per reply, which counts
 * its commands, and each command with its output only when opened. Which
 * calls are one reply's is read from the session (`session.ts`).
 */
export default function shellExtension(pi: ExtensionAPI): void {
  const groups = followCalls(pi, { counts: (name) => name === "bash" });
  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    return toolName === "bash" && base ? shellRenderers(base, groups) : base;
  });
}
