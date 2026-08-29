import type { PickItem } from "./types.ts";

/**
 * Case-insensitive substring match over label, value, and description.
 *
 * An empty query returns the items array unchanged. The query is used
 * verbatim — spaces are significant filter characters and are never trimmed,
 * so labels containing spaces stay reachable.
 */
export function filterItems(items: PickItem[], query: string): PickItem[] {
  if (query === "") {
    return items;
  }
  const needle = query.toLowerCase();
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(needle) ||
      item.value.toLowerCase().includes(needle) ||
      item.description?.toLowerCase().includes(needle) === true,
  );
}
