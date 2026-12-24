import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { askedNow, heard, takenAsAnswer } from "./api.ts";

/**
 * What a client over RPC sends reaches the extensions as it arrives, so it is
 * looked at here, first of all: whoever rewrites it, as `core/mentions` does,
 * takes its time, in which a question may come. What is typed never is: Pi may
 * hand that on much later, and the modal editor looks at it as it is sent.
 * Only what is said is heard here of both, before anybody rewrites it.
 */
export default function answersExtension(pi: ExtensionAPI): void {
  pi.on("input", ({ source, text }) => {
    if (source === "rpc" && takenAsAnswer(text, askedNow()))
      return { action: "handled" };
    if (source !== "extension") heard(text);
    return undefined;
  });
}
