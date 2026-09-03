import type { PickItem } from "./types.ts";

/**
 * Returns a new set with `value` toggled; the input set is never mutated.
 * `PickItem.value` is the identity key for multi-select state, so items
 * sharing a value toggle together by design.
 */
export function toggleValue(
  selected: ReadonlySet<string>,
  value: string,
): Set<string> {
  const next = new Set(selected);
  if (next.has(value)) {
    next.delete(value);
  } else {
    next.add(value);
  }
  return next;
}

/**
 * The items whose value is in `selected`, in the original items order —
 * confirmation order is list order, not toggle order. The returned array holds
 * the caller's original item objects, not copies.
 */
export function selectedItems(
  items: readonly PickItem[],
  selected: ReadonlySet<string>,
): PickItem[] {
  return items.filter((item) => selected.has(item.value));
}
