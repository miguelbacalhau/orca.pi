import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { validateModels } from "../../../src/workflows/orca/runtime.ts";

function ctx(available: Array<{ provider: string; id: string }>) {
  return {
    modelRegistry: {
      getAvailable: () => available,
      getApiKeyAndHeaders: async () => ({ ok: true }),
    },
  } as unknown as ExtensionContext;
}

const pinned = (model: string) => ({
  options: {
    models: { implement: { harness: "pi", model, thinking: "high" } },
  },
});

describe("validateModels", () => {
  it("can verify with an offline unused implementation row", async () => {
    const models = {
      ...pinned("missing/offline").options.models,
      verify: { harness: "pi", model: "fake/online", thinking: "high" },
    };
    await expect(
      validateModels(
        ctx([{ provider: "fake", id: "online" }]),
        { options: { models } } as never,
        ["verify"],
      ),
    ).resolves.toBeUndefined();
  });
  it("accepts a model pinned under a renamed provider", async () => {
    await expect(
      validateModels(
        ctx([{ provider: "azure", id: "gpt-5" }]),
        pinned("azure-openai-responses/gpt-5") as never,
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects a pinned model the registry does not offer", async () => {
    await expect(
      validateModels(
        ctx([{ provider: "azure", id: "gpt-5" }]),
        pinned("openai/gpt-5") as never,
      ),
    ).rejects.toThrow("Unavailable pinned implement model");
  });
});
