import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { arrive, toTell, wentIn } from "./api.ts";

/** The hidden message that tells the model of the questions that wait in the chat. */
export const ASKED_CONTEXT = "answers:context";

/**
 * Every message is noted as it reaches Pi, first of all: whoever rewrites it,
 * as `core/mentions` does, takes its time, in which another question may come,
 * and leaves another text. Nothing is ever taken from Pi here.
 */
export default function answersExtension(pi: ExtensionAPI): void {
  pi.on("input", ({ source, text }) => {
    arrive(text, source);
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "user") wentIn();
  });
  pi.on("agent_settled", wentIn);
  // With the message that begins the model's next run, and only what waits
  // by then: nothing is queued that a later question could go stale behind.
  pi.on("before_agent_start", () => {
    const told = toTell();
    return told.length
      ? {
          message: {
            customType: ASKED_CONTEXT,
            content: told.join("\n\n"),
            display: false,
          },
        }
      : undefined;
  });
}
