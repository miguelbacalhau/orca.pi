import { describe, expect, it } from "vitest";
import { commitDrafter } from "../../src/agents/commit-drafter.ts";
import { prDrafterAgent } from "../../src/agents/pr-drafter.ts";

describe("the drafting agents", () => {
  it.each([commitDrafter, prDrafterAgent])(
    "$name disables extensions and grants only the inspection tools",
    (agent) => {
      expect(agent.noExtensions).toBe(true);
      expect(agent.tools?.toSorted()).toEqual([
        "bash",
        "find",
        "grep",
        "ls",
        "read",
      ]);
    },
  );
});
