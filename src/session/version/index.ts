import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { VERSION_STATUS } from "../../core/footer/api.ts";
import { versionLabel } from "./read.ts";
import { runningVersion } from "./store.ts";

/**
 * Session module of the orca.pi extension: says which Orca runs here, as a
 * status of the session. The footer draws none of its own session; a hub
 * hears that of a session it hosts as it hears every status, and the footer
 * shows it in the room where it is another than the hub's, so a session
 * left on older code is seen there.
 */
export default function versionExtension(pi: ExtensionAPI): void {
  let current: object | undefined;
  pi.on("session_start", (_event, ctx) => {
    current = ctx;
    // Never awaited: nothing of a start waits for git.
    void runningVersion(pi).then((version) => {
      if (current !== ctx) return;
      try {
        ctx.ui.setStatus(VERSION_STATUS, `orca ${versionLabel(version)}`);
      } catch {
        // The session ended meanwhile: its successor says it.
      }
    });
  });
}
