import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type ModeDefinition,
  modeByName,
  registerMode,
} from "../../core/modal/api.ts";
import { createHealthMode } from "./mode.ts";

const HEALTH_MODE: unique symbol = Symbol.for("orca.pi/health-mode");
type HealthMode = ModeDefinition & { reset?(): void; [HEALTH_MODE]?: true };

/**
 * Registers the health view before the modal substrate installs its editor.
 * The list it draws is the session's (`workflows/orca`), read there; the
 * mode holds no host, for it asks nothing of Pi but what a key's context has.
 */
export default function healthModeExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    const existing = modeByName("health") as HealthMode | undefined;
    // View state never outlives its session.
    if (existing?.[HEALTH_MODE]) existing.reset?.();
    if (ctx.mode !== "tui") return;
    // Keep the registered identity, but refresh its callbacks on reload too.
    if (existing?.[HEALTH_MODE]) {
      delete existing.render;
      delete existing.renderAbove;
      Object.assign(existing, createHealthMode());
      return;
    }
    const mode: HealthMode = createHealthMode();
    mode[HEALTH_MODE] = true;
    registerMode(mode);
  });
}
