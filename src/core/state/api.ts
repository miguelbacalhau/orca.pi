/**
 * Shared, typed in-memory state for the orca.pi extension's core modules.
 *
 * A module that owns a piece of state defines a store at module scope in its
 * own `api.ts` and exports the instance; consumers import that export and use
 * it with the value type intact — the import is the lookup:
 *
 * ```ts
 * // core/<owner>/api.ts
 * import { defineStore } from "../state/api.ts";
 * export const activeThing = defineStore<string | undefined>(undefined);
 *
 * // core/<consumer>/somewhere.ts
 * import { activeThing } from "../<owner>/api.ts";
 * activeThing.subscribe(() => mode.requestRender()); // e.g. inside a mode
 * ```
 *
 * Notification is synchronous and is the only reactivity this module offers:
 * a subscriber reacts in its own code (for example by requesting a render).
 * The store knows nothing about pi, rendering, or contexts.
 *
 * Stores hold the reference they are given and never clone it. Because an
 * unchanged reference is an `Object.is`-equal value, mutating a held object or
 * array in place and calling `set` with the same reference notifies nobody —
 * callers replace, not mutate.
 *
 * A store lives as long as the extension's import graph. Every session
 * replacement re-evaluates that graph and recreates every store at its
 * initial value — `/reload`, `/new`, `/resume`, `/fork`, and a worktree
 * switch (`/worktree switch`) alike — and takes every subscriber with it. A
 * store owner therefore repopulates its store from a durable source inside
 * `session_start`, never only at import scope, and never treats the store
 * as the sole home of a fact. A store may instead hold a deliberately
 * non-durable pointer to durable facts, which its owner resets in
 * `session_start` so it lives exactly as long as the session instance:
 * Orca's run and preparation selection is the example. Stores are not shared
 * across separate jiti load graphs (demo harnesses loaded with `-e`,
 * third-party extensions) and are never persisted.
 *
 * Two registries are deliberately not stores and do survive a replacement,
 * anchored on `globalThis`: the modal registry, and `core/subagents`'s live
 * agents. The live registry holds process state (children still running,
 * their in-memory transcripts), not facts; the durable record of every spawn
 * stays its `.txt`/`.json` pair.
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
