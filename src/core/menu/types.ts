/** One selectable value of a property; `value` is what gets persisted. */
export interface MenuOption {
  value: string;
  label: string;
  description?: string;
}

/**
 * A setting whose home is not the settings file — git config, say. The
 * caller reads `value` when it builds the definition and `write` persists a
 * choice, possibly asynchronously. The menu shows and writes it like any
 * other property; `getSetting`, `storedSetting`, and `setSetting` refuse it,
 * since the caller already owns both directions.
 */
export interface MenuExternal {
  value: string;
  write: (value: string) => void | Promise<void>;
}

/** What a property offers at one moment: its options and the default among them. */
export interface MenuChoices {
  options: MenuOption[];
  default: string;
}

/**
 * A single setting: a fixed, non-empty set of options with unique values and a
 * `default` that is one of them. All values are strings — a boolean is a
 * two-option property.
 */
export interface MenuProperty extends MenuChoices {
  key: string;
  label: string;
  description?: string;
  external?: MenuExternal;
  /**
   * Makes what the property offers depend on other properties: called with
   * a reader of their current values, it returns the choices that apply
   * then, in place of `options` and `default`. Those two stay the
   * declaration: `options` lists every option any state can offer, which
   * sizes a grid column. The reader serves properties without a `dynamic`
   * of their own, so a dependency never chains. When a change elsewhere
   * leaves this property's value outside its new choices, the value is
   * reset to the new default and persisted like any other change.
   */
  dynamic?: (value: (key: string) => string) => MenuChoices;
}

/** One grid row: its label and one property key per column. */
export interface MenuRow {
  label: string;
  keys: string[];
}

/**
 * One page of a tabbed menu, naming properties by key: a list, one property
 * per row, or a grid with a heading per column and a key per cell.
 */
export type MenuTab =
  | { title: string; keys: string[] }
  | { title: string; columns: string[]; rows: MenuRow[] };

/**
 * What a calling extension declares: the settings file it owns plus the
 * properties stored in it. `file` is a base name (no path separators); the
 * store resolves it under `directory` when given, else under
 * `<cwd>/.pi/settings/`. Property keys are unique.
 */
export interface MenuDefinition {
  title: string;
  file: string;
  /**
   * Absolute directory the settings file resolves under, for a caller whose
   * settings must outlive the cwd — one shared across a repository's
   * worktrees, say. Created on first write. Default: `<cwd>/.pi/settings/`.
   */
  directory?: string;
  properties: MenuProperty[];
  /**
   * How the menu lays `properties` out. Every property appears in exactly one
   * tab. Default: one untitled list of every property in declaration order.
   */
  tabs?: MenuTab[];
}
