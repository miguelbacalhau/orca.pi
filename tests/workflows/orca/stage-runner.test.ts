import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnAgent = vi.fn();
vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  spawnAgent: (...args: unknown[]) => spawnAgent(...args),
}));

const { stageRunner } = await import(
  "../../../src/workflows/orca/stage-runner.ts"
);

const ctx = {
  cwd: "/repo",
  model: undefined,
  thinkingLevel: "medium",
  sessionManager: { getSessionId: () => "session" },
} as unknown as ExtensionContext;

beforeEach(() => {
  spawnAgent.mockReset();
  spawnAgent.mockReturnValue({
    wait: async () => ({ status: "completed", value: {} }),
  });
});

describe("stageRunner", () => {
  it("spawns a model pinned under a renamed provider by its current name", async () => {
    await stageRunner(ctx)({
      stage: "implement",
      prompt: "go",
      schema: Type.Object({}),
      options: { prompt: "", model: "azure-openai-responses/gpt-5" },
    });

    expect(spawnAgent.mock.calls[0][2].model).toBe("azure/gpt-5");
  });
});
