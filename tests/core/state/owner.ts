/**
 * Stand-in for a sibling core module's `api.ts`: the owning side of the
 * store convention. It defines its stores at module scope with `defineStore`
 * and exports the instances; `boundary.test.ts` is the consuming side and
 * imports only these exports, never `core/state/` itself. Not a test file:
 * vitest does not collect it, tsc and Biome check it like any other `.ts`.
 */

import { defineStore } from "../../../src/core/state/api.ts";

/** Inferred from the initial value: `Store<number>`. */
export const counter = defineStore(0);

/** Explicit type parameter: `Store<string | undefined>`. */
export const label = defineStore<string | undefined>(undefined);
