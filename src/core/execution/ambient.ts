/**
 * The ambient execution scope: the owning `ExecutionScope` of whatever async
 * context is running, carried in an `AsyncLocalStorage` store so it
 * propagates through every `await`, promise callback, and timer started
 * inside `withExecutionScope`. A nested checkpoint or a spawn deep inside a
 * helper reads it to register its effects with the step that owns them.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ExecutionScope } from "./scope.ts";

const storage = new AsyncLocalStorage<ExecutionScope>();

/** Runs `fn` with `execution` as the owning scope; the innermost call wins. */
export function withExecutionScope<T>(
  execution: ExecutionScope,
  fn: () => T,
): T {
  return storage.run(execution, fn);
}

/** The owning scope inherited by a nested checkpoint or callback. */
export function currentExecutionScope(): ExecutionScope | undefined {
  return storage.getStore();
}
