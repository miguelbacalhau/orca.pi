import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createMenuComponent, type MenuOutcome } from "./component.ts";
import { changeSettings, readSettings, settingsFilePath } from "./store.ts";
import type { MenuDefinition, MenuProperty } from "./types.ts";
import {
  choicesOf,
  effectiveValue,
  effectiveValues,
  pagesFor,
  readerOf,
  validateDefinition,
} from "./values.ts";

export type {
  MenuChoices,
  MenuDefinition,
  MenuExternal,
  MenuOption,
  MenuProperty,
  MenuRow,
  MenuTab,
} from "./types.ts";

/**
 * Opens the settings menu for `def` and resolves when the user closes it.
 *
 * Every in-menu change is persisted the moment it happens: the component's
 * `onChange` writes the settings file as `setSettings` does, or hands an external
 * property's value to its own `write`, so there is nothing to confirm on
 * exit. A failed write propagates into the component's write-failure
 * contract — the change is discarded, the menu closes, and this promise
 * rejects with that fs error, leaving the file on its pre-change value.
 *
 * Rejects when called outside TUI mode — the error names the actual mode,
 * unconditionally, so a caller in the wrong mode always learns that first —
 * and, in TUI mode, when the definition itself is incoherent.
 */
export async function openMenu(
  ctx: ExtensionContext,
  def: MenuDefinition,
): Promise<void> {
  if (ctx.mode !== "tui") {
    // Guarded before validateDefinition (picker precedent) so the mode error is
    // what a non-TUI caller sees, whatever the definition looks like.
    throw new Error(
      `openMenu() requires TUI mode, but the current mode is "${ctx.mode}"`,
    );
  }
  validateDefinition(def);
  const filePath = settingsFile(ctx.cwd, def);
  // The component renders what it is handed verbatim, so it gets the complete
  // effective-value map — never the raw stored record, which may miss keys or
  // hold values the declaration has since dropped.
  const initialValues = effectiveValues(def.properties, readSettings(filePath));
  const outcome = await ctx.ui.custom<MenuOutcome>(
    (tui, theme, _keybindings, done) =>
      createMenuComponent({
        tui,
        theme,
        title: def.title,
        pages: pagesFor(def),
        initialValues,
        onChange: (key, value) => {
          const { external } = declaredProperty(def, key);
          if (external) {
            const now = { [key]: value };
            const written = external.write(value);
            return written instanceof Promise ? written.then(() => now) : now;
          }
          setSettings(ctx.cwd, def, [[key, value]]);
          // Another process may have changed the others meanwhile.
          return effectiveValues(
            def.properties.filter((prop) => !prop.external),
            readSettings(filePath),
          );
        },
        done,
      }),
  );
  if (outcome.kind === "error") {
    throw outcome.error;
  }
}

/** Where `def`'s settings live for `cwd`: its own directory or the cwd's. */
function settingsFile(
  cwd: string,
  def: Pick<MenuDefinition, "file" | "directory">,
): string {
  return settingsFilePath(cwd, def.file, def.directory);
}

/** The declared property for `key`, or a throw naming the unknown key. */
function declaredProperty(def: MenuDefinition, key: string): MenuProperty {
  const prop = def.properties.find((property) => property.key === key);
  if (!prop) {
    throw new Error(`unknown setting key "${key}"`);
  }
  return prop;
}

/** Like `declaredProperty`, but refusing an external property: its caller owns it. */
function fileProperty(def: MenuDefinition, key: string): MenuProperty {
  const prop = declaredProperty(def, key);
  if (prop.external) {
    throw new Error(
      `setting "${key}" is external; its caller reads and writes it`,
    );
  }
  return prop;
}

/**
 * The current value of `key`, read fresh from the settings file every call —
 * the file is the state, so nothing is cached. Returns the property's default
 * when the file is missing, the key unset, or the stored value no longer a
 * declared option. Works in every mode; no TUI needed.
 */
export function getSetting(
  cwd: string,
  def: MenuDefinition,
  key: string,
): string {
  const prop = fileProperty(def, key);
  return effectiveValue(
    prop,
    readSettings(settingsFile(cwd, def)),
    def.properties,
  );
}

/**
 * Every string the settings file holds, as written: no declaration is
 * consulted, so a caller that resolves the values by rules of its own reads
 * the file once. `{}` when the file is missing. Works in every mode.
 */
export function storedSettings(
  cwd: string,
  def: Pick<MenuDefinition, "file" | "directory">,
): Record<string, string> {
  return readSettings(settingsFile(cwd, def));
}

/**
 * The raw string stored for `key`, or `undefined` when the file is missing or
 * the key unset — without the option check `getSetting` applies, so a caller
 * can tell a stale value the declaration no longer offers from a real
 * default. Throws on an undeclared or external key. Works in every mode; no TUI needed.
 */
export function storedSetting(
  cwd: string,
  def: MenuDefinition,
  key: string,
): string | undefined {
  fileProperty(def, key);
  const stored = readSettings(settingsFile(cwd, def));
  return Object.hasOwn(stored, key) ? stored[key] : undefined;
}

/**
 * Persists `value` for `key` the same way an in-menu change does. Throws on an
 * undeclared key or a value that is not one of the property's options, and
 * propagates any fs failure to its caller. Works in every mode; no TUI needed.
 */
export function setSetting(
  cwd: string,
  def: MenuDefinition,
  key: string,
  value: string,
): void {
  setSettings(cwd, def, [[key, value]]);
}

/**
 * Persists several values at once, as one rewrite of the file. Every value
 * is checked against what its property offers once all of them are in
 * place, so a dynamic property is judged by the values it will sit beside,
 * and nothing is written unless all of them pass. A dynamic property whose
 * stored value the changes themselves invalidate (offered before them, not
 * after) is reset to its default in the same write, as the menu does; the
 * keys reset are returned. A value that was already outside its choices is
 * not this edit's to touch: it stays as written, for its reader to resolve
 * or report.
 */
export function setSettings(
  cwd: string,
  def: MenuDefinition,
  changes: ReadonlyArray<readonly [string, string]>,
): string[] {
  let resets: [string, string][] = [];
  changeSettings(settingsFile(cwd, def), (previous) => {
    const next: Record<string, string> = Object.fromEntries([
      ...Object.entries(previous),
      ...changes,
    ]);
    const read = readerOf(def.properties, next);
    const offers = (
      prop: MenuProperty,
      value: string | undefined,
      reader = read,
    ) =>
      choicesOf(prop, reader).options.some((option) => option.value === value);
    const before = readerOf(def.properties, previous);
    for (const [key, value] of changes)
      if (!offers(fileProperty(def, key), value))
        throw new Error(
          `value "${value}" is not a declared option of "${key}"`,
        );
    resets = def.properties
      .filter(
        (prop) =>
          prop.dynamic !== undefined &&
          prop.external === undefined &&
          Object.hasOwn(previous, prop.key) &&
          !changes.some(([key]) => key === prop.key) &&
          offers(prop, previous[prop.key], before) &&
          !offers(prop, next[prop.key]),
      )
      .map((prop): [string, string] => [
        prop.key,
        choicesOf(prop, read).default,
      ]);
    return [...changes, ...resets];
  });
  return resets.map(([key]) => key);
}
