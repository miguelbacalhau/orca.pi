import type { MenuChoices, MenuDefinition, MenuProperty } from "./types.ts";

/**
 * One page as the component draws it: rows of resolved properties, with a
 * heading per column when the page is a grid. A list page has one cell per
 * row and no `columns`.
 */
export interface MenuPage {
  title: string;
  columns?: string[];
  rows: Array<{ label: string; cells: MenuProperty[] }>;
}

/**
 * Throws when a definition could not drive a coherent menu: duplicate property
 * keys, a property with no options or with duplicate option values, a
 * default that is not one of its options, or tabs that do not place every
 * property exactly once. File-name validity is not checked here —
 * `settingsFilePath` owns that.
 */
export function validateDefinition(def: MenuDefinition): void {
  const seenKeys = new Set<string>();
  for (const prop of def.properties) {
    if (seenKeys.has(prop.key)) {
      throw new Error(`duplicate property key "${prop.key}"`);
    }
    seenKeys.add(prop.key);
    validateProperty(prop);
  }
  if (def.tabs !== undefined) validateTabs(def, seenKeys);
}

function validateTabs(def: MenuDefinition, declared: Set<string>): void {
  if (def.tabs?.length === 0) throw new Error("tabs is empty");
  const placed = new Set<string>();
  for (const tab of def.tabs ?? []) {
    const keys =
      "keys" in tab
        ? tab.keys
        : tab.rows.flatMap((row) => {
            if (row.keys.length !== tab.columns.length) {
              throw new Error(
                `row "${row.label}" of tab "${tab.title}" has ${row.keys.length} cells for ${tab.columns.length} columns`,
              );
            }
            return row.keys;
          });
    if (keys.length === 0) throw new Error(`tab "${tab.title}" is empty`);
    for (const key of keys) {
      if (!declared.has(key)) {
        throw new Error(`tab "${tab.title}" names undeclared key "${key}"`);
      }
      if (placed.has(key)) throw new Error(`key "${key}" is placed twice`);
      placed.add(key);
    }
  }
  for (const key of declared) {
    if (!placed.has(key)) throw new Error(`key "${key}" is in no tab`);
  }
}

/** The pages `def` lays out, its properties resolved; trusts a validated definition. */
export function pagesFor(def: MenuDefinition): MenuPage[] {
  const byKey = new Map(def.properties.map((prop) => [prop.key, prop]));
  const at = (key: string) => byKey.get(key) as MenuProperty;
  const list = (title: string, props: MenuProperty[]): MenuPage => ({
    title,
    rows: props.map((prop) => ({ label: prop.label, cells: [prop] })),
  });
  if (def.tabs === undefined) return [list("", def.properties)];
  return def.tabs.map((tab) =>
    "keys" in tab
      ? list(tab.title, tab.keys.map(at))
      : {
          title: tab.title,
          columns: tab.columns,
          rows: tab.rows.map((row) => ({
            label: row.label,
            cells: row.keys.map(at),
          })),
        },
  );
}

/**
 * What `prop` offers when the other properties hold what `read` returns: its
 * own `options` and `default`, or its `dynamic` ones, checked like a
 * declaration.
 */
export function choicesOf(
  prop: MenuProperty,
  read: (key: string) => string,
): MenuChoices {
  if (prop.dynamic === undefined) return prop;
  const choices = prop.dynamic(read);
  validateProperty({ key: prop.key, ...choices });
  return choices;
}

/**
 * A reader of the effective values `stored` gives `properties`, for
 * `choicesOf`. It refuses a key that is undeclared or itself dynamic.
 */
export function readerOf(
  properties: readonly MenuProperty[],
  stored: Record<string, string>,
): (key: string) => string {
  return (key) => {
    const prop = properties.find((candidate) => candidate.key === key);
    if (prop === undefined) throw new Error(`unknown setting key "${key}"`);
    if (prop.dynamic !== undefined)
      throw new Error(`setting "${key}" is dynamic and cannot be depended on`);
    return effectiveValue(prop, stored);
  };
}

function validateProperty(prop: { key: string } & MenuChoices): void {
  if (prop.options.length === 0) {
    throw new Error(`property "${prop.key}" has no options`);
  }

  const seenValues = new Set<string>();
  for (const option of prop.options) {
    if (seenValues.has(option.value)) {
      throw new Error(
        `property "${prop.key}" has duplicate option value "${option.value}"`,
      );
    }
    seenValues.add(option.value);
  }

  if (!seenValues.has(prop.default)) {
    throw new Error(
      `property "${prop.key}" has default "${prop.default}", which is not one of its options`,
    );
  }
}

/**
 * The value to show and return for `prop`: the stored one (or an external
 * property's own) when it is still one of its options, else the default. An
 * unset key and a stale value that the declaration dropped are treated alike.
 * A dynamic property's options are the ones `stored` gives it, which takes
 * the `properties` it may depend on.
 */
export function effectiveValue(
  prop: MenuProperty,
  stored: Record<string, string>,
  properties: readonly MenuProperty[] = [],
): string {
  const value = prop.external ? prop.external.value : stored[prop.key];
  const choices = choicesOf(prop, readerOf(properties, stored));
  const isOffered = choices.options.some((option) => option.value === value);
  return isOffered ? value : choices.default;
}

/**
 * One entry per declared property, each a valid option value — the complete
 * map the menu component renders as-is. Stored keys no property declares are
 * left out (they stay in the file; the store preserves them).
 */
export function effectiveValues(
  properties: MenuProperty[],
  stored: Record<string, string>,
): Record<string, string> {
  // `Object.fromEntries` defines own properties, so a "__proto__" property key
  // yields a real entry instead of hitting Object.prototype's setter.
  return Object.fromEntries(
    properties.map((prop): [string, string] => [
      prop.key,
      effectiveValue(prop, stored, properties),
    ]),
  );
}

/**
 * The next declared option after `current`, wrapping past the last one. A
 * `current` that is not a declared option yields the first option.
 */
export function nextOption(prop: MenuChoices, current: string): string {
  const index = prop.options.findIndex((option) => option.value === current);
  const next = prop.options[(index + 1) % prop.options.length];
  return next.value;
}
