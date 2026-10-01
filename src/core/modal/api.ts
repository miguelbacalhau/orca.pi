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
 *
 * `registerSlashAlias` is the one helper built on top of the registry: it
 * registers a `:` command that dispatches to a `/` command of pi's, surviving
 * the extension re-import a worktree switch causes. `createScreenMode` builds
 * a mode whose full-height view is a stack of screens: a root plus the
 * details pushed from it, popped one at a time by Escape. `themeColor`
 * resolves a mode's color — possibly a key of its own that the active theme
 * may lack — to the key it draws with, for a mode's own rendering.
 * `pick` asks the user to choose in the input itself, in the built-in pick
 * mode; `confirm` is its yes-or-no form.
 */
export type { SlashAlias } from "./alias.ts";
export { registerSlashAlias } from "./alias.ts";
export { themeColor } from "./color.ts";
export {
  confirm,
  type PickChoice,
  type PickRequest,
  pick,
  pickAvailable,
} from "./pick.ts";
export { modeByName, registerCommand, registerMode } from "./registry.ts";
export { createScreenMode, type ScreenModeSpec } from "./screen.ts";
export type {
  CommandDefinition,
  CustomModeColor,
  ModeColor,
  ModeContext,
  ModeDefinition,
  ModeMenu,
  ModeMenuItem,
  Screen,
  ScreenStack,
} from "./types.ts";
