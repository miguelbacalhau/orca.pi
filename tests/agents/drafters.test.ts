import { describe, expect, it } from "vitest";
import { commitDrafter } from "../../src/agents/commit-drafter.ts";
import { prDrafterAgent } from "../../src/agents/pr-drafter.ts";

describe("the drafting agents", () => {
  it.each([commitDrafter, prDrafterAgent])(
    "$name runs without extensions and with tools that cannot edit",
    (agent) => {
      expect(agent.noExtensions).toBe(true);
      expect(agent.tools).toEqual(["read", "grep", "find", "ls", "bash"]);
    },
  );
});
