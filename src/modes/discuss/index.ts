import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createInsertMode,
  registerMode,
  unregisterMode,
} from "../../core/modal/api.ts";
import { ONE_DARK } from "../../core/theme/api.ts";

/**
 * Discuss mode, on `d`: insert, but the model is asked under each message sent
 * from it to change nothing. It blocks nothing, and nothing else knows of it.
 */
export default function discussExtension(pi: ExtensionAPI): void {
  // Also without a terminal: a session of the hub's gets what was sent from its
  // room, and knows the note by the mode (`withoutNotes`).
  pi.on("session_start", () => {
    // The registry outlives a reload: this code's definition takes over.
    unregisterMode("discuss");
    registerMode(
      createInsertMode({
        name: "discuss",
        label: "disc",
        entryKey: "d",
        color: { hue: ONE_DARK.cyan, fallback: "syntaxVariable" },
        note: "Discuss only: talk this through and make no code changes.",
      }),
    );
  });
}
