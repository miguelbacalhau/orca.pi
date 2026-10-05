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
  options: { models: { implement: { model, thinking: "high" } } },
});

describe("validateModels", () => {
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
