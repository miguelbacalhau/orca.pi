/**
 * The modal substrate's sibling-facing surface. Modules and extensions that
 * register a mode or a `:` command import from here and nowhere else:
 *
 * ```ts
 * import { registerMode } from "../modal/api.ts";
 * ```
 *
 * Registrations are live — the editor consults the registry on every keypress
 * and every render — so a sibling may register before or after the substrate's
 * own `session_start` wiring runs.
 */
export { modeByName, registerCommand, registerMode } from "./registry.ts";
export type {
  CommandDefinition,
  ModeContext,
  ModeDefinition,
  ModeMenu,
  ModeMenuItem,
} from "./types.ts";
