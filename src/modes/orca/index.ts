import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type ModeDefinition,
  modeByName,
  registerMode,
} from "../../core/modal/api.ts";
import { createOrcaMode, installOrcaModeHost } from "./mode.ts";

const ORCA_MODE: unique symbol = Symbol.for("orca.pi/orca-mode");
type OrcaMode = ModeDefinition & { reset?(): void; [ORCA_MODE]?: true };

/** Registers the Orca run view before the modal substrate installs its editor. */
export default function orcaModeExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    const existing = modeByName("orca") as OrcaMode | undefined;
    // Every session replacement recreates the workflow's `progress` store, so
    // a subscription from the previous session is dropped here and the next
    // visit subscribes to the live one through the refreshed host.
    if (existing?.[ORCA_MODE]) existing.reset?.();
    if (ctx.mode !== "tui") return;
    installOrcaModeHost(pi);
    // Keep the registered identity, but refresh its callbacks on reload too.
    if (existing?.[ORCA_MODE]) {
      delete existing.render;
      delete existing.renderAbove;
      Object.assign(existing, createOrcaMode());
      return;
    }
    const mode: OrcaMode = createOrcaMode();
    mode[ORCA_MODE] = true;
    registerMode(mode);
  });
}
