import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setStatusColor, setStatusShorter } from "../footer/api.ts";
import { followNotifications } from "./registry.ts";
import {
  NOTIFICATIONS_STATUS,
  notificationStatus,
  statusOf,
} from "./status.ts";

/**
 * Says in the footer what waits for the user: one status for the whole
 * list, set anew whenever a source says that its part changed. It is plain
 * text; how it looks and what it says on a narrow row is told to the
 * footer for the very text that was set.
 */
export default function notificationsExtension(pi: ExtensionAPI): void {
  setStatusColor(NOTIFICATIONS_STATUS, (text) => statusOf(text)?.color);
  setStatusShorter(
    NOTIFICATIONS_STATUS,
    (text) => statusOf(text)?.shorter ?? [],
  );
  let unfollow: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    unfollow?.();
    /** What this session's footer was last given: none yet. */
    let said: { text: string | undefined } | undefined;
    const tell = (): void => {
      const text = notificationStatus();
      // A source may say that it changed where the status stays what it is.
      if (said && said.text === text) return;
      said = { text };
      try {
        ctx.ui.setStatus(NOTIFICATIONS_STATUS, text);
      } catch {
        // A context that ended has no footer.
      }
    };
    unfollow = followNotifications(tell);
    tell();
  });
  pi.on("session_shutdown", () => {
    unfollow?.();
    unfollow = undefined;
  });
}
