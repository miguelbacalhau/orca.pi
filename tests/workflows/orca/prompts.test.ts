import { describe, expect, it } from "vitest";
import { smallerScope } from "../../../src/agents/instructions.ts";
import { reviewAgent } from "../../../src/agents/review.ts";
import type { Finding } from "../../../src/workflows/orca/contracts.ts";
import {
  agentBrief,
  agentCheck,
  agentContext,
  agentSpec,
  contractViewNote,
  findingsTurnRules,
  phaseRepairPrompt,
  phaseReviewPrompt,
  type ReviewContext,
  redAtBase,
} from "../../../src/workflows/orca/prompts.ts";
import { command, content, contract, options } from "./fixture.ts";

const finding: Finding = {
  id: "F1",
  severity: "high",
  location: "a.txt:1",
  rationale: "Writes the wrong text.",
  disposition: "open",
  evidence: "diff line 1",
  fixLocation: "local-code",
};
function reviewContext(): ReviewContext {
  const spec = contract();
  spec.interfaces = ["a.txt holds its own name"];
  const item = spec.items[0];
  return {
    spec,
    item,
    plan: {
      steps: ["Write a.txt"],
      interfaces: [],
      checks: ["integration-ci after W1 integration: bun run ci"],
      blockers: [],
    },
    previous: { findings: [finding] },
    declines: [{ finding: "F1", reason: "R1 asks for exactly this text." }],
    parent: "parent-commit",
    tree: "tree-id",
    bytes: "bytes-digest",
    commands: [...item.acceptance, command].map(agentCheck),
    checks: [
      { id: "A1", ok: true, detail: "1 passed\n" },
      { id: "project", ok: false, detail: "a.txt:1: trailing whitespace\n" },
    ],
    diff: "diff --git a/a.txt b/a.txt\n+a.txt\n",
  };
}

describe("agent view of the contract", () => {
  it("leaves the controller's gates and check timeouts out of the spec", () => {
    const view = agentSpec(contract());
    expect(JSON.stringify(view)).not.toContain("integrationChecks");
    expect(JSON.stringify(view)).not.toContain("timeout");
    expect(view.items[0].acceptance).toEqual([
      { id: "A1", run: "test -f a.txt" },
    ]);
    expect(view.items[0].files).toEqual(["a.txt"]);
    expect(view.finalAcceptance).toEqual([
      { id: "final", run: "test -f b.txt" },
    ]);
  });
  it("groups the outcome, constraints, direction and the smaller-scope rule as binding", () => {
    const view = agentSpec(contract());
    expect(view.binding).toEqual({
      rule: expect.stringContaining("Binding on every stage"),
      outcome: content.outcome,
      constraints: [
        { briefIds: ["C1"], text: "W1 writes only a.txt and W2 only b.txt" },
      ],
      direction: [{ briefIds: ["D1"], text: "Each file holds its own name" }],
      smallerScope: smallerScope,
    });
    expect(view.inputs).toEqual([]);
    expect(view.outputs).toEqual(content.outputs);
    expect(view).not.toHaveProperty("outcome");
    expect(view).not.toHaveProperty("doubtRule");
  });
  it("shows the brief to the stages that read it with citable constraints and direction", () => {
    const view = agentBrief({
      ...content,
      constraints: ["First", "Second"],
      direction: [{ id: "G7", text: "Only" }],
    });
    expect(view.constraints).toEqual([
      { id: "C1", text: "First" },
      { id: "C2", text: "Second" },
    ]);
    // A design point keeps its own id: D* are the objective's decisions.
    expect(view.direction).toEqual([{ id: "G7", text: "Only" }]);
    expect(view.requirements).toEqual(content.requirements);
    // What only a legacy run's brief recorded never reaches an agent.
    expect(view).not.toHaveProperty("doubtRule");
    expect(view).not.toHaveProperty("checkpoint");
  });
  it("reduces JSON stage contexts to what agents need", () => {
    const spec = contract();
    const view = agentContext({
      options: options(),
      spec,
      item: spec.items[1],
      feedback: "",
    }) as Record<string, unknown>;
    const text = JSON.stringify(view);
    expect(text).not.toContain("integrationChecks");
    expect(text).not.toContain("environmentPolicy");
    expect(text).not.toContain("repairRounds");
    expect(view.options).toBeUndefined();
    expect(view.projectChecks).toEqual([
      { id: "project", run: "git diff --check" },
    ]);
    expect(view.feedback).toBe("");
    // Said once, beside the contract it describes.
    expect(view.contractView).toBe(contractViewNote);
    expect(text.split(contractViewNote)).toHaveLength(2);
    expect(agentContext({ instruction: "probe" })).toEqual({
      instruction: "probe",
    });
  });
});

describe("review prompt", () => {
  it("judges the diff against the item's yardstick with the controller's evidence", () => {
    const prompt = phaseReviewPrompt(reviewContext());
    expect(prompt).toContain("# Review work item W1: Create a");
    expect(prompt).toContain("+a.txt");
    expect(prompt).toContain("S1: Deliver a.txt");
    expect(prompt).toContain("- a.txt holds its own name");
    expect(prompt).toContain("- Write a.txt");
    expect(prompt).toContain("No files are owned exclusively.");
    expect(prompt).toContain("evidence, not requests");
    expect(prompt).toContain("### A1 (`test -f a.txt`): passed");
    expect(prompt).toContain("### project (`git diff --check`): FAILED");
    expect(prompt).toContain("a.txt:1: trailing whitespace");
    // The spec's binding block is the yardstick too.
    expect(prompt).toContain(`Outcome: ${content.outcome}`);
    expect(prompt).toContain(
      "Constraints (binding):\n- C1: W1 writes only a.txt and W2 only b.txt",
    );
    expect(prompt).toContain(
      "Direction (binding):\n- D1: Each file holds its own name",
    );
    expect(prompt).toContain(`Smaller scope (binding): ${smallerScope}`);
    // The view's gaps are deliberate, and it says so once.
    expect(prompt.split(contractViewNote)).toHaveLength(2);
    // The brief, the controller's gates and the plan's validation stay out.
    expect(prompt).not.toContain(content.title);
    expect(prompt).not.toContain(content.constraints[0]);
    expect(prompt).not.toContain("integrationChecks");
    expect(prompt).not.toContain("integration-ci");
  });
  it("carries the previous findings and the repair's declines to the next review", () => {
    const prompt = phaseReviewPrompt(reviewContext());
    expect(prompt).toContain(
      "- F1 (high, open) at a.txt:1: Writes the wrong text.",
    );
    expect(prompt).toContain("- F1: R1 asks for exactly this text.");
    const first = phaseReviewPrompt({
      ...reviewContext(),
      previous: { findings: [] },
      declines: [],
    });
    expect(first).not.toContain("## Previous findings");
    expect(first).not.toContain("## Declined");
  });
  it("tells a phase's reviewer that the repair's declines stand", () => {
    const prompt = phaseReviewPrompt(reviewContext());
    expect(prompt).toContain("- F1: R1 asks for exactly this text.");
    expect(prompt).toContain(
      "Its declines stand: never raise one of them again, in any wording, under any ID, at any severity",
    );
    expect(prompt).not.toContain("Re-raise a declined finding");
  });
  it("calibrates the reviewer: a trigger for each finding, no inflated severity", () => {
    const prompt = reviewAgent.systemPrompt;
    expect(prompt).toContain("Every finding needs a trigger");
    expect(prompt).toContain(
      "a reachable but rare path, unless its impact is data loss",
    );
    expect(prompt).toContain("is a legitimate outcome when the hunt was real");
    expect(prompt).toContain("Never inflate a severity");
    expect(prompt).not.toContain("assume at least");
    expect(prompt).not.toContain("choose high");
    expect(prompt).not.toContain("failure mode");
  });
  it("fences a diff that contains a fence", () => {
    const prompt = phaseReviewPrompt({
      ...reviewContext(),
      diff: "+```\n+code\n+```\n",
    });
    expect(prompt).toContain("````diff\n+```\n+code\n+```\n\n````");
  });
});

describe("red at base", () => {
  it("reads the checks a repair's summary names, one per line, and nothing looser", () => {
    expect([
      ...redAtBase(
        [
          "Fixed F1.",
          "Red at base: lint — gocognit on main.go",
          "- red at base: `unit-tests`: TestClock flakes",
          "The suite is red at base: all of it",
          "Red at base:",
        ].join("\n"),
      ),
    ]).toEqual([
      ["lint", "gocognit on main.go"],
      ["unit-tests", "TestClock flakes"],
    ]);
    expect(redAtBase("Repaired").size).toBe(0);
  });
});

describe("repair prompt", () => {
  const repairContext = () => ({
    ...reviewContext(),
    review: {
      findings: [
        finding,
        { ...finding, id: "F2", severity: "low", disposition: "accepted" },
        { ...finding, id: "F3", severity: "medium" },
        // Accepted, but a high finding still blocks: the repair sees it.
        { ...finding, id: "F4", disposition: "accepted" },
        { ...finding, id: "F5", disposition: "fixed" },
      ],
    } as never,
  });
  it("asks for the open local findings and the failed checks, with their output", () => {
    const prompt = phaseRepairPrompt(repairContext());
    expect(prompt).toContain("- F4 (high, accepted) at a.txt:1");
    expect(prompt).not.toContain("F5 (");
    expect(prompt).toContain("# Repair work item W1: Create a");
    expect(prompt).toContain("staged against parent commit parent-commit");
    expect(prompt).toContain("No files are owned exclusively.");
    expect(prompt).toContain("- F1 (high, open) at a.txt:1");
    expect(prompt).toContain("- F3 (medium, open) at a.txt:1");
    expect(prompt).not.toContain("F2 (");
    expect(prompt).toContain("### project (`git diff --check`): FAILED");
    expect(prompt).toContain("a.txt:1: trailing whitespace");
    expect(prompt).not.toContain("### A1");
    expect(prompt).not.toContain(content.title);
    expect(prompt).not.toContain(content.constraints[0]);
  });

  it("opens every findings turn with the rules of one, and leaves the contract to the session that holds it", () => {
    const prompt = phaseRepairPrompt(repairContext());
    // The rules the repair agent's instructions used to carry.
    expect(prompt.indexOf(findingsTurnRules)).toBeGreaterThan(0);
    expect(prompt.indexOf(findingsTurnRules)).toBeLessThan(
      prompt.indexOf("## Task"),
    );
    for (const rule of [
      "Preserve unrelated work",
      "rerunning a check without changing code resolves nothing",
      "adding the tests it says are missing",
      "list it in `declines` with its ID and a concrete reason",
      "a contract amendment must block",
      "`infeasible`",
      "`needs_input`",
      smallerScope,
      // Never a delta against an earlier turn.
      "This turn is complete in itself",
    ])
      expect(findingsTurnRules).toContain(rule);
    // The session built the phase: it has the contract already.
    expect(prompt).not.toContain("## Yardstick");
    expect(prompt).not.toContain("Constraints (binding)");
    expect(prompt).not.toContain("## Resuming this phase");
  });

  it("makes a findings turn the resume brief for a session that lacks the phase", () => {
    const prompt = phaseRepairPrompt(repairContext(), [], {}, { resume: true });
    expect(prompt).toContain(findingsTurnRules);
    expect(prompt).toContain("## Resuming this phase");
    // The work so far, through git.
    expect(prompt).toContain("`git status` and `git diff HEAD`");
    // The phase's contract.
    expect(prompt).toContain("## Yardstick");
    expect(prompt).toContain("Constraints (binding):\n- C1:");
    expect(prompt).toContain(`Smaller scope (binding): ${smallerScope}`);
    expect(prompt.split(contractViewNote)).toHaveLength(2);
    // The open findings and the checks.
    expect(prompt).toContain("- F1 (high, open) at a.txt:1");
    expect(prompt).toContain("### project (`git diff --check`): FAILED");
  });
});
