/**
 * Two more harnesses beside pi, for tests of what depends on the registry:
 * `vi.mock` the module's `api.ts` with `withTestHarnesses`, which replaces
 * its public harness exports, and every consumer of the API (the config
 * menu's options, the manifest schema, the preflight) sees them.
 *
 *     vi.mock("…/src/core/subagents/api.ts", async (original) =>
 *       (await import("…/fixtures/harnesses.ts")).withTestHarnesses(
 *         await original(),
 *       ),
 *     );
 *
 * Neither can launch anything; a test that spawns injects its own runner.
 */
import type { Harness } from "../../../../src/core/subagents/harness/registry.ts";
import type {
  Availability,
  HarnessAdapter,
} from "../../../../src/core/subagents/harness/types.ts";

type Api = typeof import("../../../../src/core/subagents/api.ts");

/** A harness with models of its own and a default among them. */
export const SCRIPTED = "scripted" as Harness;
/** A harness that names no default model: a row on it must pin one. */
export const BARE = "bare" as Harness;

/** What `SCRIPTED`'s availability hook answers, and how often it was asked. */
export const scriptedHarness: { availability: Availability; asked: number } = {
  availability: { ok: true },
  asked: 0,
};

const refuse = async (): Promise<never> => {
  throw new Error("A test harness launches nothing");
};

export function withTestHarnesses(original: Api): Api {
  const adapters: Record<string, HarnessAdapter> = {
    pi: original.harnessAdapter("pi"),
    scripted: {
      models: ["small", "large"],
      defaultModel: "small",
      thinking: ["off", "low", "high"],
      available: async () => {
        scriptedHarness.asked += 1;
        return scriptedHarness.availability;
      },
      run: refuse,
    },
    bare: {
      models: ["only"],
      thinking: ["off", "high"],
      available: async () => ({ ok: true }),
      run: refuse,
    },
  };
  return {
    ...original,
    harnesses: Object.keys(adapters) as readonly Harness[],
    isHarness: (value: unknown): value is Harness =>
      typeof value === "string" && Object.hasOwn(adapters, value),
    harnessAdapter: (harness: Harness) => adapters[harness],
  };
}
