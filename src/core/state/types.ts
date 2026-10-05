/** Receives the store's new value after an effective `set`. */
export type Listener<T> = (value: T) => void;

/** Removes the subscription it was returned for; calling it again is a no-op. */
export type Unsubscribe = () => void;

/**
 * A typed, in-memory cell of application state. The owning module creates one
 * with `defineStore` and exports it from its `api.ts`; other modules import
 * that export and read, replace, or subscribe to it. The value type `T`
 * travels with the export, so there is no name-keyed lookup anywhere.
 */
export interface Store<T> {
  /** The value most recently accepted by `set`, initially the initial value. */
  get(): T;
  /**
   * Replaces the value and notifies subscribers synchronously, in
   * subscription order. A value `Object.is`-equal to the current one is
   * ignored: nothing is stored and no listener runs.
   */
  set(value: T): void;
  /** Adds `listener`; the returned function removes it again. */
  subscribe(listener: Listener<T>): Unsubscribe;
}

/**
 * What a store's owner exports to its consumers: reading and subscribing,
 * never `set`. The owner keeps the `Store` itself and writes through named
 * operations of its own.
 */
export type ReadonlyStore<T> = Pick<Store<T>, "get" | "subscribe">;
