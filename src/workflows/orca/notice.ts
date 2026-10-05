import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  announce,
  type NoticeLevel,
  type NoticeSource,
} from "../../core/notice/api.ts";

/**
 * Orca's voice: the `modeOrca` key its themes define, else pi's purple, or
 * its magenta where the purple is the accent, so the mode box and every
 * Orca line in the chat read as one.
 */
export const ORCA: NoticeSource = {
  name: "orca",
  color: {
    key: "modeOrca",
    fallback: ["customMessageLabel", "thinkingXhigh", "thinkingHigh"],
  },
};

/** The entry type of Orca's lasting outcomes in the transcript. */
export const ORCA_NOTICE = "orca:notice";

/** Records a lasting Orca outcome in the transcript. */
export function orcaNotice(
  pi: ExtensionAPI,
  text: string,
  level: NoticeLevel = "info",
): void {
  announce(pi, ORCA_NOTICE, text, level);
}
