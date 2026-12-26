import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type ModeDefinition,
  modeByName,
  registerMode,
  registerViewCommand,
} from "../../core/modal/api.ts";
import { createNotificationsMode } from "./mode.ts";

const NOTIFICATIONS_MODE: unique symbol = Symbol.for(
  "orca.pi/notifications-mode",
);
type NotificationsMode = ModeDefinition & {
  reset?(): void;
  [NOTIFICATIONS_MODE]?: true;
};

/**
 * Registers the notifications view before the modal substrate installs its
 * editor. The list it draws is `core/notifications`', asked of its sources;
 * the mode holds no host, for it asks nothing of Pi but what a key's
 * context has. `/notifications` opens the view, as its key does.
 */
export default function notificationsModeExtension(pi: ExtensionAPI): void {
  registerViewCommand(pi, {
    name: "notifications",
    description: "Open the notifications view, as n does: /notifications",
  });
  pi.on("session_start", (_event, ctx) => {
    const existing = modeByName("notifications") as
      | NotificationsMode
      | undefined;
    // View state never outlives its session.
    if (existing?.[NOTIFICATIONS_MODE]) existing.reset?.();
    if (ctx.mode !== "tui") return;
    // Keep the registered identity, but refresh its callbacks on reload too.
    if (existing?.[NOTIFICATIONS_MODE]) {
      delete existing.render;
      delete existing.renderAbove;
      Object.assign(existing, createNotificationsMode());
      return;
    }
    const mode: NotificationsMode = createNotificationsMode();
    mode[NOTIFICATIONS_MODE] = true;
    registerMode(mode);
  });
}
