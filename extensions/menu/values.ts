import type { MenuDefinition, MenuProperty } from "./types.ts";

/**
 * Throws when a definition could not drive a coherent menu: duplicate property
 * keys, a property with no options or with duplicate option values, or a
 * default that is not one of its options. File-name validity is not checked
 * here — `settingsFilePath` owns that.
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
}

function validateProperty(prop: MenuProperty): void {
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
 * The value to show and return for `prop`: the stored one when it is still a
 * declared option, else the default. An unset key and a stale value that the
 * declaration dropped are treated alike.
 */
export function effectiveValue(
  prop: MenuProperty,
  stored: Record<string, string>,
): string {
  const value = stored[prop.key];
  const isDeclared = prop.options.some((option) => option.value === value);
  return isDeclared ? value : prop.default;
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
      effectiveValue(prop, stored),
    ]),
  );
}

/**
 * The next declared option after `current`, wrapping past the last one. A
 * `current` that is not a declared option yields the first option.
 */
export function nextOption(prop: MenuProperty, current: string): string {
  const index = prop.options.findIndex((option) => option.value === current);
  const next = prop.options[(index + 1) % prop.options.length];
  return next.value;
}
