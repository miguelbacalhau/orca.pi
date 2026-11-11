import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  findMode,
  type ModeDefinition,
  registerMode,
  unregisterMode,
} from "../../core/modal/api.ts";
import { createObjMode, installObjModeHost } from "./mode.ts";

/**
 * Marks this mode in the shared registry. The key never changes, so a build
 * that names the mode differently (before the rename it was `orca`) still
 * recognises the definition another build left there, and the other way
 * round.
 */
const OBJ_MODE: unique symbol = Symbol.for("orca.pi/orca-mode");
type ObjMode = ModeDefinition & { reset?(): void; [OBJ_MODE]?: true };

/** Registers the objective view before the modal substrate installs its editor. */
export default function objModeExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    // Found by its marker, not its name: a session that switches to a
    // worktree running a build that names the mode differently finds the
    // previous build's definition here, still holding the entry key.
    const existing = findMode((def) => (def as ObjMode)[OBJ_MODE] === true) as
      | ObjMode
      | undefined;
    // Every session replacement recreates the workflow's `progress` store, so
    // a subscription from the previous session is dropped here and the next
    // visit subscribes to the live one through the refreshed host.
    existing?.reset?.();
    if (ctx.mode !== "tui") return;
    installObjModeHost(pi);
    const mode: ObjMode = createObjMode();
    // Keep the registered identity, but refresh its callbacks on reload too.
    if (existing?.name === mode.name) {
      delete existing.render;
      delete existing.renderAbove;
      Object.assign(existing, mode);
      return;
    }
    // Another build's name for this mode: replace it, freeing its entry key.
    if (existing !== undefined) unregisterMode(existing.name);
    mode[OBJ_MODE] = true;
    registerMode(mode);
  });
}
