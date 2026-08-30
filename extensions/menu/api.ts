import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createMenuComponent, type MenuOutcome } from "./component.ts";
import { readSettings, settingsFilePath, writeSetting } from "./store.ts";
import type { MenuDefinition, MenuProperty } from "./types.ts";
import {
  effectiveValue,
  effectiveValues,
  validateDefinition,
} from "./values.ts";

export type { MenuDefinition, MenuOption, MenuProperty } from "./types.ts";

/**
 * Opens the settings menu for `def` and resolves when the user closes it.
 *
 * Every in-menu change is persisted the moment it happens: the component's
 * `onChange` writes the settings file directly, so there is nothing to confirm
 * on exit. A failed write propagates into the component's write-failure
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
  const filePath = settingsFilePath(ctx.cwd, def.file);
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
        properties: def.properties,
        initialValues,
        onChange: (key, value) => writeSetting(filePath, key, value),
        done,
      }),
  );
  if (outcome.kind === "error") {
    throw outcome.error;
  }
}

/** The declared property for `key`, or a throw naming the unknown key. */
function declaredProperty(def: MenuDefinition, key: string): MenuProperty {
  const prop = def.properties.find((property) => property.key === key);
  if (!prop) {
    throw new Error(`unknown setting key "${key}"`);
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
  ctx: ExtensionContext,
  def: MenuDefinition,
  key: string,
): string {
  const prop = declaredProperty(def, key);
  return effectiveValue(
    prop,
    readSettings(settingsFilePath(ctx.cwd, def.file)),
  );
}

/**
 * Persists `value` for `key` the same way an in-menu change does. Throws on an
 * undeclared key or a value that is not one of the property's options, and
 * propagates any fs failure to its caller. Works in every mode; no TUI needed.
 */
export function setSetting(
  ctx: ExtensionContext,
  def: MenuDefinition,
  key: string,
  value: string,
): void {
  const prop = declaredProperty(def, key);
  if (!prop.options.some((option) => option.value === value)) {
    throw new Error(`value "${value}" is not a declared option of "${key}"`);
  }
  writeSetting(settingsFilePath(ctx.cwd, def.file), key, value);
}
