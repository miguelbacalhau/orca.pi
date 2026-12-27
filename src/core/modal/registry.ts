import type { Theme } from "@earendil-works/pi-coding-agent";
import type { CommandDefinition, ModeDefinition } from "./types.ts";

/** The two stores every modal accessor shares: modes by name, commands by name. */
export interface ModalRegistry {
  modes: Map<string, ModeDefinition>;
  commands: Map<string, CommandDefinition>;
  /** What the terminal's chat draws with, once a session has one. */
  theme?: Theme;
  /**
   * Shows the view of a mode, by the editor that is mounted: here, and not
   * only in that editor's own module, since a mode of another load of the
   * extension opens its view by a command too.
   */
  open?(name: string): boolean;
}

/**
 * Well-known anchor for the single registry instance. Pi's extension loader
 * gives every extension it loads its own jiti instance with
 * `moduleCache: false`: the orca.pi extension is one load graph, each
 * demo harness loaded with `-e` is another, and a third-party extension
 * that registers a mode is a third. Module-level state is not shared across
 * those load graphs; a `Symbol.for` key on `globalThis` is, because the
 * symbol registry is per-realm rather than per-module-evaluation.
 */
const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");

/** The mode name reserved for the editor's built-in hub mode. */
const RESERVED_MODE_NAME = "normal";

/** DEL is a control key, not text — the same exclusion `routeNormal` applies. */
const DEL = 127;

function isPrintableChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 32 && code !== DEL;
}

/**
 * A usable mode name: non-empty, all-lowercase (so two modes cannot differ by
 * case alone), and free of whitespace and control characters, which would
 * corrupt the mode box the editor renders from the name.
 */
function isValidModeName(name: string): boolean {
  if (name.length === 0 || name !== name.toLowerCase()) return false;
  return [...name].every((char) => isPrintableChar(char) && char !== " ");
}

/**
 * A usable entry key: exactly the single printable character `routeNormal`
 * matches against. Anything else registers a mode normal mode can never reach.
 */
function isValidEntryKey(key: string): boolean {
  return key.length === 1 && isPrintableChar(key);
}

/** The shared registry, created on first access. */
export function modalRegistry(): ModalRegistry {
  const holder = globalThis as Record<symbol, ModalRegistry | undefined>;
  let registry = holder[REGISTRY_KEY];
  if (registry === undefined) {
    registry = { modes: new Map(), commands: new Map() };
    holder[REGISTRY_KEY] = registry;
  }
  return registry;
}

/**
 * Register a mode. Throws on a name or `entryKey` that breaks the
 * `ModeDefinition` contract, on a duplicate name, on an `entryKey` another mode
 * already claims, or on the reserved name `"normal"`; a rejected registration
 * leaves the registry untouched.
 */
export function registerMode(def: ModeDefinition): void {
  const registry = modalRegistry();

  if (!isValidModeName(def.name)) {
    throw new Error(
      `mode name ${JSON.stringify(def.name)} must be a non-empty lowercase id without spaces or control characters`,
    );
  }
  if (def.entryKey !== undefined && !isValidEntryKey(def.entryKey)) {
    throw new Error(
      `entry key ${JSON.stringify(def.entryKey)} for mode "${def.name}" must be a single printable character`,
    );
  }
  if (def.name === RESERVED_MODE_NAME) {
    throw new Error(
      `mode name "${RESERVED_MODE_NAME}" is reserved for the built-in hub mode`,
    );
  }
  if (registry.modes.has(def.name)) {
    throw new Error(`mode "${def.name}" is already registered`);
  }
  if (def.entryKey !== undefined) {
    const clash = modeByEntryKey(def.entryKey);
    if (clash !== undefined) {
      throw new Error(
        `entry key "${def.entryKey}" is already taken by mode "${clash.name}"`,
      );
    }
  }

  registry.modes.set(def.name, def);
}

/**
 * Remove the mode named `name`. Returns whether a mode was registered under
 * it. A mode that is renamed between builds uses this to drop the definition
 * an earlier evaluation registered under its old name, freeing its entry key.
 */
export function unregisterMode(name: string): boolean {
  return modalRegistry().modes.delete(name);
}

/**
 * Register a command-line command. Throws on a duplicate name, leaving the earlier
 * registration in place.
 */
export function registerCommand(def: CommandDefinition): void {
  const registry = modalRegistry();
  if (registry.commands.has(def.name)) {
    throw new Error(`command "/${def.name}" is already registered`);
  }
  registry.commands.set(def.name, def);
}

/** The registered mode named `name`, or undefined. */
export function modeByName(name: string): ModeDefinition | undefined {
  return modalRegistry().modes.get(name);
}

/**
 * The first registered mode `match` accepts, in registration order, or
 * undefined. Lets a mode find the definition an earlier evaluation left by a
 * marker of its own rather than by a name that may have changed since.
 */
export function findMode(
  match: (def: ModeDefinition) => boolean,
): ModeDefinition | undefined {
  for (const def of modalRegistry().modes.values()) {
    if (match(def)) return def;
  }
  return undefined;
}

/**
 * The registered mode whose `entryKey` is `key`, or undefined. Modes without an
 * entry key never match, so they are unreachable from normal mode by keypress.
 */
export function modeByEntryKey(key: string): ModeDefinition | undefined {
  for (const def of modalRegistry().modes.values()) {
    if (def.entryKey === key) return def;
  }
  return undefined;
}

/**
 * Whether `def` is a view: a mode that fills the screen and has a key that
 * opens it. Insert and the modes like it type in the input, and are none.
 */
export function isView(def: ModeDefinition): boolean {
  return (
    def.entryKey !== undefined &&
    def.renderScreen !== undefined &&
    def.textInput !== true
  );
}

/** The registered views, in registration order: see `isView`. */
export function viewModes(): ModeDefinition[] {
  return [...modalRegistry().modes.values()].filter(isView);
}

/** The registered command named `name` (no `:` prefix), or undefined. */
export function commandByName(name: string): CommandDefinition | undefined {
  return modalRegistry().commands.get(name);
}
