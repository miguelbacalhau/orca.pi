/**
 * Spawn scopes: attribution of `spawnAgent` calls to an orchestrating run
 * without wrapping `spawnAgent` itself.
 *
 * `withSpawnScope` runs a function inside an `AsyncLocalStorage` store. The
 * store propagates through every `await`, promise callback, and timer started
 * inside that function, so a spawn made deep inside a fan-out helper is still
 * attributed to the scope that was active when the helper was called. The
 * runner reads the store at spawn time: when a scope is present it stamps
 * `workflow: { runId, phase }` onto the sidecar it already writes and hands the
 * new handle to `scope.onSpawn`. Outside a scope nothing changes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ExecutionScope } from "../execution/api.ts";
import type { SpawnScope } from "./types.ts";

const storage = new AsyncLocalStorage<SpawnScope>();

/** Runs `fn` with `scope` as the current spawn scope and returns its result. */
export function withSpawnScope<T>(scope: SpawnScope, fn: () => T): T {
  return storage.run(scope, fn);
}

/** The scope the current async context runs in, or undefined outside one. */
export function currentSpawnScope(): SpawnScope | undefined {
  return storage.getStore();
}

/** Narrows inherited attribution to an owned step's lifetime. */
export function withExecutionScope<T>(
  execution: ExecutionScope,
  fn: () => T,
): T {
  const parent = storage.getStore();
  return storage.run(
    {
      ...(parent ?? {
        runId: execution.ownership?.token ?? "execution",
        phase: "step",
        onSpawn: () => {},
      }),
      execution,
    },
    fn,
  );
}

/** The owning scope inherited by a nested checkpoint or callback. */
export function currentExecutionScope(): ExecutionScope | undefined {
  return storage.getStore()?.execution;
}
