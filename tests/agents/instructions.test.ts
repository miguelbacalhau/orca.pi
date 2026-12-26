import { describe, expect, it } from "vitest";
import { codeReviewAgent } from "../../src/agents/code-review.ts";
import { implementAgent } from "../../src/agents/implement.ts";
import { specAlone } from "../../src/agents/instructions.ts";
import { planReviewAgent } from "../../src/agents/plan-review.ts";
import { plannerAgent } from "../../src/agents/spec.ts";
import { verifyAgent } from "../../src/agents/verify.ts";

const flat = (text: string) => text.replace(/\s+/g, " ");

describe("the spec stands alone", () => {
  it("is said to everyone who plans, builds or judges a build", () => {
    for (const agent of [
      plannerAgent,
      implementAgent,
      codeReviewAgent,
      verifyAgent,
    ])
      expect(flat(agent.systemPrompt), agent.name).toContain(specAlone);
  });

  it("lets only the implementer write a result to an issue", () => {
    const allowed = "You may still write a result to an issue";
    expect(flat(implementAgent.systemPrompt)).toContain(allowed);
    expect(flat(verifyAgent.systemPrompt)).not.toContain(allowed);
  });

  it("has the planner invent no command for what the spec only points to", () => {
    expect(flat(plannerAgent.systemPrompt)).toContain(
      "never invent a command to read that and never guess what it says",
    );
  });

  it("has the plan review report an entry that is only a pointer", () => {
    const prompt = flat(planReviewAgent.systemPrompt);
    expect(prompt).toContain("A pointer in place of content");
    expect(prompt).toContain(
      "an entry of the spec that only points outside it for its content",
    );
  });
});

describe("the implementer", () => {
  it("records what it ran in the product and what that answered", () => {
    const prompt = flat(implementAgent.systemPrompt);
    expect(prompt).toContain(
      "what you ran, with which input, and what the product answered",
    );
    expect(prompt).toContain('"It works" is no record');
    expect(prompt).toContain("when a later turn changes what an earlier one");
  });
});
