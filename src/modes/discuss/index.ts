import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createInsertMode,
  DISCUSS_NOTE,
  registerMode,
  unregisterMode,
} from "../../core/modal/api.ts";
import { ONE_DARK } from "../../core/theme/api.ts";

/**
 * Discuss mode, on `d`: insert, but the model is asked under each message sent
 * from it to change nothing. It blocks no tool, but what is sent from it is
 * no order to build a plan (`userOrder` of `session/origin`).
 */
export default function discussExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    // The registry outlives a reload: this code's definition takes over.
    unregisterMode("discuss");
    registerMode(
      createInsertMode({
        name: "discuss",
        label: "disc",
        entryKey: "d",
        color: { hue: ONE_DARK.cyan, fallback: "syntaxVariable" },
        note: DISCUSS_NOTE,
      }),
    );
  });
}
