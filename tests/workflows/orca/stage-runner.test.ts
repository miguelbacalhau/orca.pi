import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { codeReviewAgent } from "../../../src/agents/code-review.ts";

const spawnAgent = vi.fn();
vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  spawnAgent: (...args: unknown[]) => spawnAgent(...args),
}));

const { logRoot, refreshLogRoot } = await import(
  "../../../src/session/agents/api.ts"
);
const { AgentOutage, stageRunner } = await import(
  "../../../src/workflows/orca/stage-runner.ts"
);

const ctx = {
  cwd: "/repo",
  model: undefined,
  thinkingLevel: "medium",
  sessionManager: { getSessionId: () => "session" },
} as unknown as ExtensionContext;

beforeEach(async () => {
  // The session resolves its log root in `session_start`; outside git it is
  // under the home directory, and the mocked spawn creates nothing there.
  await refreshLogRoot(
    {
      exec: async () => ({
        stdout: "",
        stderr: "",
        code: 128,
        killed: false,
        truncated: false,
      }),
    },
    "/repo",
  );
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
    // The child inherits the session's log root.
    expect(spawnAgent.mock.calls[0][0].logRoot).toBe(logRoot());
  });

  it("tells one agent more than its definition does, and no other of that stage", async () => {
    const request = {
      ...{ stage: "code-review" as const, prompt: "go" },
      ...{ schema: Type.Object({}), options: { prompt: "" } },
    };
    await stageRunner(ctx)({ ...request, instructions: "Read it again." });
    await stageRunner(ctx)(request);
    const told = spawnAgent.mock.calls.map((call) => call[1].systemPrompt);
    expect(told).toEqual([
      `${codeReviewAgent.systemPrompt}\n\nRead it again.`,
      codeReviewAgent.systemPrompt,
    ]);
  });

  it.each(["certain", "doubtful", undefined])(
    "throws an outage as one, and any other failure as itself: %s",
    async (outage) => {
      spawnAgent.mockReturnValue({
        wait: async () => ({
          ...{ status: "failed", output: "", exitCode: 0, outage },
          errorMessage: "WebSocket error",
        }),
      });
      const failure = await stageRunner(ctx)({
        stage: "code-review",
        prompt: "go",
        schema: Type.Object({}),
        options: { prompt: "" },
      }).catch((error: unknown) => error);
      expect(failure).toHaveProperty(
        "message",
        "code-review agent failed: WebSocket error",
      );
      expect(failure instanceof AgentOutage).toBe(outage !== undefined);
      expect((failure as { kind?: string }).kind).toBe(outage);
    },
  );

  it("hands the whole choice to the spawn, and leaves another harness's model as written", async () => {
    await stageRunner(ctx)({
      stage: "code-review",
      prompt: "go",
      schema: Type.Object({}),
      options: {
        prompt: "",
        harness: "scripted" as never,
        // Only a pi pin names a provider that may have been renamed.
        model: "azure-openai-responses/gpt-5",
        thinking: "low",
      },
    });

    expect(spawnAgent.mock.calls[0][2]).toMatchObject({
      harness: "scripted",
      model: "azure-openai-responses/gpt-5",
      thinking: "low",
    });
  });
});
