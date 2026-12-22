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
 * the extension re-import a worktree switch causes. An alias may carry a
 * `VerbTable`, the verbs the cmd line highlights after its name.
 * `createScreenMode` builds a mode whose full-height view is a stack of
 * screens: a root plus the details pushed from it, popped one at a time by
 * Escape. A mode's color is a `core/theme` `ModeColor`.
 * `pick` asks the user to choose in the input itself, in the built-in pick
 * mode; `confirm` is its yes-or-no form and `input` asks for a line of text.
 * Every question of ours goes through these three, which is where asking in
 * the terminal and asking a client over RPC part.
 */
export type { SlashAlias } from "./alias.ts";
export { registerSlashAlias } from "./alias.ts";
export {
  confirm,
  endQuestions,
  input,
  type PickChoice,
  type PickRequest,
  pick,
  pickAvailable,
  pickPending,
  questionsEnded,
  runCommand,
  withdrawQuestions,
} from "./pick.ts";
export {
  findMode,
  modeByName,
  registerCommand,
  registerMode,
  unregisterMode,
} from "./registry.ts";
export { createScreenMode, type ScreenModeSpec } from "./screen.ts";
export type {
  CommandDefinition,
  ModeContext,
  ModeDefinition,
  ModeMenu,
  ModeMenuItem,
  Screen,
  ScreenStack,
  VerbTable,
} from "./types.ts";
