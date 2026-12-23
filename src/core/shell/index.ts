import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { shellRenderers } from "./render.ts";

/** The model's `bash` calls in the chat: a SHELL chip and the command, the output only when expanded. */
export default function shellExtension(pi: ExtensionAPI): void {
  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    return toolName === "bash" && base ? shellRenderers(base) : base;
  });
}
