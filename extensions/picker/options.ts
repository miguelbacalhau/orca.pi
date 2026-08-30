import type { PickItem, PickSource } from "./types.ts";

/**
 * Normalizes every `PickSource` shape into a single promise of items.
 *
 * A function source is invoked exactly once, synchronously, when resolution
 * starts; a throwing function or a rejecting promise surfaces as a rejection
 * of the returned promise rather than a synchronous throw.
 */
export async function resolveSource(source: PickSource): Promise<PickItem[]> {
  if (typeof source === "function") {
    return await source();
  }
  return await source;
}
