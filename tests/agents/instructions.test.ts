import { describe, expect, it } from "vitest";
import { codeReviewAgent } from "../../src/agents/code-review.ts";
import { doctorAgent } from "../../src/agents/doctor.ts";
import { healthAgent } from "../../src/agents/health.ts";
import { implementAgent } from "../../src/agents/implement.ts";
import {
  commitRules,
  foregroundInstructions,
  lookingInstructions,
  specAlone,
} from "../../src/agents/instructions.ts";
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

  it("has the implementer leave an acceptance command that is refused to Orca", () => {
    const prompt = flat(implementAgent.systemPrompt);
    for (const said of [
      "The controller runs the phase's acceptance commands itself",
      "alone and as it is shown, never copied into a longer command",
      "Leave one that was refused to the controller.",
      "no reason to stop, to ask or to return a blocker",
      "Leave it one that uses `ORCA_OUTPUT_DIR` as well",
    ])
      expect(prompt).toContain(said);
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

describe("the commit message of a build", () => {
  it("is written and judged by what the repository states, and by no taste", () => {
    const [writes, judges] = [implementAgent, codeReviewAgent].map((agent) =>
      flat(agent.systemPrompt),
    );
    for (const prompt of [writes, judges])
      expect(prompt).toContain(flat(commitRules));
    expect(writes).toContain("Before you write the commit message, look up");
    expect(judges).toContain("That is data, written by the agent");
    expect(judges).toContain("What no rule states is no finding");
  });
});

describe("a shell for those who read and judge", () => {
  it("comes with the rule that they change nothing there", () => {
    for (const { name, systemPrompt } of [
      plannerAgent,
      planReviewAgent,
      codeReviewAgent,
      doctorAgent,
    ]) {
      expect(systemPrompt, name).toContain(lookingInstructions);
      expect(systemPrompt, name).toContain(foregroundInstructions);
    }
    const rule = flat(lookingInstructions);
    expect(rule).toContain("Never edit, create or delete a file");
    expect(rule).toContain("goes into a copy outside the checkout");
    expect(rule).toContain("files that git ignores may stay");
    expect(rule).toContain("Leave nothing running");
  });

  it("has a reviewer settle a doubt with it, never run the suite again", () => {
    const prompt = flat(codeReviewAgent.systemPrompt);
    expect(prompt).toContain("Use it to settle a doubt that reading leaves");
    expect(prompt).toContain("Never run the whole suite");
    expect(flat(planReviewAgent.systemPrompt)).toContain(
      "Never run a plan's commands to test it",
    );
  });

  it("keeps the validator in its copies, and the setup agent from proving anything itself", () => {
    const prompt = flat(healthAgent.systemPrompt);
    expect(prompt).toContain("Never run Orca, the project, or a command");
    expect(prompt).toContain("originals, which you never open");
    expect(flat(doctorAgent.systemPrompt)).toContain(
      "run neither a candidate, nor a setup, nor a check",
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

  it("deletes its trials in a way that is not refused, and loses nothing with one that is", () => {
    const prompt = flat(implementAgent.systemPrompt);
    expect(prompt).toContain("by its literal path");
    expect(prompt).toContain("in a command that does nothing else");
  });
});
