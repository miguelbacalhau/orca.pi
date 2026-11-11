import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  findMode,
  type ModeDefinition,
  registerMode,
  unregisterMode,
} from "../../core/modal/api.ts";
import { createOrcaMode, installOrcaModeHost } from "./mode.ts";

/**
 * Marks this mode in the shared registry. The key never changes, so a build
 * that names the mode differently still recognises the definition another
 * build left there, and the other way round.
 */
const ORCA_MODE: unique symbol = Symbol.for("orca.pi/orca-mode");
type OrcaMode = ModeDefinition & { reset?(): void; [ORCA_MODE]?: true };

/** Registers the Orca run view before the modal substrate installs its editor. */
export default function orcaModeExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    // Found by its marker, not its name: a session that switches to a
    // worktree running a build that names the mode differently finds the
    // previous build's definition here, still holding the entry key.
    const existing = findMode((def) => (def as OrcaMode)[ORCA_MODE] === true) as
      | OrcaMode
      | undefined;
    // Every session replacement recreates the workflow's `progress` store, so
    // a subscription from the previous session is dropped here and the next
    // visit subscribes to the live one through the refreshed host.
    existing?.reset?.();
    if (ctx.mode !== "tui") return;
    installOrcaModeHost(pi);
    const mode: OrcaMode = createOrcaMode();
    // Keep the registered identity, but refresh its callbacks on reload too.
    if (existing?.name === mode.name) {
      delete existing.render;
      delete existing.renderAbove;
      Object.assign(existing, mode);
      return;
    }
    // Another build's name for this mode: replace it, freeing its entry key.
    if (existing !== undefined) unregisterMode(existing.name);
    mode[ORCA_MODE] = true;
    registerMode(mode);
  });
}
