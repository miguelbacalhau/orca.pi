/**
 * The modal substrate's sibling-facing surface. Modules and extensions that
 * register a mode or a command-line command import from here and nowhere else:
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
 * registers a command-line command that dispatches to a `/` command of pi's, surviving
 * the extension re-import a worktree switch causes. An alias may carry a
 * `VerbTable`, the verbs the cmd line highlights after its name.
 * `createScreenMode` builds a mode whose full-height view is a stack of
 * screens: a root plus the details pushed from it, popped one at a time by
 * Escape; one with a `scroll` gets the wheel and Pi's keys for its chat. A
 * screen declares its keys once (`Key`, `KeyGroup`): `runKey` calls them,
 * `screenHints` is its last row, and `?` shows them all. `moveCursor` is how
 * every list's cursor moves. A mode's color is a `core/theme` `ModeColor`.
 * `createInsertMode` builds a mode that is insert with a note under what it
 * sends, and `markMessages` has a chat lead every message of the user's with a chip,
 * which names that mode in the note's place.
 * `pick` asks the user to choose in the input itself, in the built-in pick
 * mode; `confirm` is its yes-or-no form and `input` asks for a line of text.
 * Every question of ours that takes the input goes through these three, which
 * is where asking in the terminal and asking a client over RPC part.
 *
 * `openMode` shows a mode's view for a command the user typed bare, and says
 * whether it could: never for a tool.
 *
 * A `Room` is another conversation the input talks to in place of Pi's own,
 * the hub's: `enterRoom` draws it over Pi's chat and sends it what is typed,
 * `leaveRoom` goes back.
 * Every message goes with the question that was in its chat when it was sent
 * (`core/answers`, `Room.asking`).
 * A conversation may have something to read beside it, a plan or a spec: its
 * host says what (`Presents`: `presentInHub` for Pi's own, `Room.presents`),
 * and `viewerChanged` when that may be another thing.
 */
export type { SlashAlias } from "./alias.ts";
export {
  dispatch,
  openView,
  registerSlashAlias,
  registerViewCommand,
  type ViewCommand,
  viewUsage,
} from "./alias.ts";
export { createInsertMode, MODE_LABEL_WIDTH } from "./editor.ts";
export { hubWaits } from "./held.ts";
export {
  type Key,
  type KeyGroup,
  keyHints,
  runKey,
  screenHints,
  type WayOut,
} from "./keys.ts";
export { markMessages } from "./note.ts";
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
  tell,
} from "./pick.ts";
export {
  findMode,
  modeByName,
  registerCommand,
  registerMode,
  unregisterMode,
} from "./registry.ts";
export {
  currentRoom,
  enterRoom,
  giveBack,
  inRoom,
  leaveRoom,
  movable,
  now,
  onRoomChange,
  openMode,
  type Room,
  type RoomInput,
  type RoomRuns,
  reloadPi,
  renderRoom,
  type Sent,
  type Target,
  typedSince,
  whenGiven,
} from "./room.ts";
export { createScreenMode, type ScreenModeSpec } from "./screen.ts";
export {
  moveCursor,
  PAGE_HINT,
  SCROLL_HINT,
  type Scroll,
  scrollKey,
  scrollRows,
  scrollView,
} from "./scroll.ts";
export type {
  Cell,
  CommandDefinition,
  ModeContext,
  ModeDefinition,
  ModeMenu,
  ModeMenuItem,
  Screen,
  ScreenStack,
  VerbTable,
} from "./types.ts";
export {
  type Presentation,
  type Presents,
  presentInHub,
  viewerChanged,
} from "./viewer.ts";
