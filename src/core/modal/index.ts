import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { dressPi } from "../chat/api.ts";
import { builtinCommands, createCmdMode, createShellMode } from "./cmdline.ts";
import {
  createInsertMode,
  type EditorFactory,
  modalEditorFactory,
} from "./editor.ts";
import { dropHeld, hearNotices, holdHubUI } from "./held.ts";
import { hideNotes, sentFrom } from "./note.ts";
import { createPickMode, endQuestions } from "./pick.ts";
import {
  commandByName,
  modalRegistry,
  modeByEntryKey,
  modeByName,
  registerCommand,
  registerMode,
} from "./registry.ts";
import { inputBusy } from "./room.ts";
import type { CommandDefinition, ModeDefinition } from "./types.ts";

/** Brand on the factory this substrate installs in the editor slot. */
const MODAL_FACTORY: unique symbol = Symbol.for("orca.pi/modal-editor-factory");

/**
 * Brand on the modes and commands this substrate seeds, so a later wiring pass
 * can tell its own earlier seed (replace it with the current code's definition)
 * from a sibling's registration under the same name or entry key (a conflict).
 */
const SUBSTRATE_SEED: unique symbol = Symbol.for(
  "orca.pi/modal-substrate-seed",
);

/**
 * Anchor for the editor factory that was in the slot before this substrate
 * ever installed its own — the one insert mode delegates to. It lives on
 * `globalThis` for the same reason the registry does: pi gives every extension
 * it loads — the orca.pi extension, each demo harness loaded with `-e`, any
 * third-party extension — its own jiti instance, so module-level state is not
 * shared between those load graphs.
 */
const PREVIOUS_FACTORY: unique symbol = Symbol.for(
  "orca.pi/modal-previous-factory",
);

type Branded<T, B extends symbol> = T & { [K in B]?: true };
type TaggedFactory = Branded<EditorFactory, typeof MODAL_FACTORY>;
type Seed<T> = Branded<T, typeof SUBSTRATE_SEED>;

/** Whether a factory is one this substrate installed. */
function isModalFactory(factory: EditorFactory | undefined): boolean {
  return (factory as TaggedFactory | undefined)?.[MODAL_FACTORY] === true;
}

function markSeed<T extends object>(def: T): T {
  (def as Seed<T>)[SUBSTRATE_SEED] = true;
  return def;
}

function isSeed(def: object | undefined): boolean {
  return (def as Seed<object> | undefined)?.[SUBSTRATE_SEED] === true;
}

/**
 * Everything that blocks seeding this mode — both its name and its entry key,
 * which distinct siblings can hold independently, so neither claim shortcuts
 * the other. Empty when the way is clear.
 */
function modeConflicts(def: ModeDefinition): string[] {
  const conflicts: string[] = [];
  const byName = modeByName(def.name);
  if (byName !== undefined && !isSeed(byName)) {
    conflicts.push(`mode name "${def.name}"`);
  }
  const byKey =
    def.entryKey === undefined ? undefined : modeByEntryKey(def.entryKey);
  // A single sibling holding both is one conflict, reported under its name.
  if (byKey !== undefined && byKey !== byName && !isSeed(byKey)) {
    conflicts.push(`entry key "${def.entryKey}", held by mode "${byKey.name}"`);
  }
  return conflicts;
}

/** What blocks seeding this command, or empty when the way is clear. */
function commandConflicts(def: CommandDefinition): string[] {
  const claim = commandByName(def.name);
  return claim === undefined || isSeed(claim) ? [] : [`command "/${def.name}"`];
}

/**
 * The registered mode names the fresh seeds displace: every survivor holding
 * one of their names or entry keys. Whatever is left holding either got past
 * the conflict check, so it is this substrate's own seed from an earlier
 * evaluation — possibly registered under a name this build no longer uses
 * while still claiming `i` or `/`. Matching on the entry key too is what keeps
 * such a survivor from tripping `registerMode`'s duplicate-key check mid-write.
 */
function displacedModeNames(modes: ModeDefinition[]): string[] {
  const displaced = new Set<string>();
  for (const mode of modes) {
    const byName = modeByName(mode.name);
    if (byName !== undefined) {
      displaced.add(byName.name);
    }
    const byKey =
      mode.entryKey === undefined ? undefined : modeByEntryKey(mode.entryKey);
    if (byKey !== undefined) {
      displaced.add(byKey.name);
    }
  }
  return [...displaced];
}

/**
 * Seeds the substrate's own modes and commands, all or nothing. A name or entry
 * key another extension already holds is fatal and reported before anything is
 * written: insert, cmd, and shell are the only ways out of normal mode, so a substrate
 * that quietly yielded one of them would strand the session in an editor that
 * types nothing. Failing here is loud but harmless — pi reports a throwing
 * `session_start` handler as an extension error and leaves the stock editor in
 * place (`dist/core/extensions/runner.js:596-605`).
 *
 * The substrate's own earlier seed is not a conflict: it is replaced by the
 * freshly created definition. The registry outlives module evaluation (it is
 * anchored on `globalThis`), so a seed surviving a reload or upgrade is old
 * code — keeping it would pin the session to definitions this build no longer
 * describes, colors and all. Every wire installs the current ones.
 */
function seedRegistry(): void {
  const modes = [
    createInsertMode(),
    createCmdMode(),
    createShellMode(),
    createPickMode(),
  ];
  const commands = builtinCommands();

  const conflicts = [
    ...modes.flatMap(modeConflicts),
    ...commands.flatMap(commandConflicts),
  ];
  if (conflicts.length > 0) {
    throw new Error(
      `modal substrate cannot wire: ${conflicts.join("; ")} already registered by another extension`,
    );
  }

  // Every surviving claim on one of these names or entry keys is this
  // substrate's own seed from an earlier evaluation. Drop them all before
  // registering any replacement, so no stale claim is left to reject a fresh
  // definition after the first write has already landed.
  const registry = modalRegistry();
  for (const name of displacedModeNames(modes)) {
    registry.modes.delete(name);
  }
  for (const command of commands) {
    registry.commands.delete(command.name);
  }
  for (const mode of modes) {
    registerMode(markSeed(mode));
  }
  for (const command of commands) {
    registerCommand(markSeed(command));
  }
}

/**
 * Installs a factory closed over *this* event's context. `session_start` also
 * fires on reload, new, resume, and fork, each carrying a fresh
 * `ExtensionContext`, so keeping the first factory would leave every mode and
 * command-line command aborting and shutting down through a stale context.
 *
 * The delegation base is the factory that held the slot before this substrate
 * first took it, remembered across those re-installs. A factory carrying the
 * substrate's own brand is always replaced and never becomes the base, so
 * re-installing can never wrap the substrate around itself.
 */
function installEditor(ctx: ExtensionContext): () => void {
  const holder = globalThis as Record<symbol, EditorFactory | undefined>;
  const slot = ctx.ui.getEditorComponent();

  if (!(PREVIOUS_FACTORY in holder)) {
    // First wire. Property existence, not the stored value, is the question:
    // "no editor was installed before us" is itself worth remembering.
    holder[PREVIOUS_FACTORY] = isModalFactory(slot) ? undefined : slot;
  } else if (slot !== undefined && !isModalFactory(slot)) {
    // Another extension took the slot after us; it is the new base.
    holder[PREVIOUS_FACTORY] = slot;
  }

  const factory = modalEditorFactory(ctx, holder[PREVIOUS_FACTORY]);
  // Brand before installing, so nothing can ever observe an unbranded factory
  // of ours in the slot and mistake it for a wrappable stranger.
  (factory as TaggedFactory)[MODAL_FACTORY] = true;
  ctx.ui.setEditorComponent(factory);
  return factory.dispose;
}

/**
 * Core module of the orca.pi extension: it takes over the editor slot with the
 * modal editor and seeds the registry with insert mode, cmd mode, shell mode,
 * pick mode, and the builtin commands. Sibling modules — other core modules,
 * demo harnesses, and third-party extensions — add their own modes and
 * commands through `./api.ts`.
 *
 * The wiring happens on `session_start` rather than at module scope, because
 * only the event carries the context that says whether this is a TUI session
 * and what editor factory (if any) is already installed.
 */
export default function modalExtension(pi: ExtensionAPI): void {
  let disposeEditor: (() => void) | undefined;
  hideNotes(pi);
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") {
      // A passive takeover, not a command: elsewhere there is nothing to do
      // and nothing to complain about.
      return;
    }

    // Seeding first, and before any write of its own: its throw must leave the
    // registry, the editor slot, and the remembered base all untouched.
    seedRegistry();
    modalRegistry().theme = ctx.ui.theme;
    dressPi(ctx.ui.theme, sentFrom);
    holdHubUI(ctx.ui);
    hearNotices();
    disposeEditor?.();
    disposeEditor = installEditor(ctx);
  });
  // Another session replaces the editor; what a reload does is refused where it
  // is typed, since Pi asks no extension about one.
  const hold = (_event: unknown, ctx: ExtensionContext) => {
    const busy = inputBusy();
    if (busy === undefined) return;
    ctx.ui.notify(busy, "warning");
    return { cancel: true };
  };
  pi.on("session_before_switch", hold);
  pi.on("session_before_fork", hold);
  pi.on("session_shutdown", (_event, ctx) => {
    disposeEditor?.();
    disposeEditor = undefined;
    dropHeld();
    endQuestions(ctx);
  });
}
