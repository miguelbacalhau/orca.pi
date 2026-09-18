/** One selectable value of a property; `value` is what gets persisted. */
export interface MenuOption {
  value: string;
  label: string;
  description?: string;
}

/**
 * A single setting: a fixed, non-empty set of options with unique values and a
 * `default` that is one of them. All values are strings — a boolean is a
 * two-option property.
 */
export interface MenuProperty {
  key: string;
  label: string;
  options: MenuOption[];
  default: string;
  description?: string;
}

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
}
