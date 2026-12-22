import { describe, expect, it } from "vitest";
import { commitDrafter } from "../../src/agents/commit-drafter.ts";
import { objectiveDrafter } from "../../src/agents/objective-drafter.ts";
import { prDrafterAgent } from "../../src/agents/pr-drafter.ts";

describe("the drafting agents", () => {
  it.each([commitDrafter, prDrafterAgent])(
    "$name runs without extensions and with tools that cannot edit",
    (agent) => {
      expect(agent.noExtensions).toBe(true);
      expect(agent.tools).toEqual(["read", "grep", "find", "ls", "bash"]);
    },
  );

  it("gives the objective drafter, which runs in discuss mode, no shell either", () => {
    expect(objectiveDrafter.noExtensions).toBe(true);
    expect(objectiveDrafter.tools).toEqual(["read", "grep", "find", "ls"]);
  });
});
