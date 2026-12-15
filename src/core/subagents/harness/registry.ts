/**
 * The harness registry. What is registered here is what exists: `Harness`,
 * and every list of harnesses offered anywhere, derive from this object.
 */
import { claudeAdapter } from "./claude.ts";
import { piAdapter } from "./pi.ts";
import type { HarnessAdapter } from "./types.ts";

const adapters = {
  pi: piAdapter,
  claude: claudeAdapter,
} satisfies Record<string, HarnessAdapter>;

/** A registered harness's key. */
export type Harness = keyof typeof adapters;

/** Every registered harness, in registration order. */
export const harnesses = Object.keys(adapters) as readonly Harness[];

/** The harness a launch runs on when nothing names one. */
export const DEFAULT_HARNESS: Harness = "pi";

export function isHarness(value: unknown): value is Harness {
  return typeof value === "string" && Object.hasOwn(adapters, value);
}

export function harnessAdapter(harness: Harness): HarnessAdapter {
  return adapters[harness];
}
