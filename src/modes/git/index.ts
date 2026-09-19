import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type ModeDefinition,
  modeByName,
  registerMode,
} from "../../core/modal/api.ts";
import { createGitMode, installGitModeHost } from "./mode.ts";

const GIT_MODE: unique symbol = Symbol.for("orca.pi/git-mode");
// reset is optional for a definition retained from before lifecycle hooks existed.
type GitMode = ModeDefinition & { reset?(): void; [GIT_MODE]?: true };

/** Registers the git panel before the modal substrate installs its editor. */
export default function gitExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    const existing = modeByName("git") as GitMode | undefined;
    if (existing?.[GIT_MODE]) existing.reset?.();
    if (ctx.mode !== "tui") return;
    installGitModeHost(pi);
    // Keep the registered identity, but refresh its callbacks on reload too.
    if (existing?.[GIT_MODE]) {
      delete existing.render;
      delete existing.renderAbove;
      Object.assign(existing, createGitMode());
      return;
    }
    const mode: GitMode = createGitMode();
    mode[GIT_MODE] = true;
    registerMode(mode);
  });
}
