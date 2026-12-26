/**
 * Shared, typed in-memory state for the orca.pi extension.
 *
 * Only session modules (a domain's read model), workflows (their own runs),
 * and modes (view state) define stores. The owner defines one at module
 * scope, keeps the writable `Store` to itself, and exports `readonly(store)`
 * plus named operations that change it; consumers import that view and use
 * it with the value type intact — the import is the lookup:
 *
 * ```ts
 * // session/<domain>/store.ts
 * import { defineStore, readonly } from "../../core/state/api.ts";
 * const store = defineStore<Thing | undefined>(undefined);
 * export const thing = readonly(store);
 * export async function refreshThing(exec: Exec): Promise<void> {
 *   store.set(await readThing(exec));
 * }
 *
 * // modes/<name>/mode.ts
 * import { thing } from "../../session/<domain>/api.ts";
 * thing.subscribe(() => mode.requestRender());
 * ```
 *
 * Notification is synchronous and is the only reactivity this module offers:
 * a subscriber reacts in its own code (for example by requesting a render).
 * The store knows nothing about pi, rendering, or contexts.
 *
 * Stores hold the reference they are given and never clone it. Because an
 * unchanged reference is an `Object.is`-equal value, mutating a held object or
 * array in place and calling `set` with the same reference notifies nobody —
 * owners replace, not mutate.
 *
 * A store lives as long as the extension's import graph. Every session
 * replacement re-evaluates that graph and recreates every store at its
 * initial value — `/reload`, `/new`, `/resume`, `/fork`, and a worktree
 * switch (`/git worktree switch`) alike — and takes every subscriber with it. A
 * store owner therefore fills its store from a durable source inside
 * `session_start` (or lazily, on first use), never only at import scope,
 * and never treats the store as the sole home of a fact. A store may instead
 * hold a deliberately non-durable pointer to durable facts, which its owner
 * resets in `session_start` so it lives exactly as long as the session
 * instance: Orca's run and preparation selection is the example. Stores are
 * not shared across separate jiti load graphs (demo harnesses loaded with
 * `-e`, third-party extensions) and are never persisted.
 *
 * Process state that must survive a replacement is deliberately not a store
 * and is anchored on `globalThis` instead: the modal registry, its pick
 * queue, its alias dispatchers, the editor factory it found in the slot, the
 * git and obj mode hosts, and `core/subagents`'s live agents. None of them
 * holds a fact; the durable record of every spawn stays its `.jsonl`
 * recording.
 */

import type { Listener, ReadonlyStore, Store, Unsubscribe } from "./types.ts";

export type {
  Listener,
  ReadonlyStore,
  Store,
  Unsubscribe,
} from "./types.ts";

/**
 * Creates a store holding `initialValue`. `T` is inferred from the argument or
 * given explicitly (`defineStore<string | undefined>(undefined)`).
 *
 * `set` ignores a value `Object.is`-equal to the current one; otherwise it
 * stores the value and then calls every subscribed listener synchronously, in
 * subscription order, with the new value, before returning. Subscribing the
 * same function twice notifies it once; any unsubscribe returned for it
 * removes it, and calling an unsubscribe repeatedly is a no-op.
 */
export function defineStore<T>(initialValue: T): Store<T> {
  let value = initialValue;
  const listeners = new Set<Listener<T>>();
  return {
    get() {
      return value;
    },
    set(next) {
      if (Object.is(next, value)) {
        return;
      }
      value = next;
      for (const listener of listeners) {
        listener(value);
      }
    },
    subscribe(listener): Unsubscribe {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * The read-only face of `store`: a fresh object holding only its `get` and
 * `subscribe`, so a consumer that casts cannot reach `set` either.
 */
export function readonly<T>(store: Store<T>): ReadonlyStore<T> {
  return { get: store.get, subscribe: store.subscribe };
}
