import { describe, expect, it } from "vitest";
import type { Finding } from "../../../src/workflows/orca/contracts.ts";
import {
  agentCheck,
  agentContext,
  agentSpec,
  type ReviewContext,
  repairPrompt,
  reviewPrompt,
} from "../../../src/workflows/orca/prompts.ts";
import { command, content, options, spec } from "./fixture.ts";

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
  const contract = spec();
  contract.interfaces = ["a.txt holds its own name"];
  const item = contract.items[0];
  return {
    spec: contract,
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
    const view = agentSpec(spec());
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
  it("reduces JSON stage contexts to what agents need", () => {
    const contract = spec();
    const view = agentContext({
      options: options(),
      spec: contract,
      item: contract.items[1],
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
    expect(agentContext({ instruction: "probe" })).toEqual({
      instruction: "probe",
    });
  });
});

describe("review prompt", () => {
  it("judges the diff against the item's yardstick with the controller's evidence", () => {
    const prompt = reviewPrompt(reviewContext());
    expect(prompt).toContain("# Review work item W1: Create a");
    expect(prompt).toContain("+a.txt");
    expect(prompt).toContain("S1: Deliver a.txt");
    expect(prompt).toContain("- a.txt holds its own name");
    expect(prompt).toContain("- Write a.txt");
    expect(prompt).toContain("W2 (Create b): b.txt");
    expect(prompt).toContain("evidence, not requests");
    expect(prompt).toContain("### A1 (`test -f a.txt`): passed");
    expect(prompt).toContain("### project (`git diff --check`): FAILED");
    expect(prompt).toContain("a.txt:1: trailing whitespace");
    // The brief, the controller's gates and the plan's validation stay out.
    expect(prompt).not.toContain(content.outcome);
    expect(prompt).not.toContain("integrationChecks");
    expect(prompt).not.toContain("integration-ci");
  });
  it("carries the previous findings and the repair's declines with the re-raise rule", () => {
    const prompt = reviewPrompt(reviewContext());
    expect(prompt).toContain(
      "- F1 (high, open) at a.txt:1: Writes the wrong text.",
    );
    expect(prompt).toContain("- F1: R1 asks for exactly this text.");
    expect(prompt).toContain(
      "Re-raise a declined finding only if its reason is wrong",
    );
    const first = reviewPrompt({
      ...reviewContext(),
      previous: { findings: [] },
      declines: [],
    });
    expect(first).not.toContain("## Previous findings");
    expect(first).not.toContain("## Declined");
  });
  it("fences a diff that contains a fence", () => {
    const prompt = reviewPrompt({
      ...reviewContext(),
      diff: "+```\n+code\n+```\n",
    });
    expect(prompt).toContain("````diff\n+```\n+code\n+```\n\n````");
  });
});

describe("repair prompt", () => {
  it("asks for the open local findings and the failed checks, with their output", () => {
    const context = reviewContext();
    const prompt = repairPrompt({
      ...context,
      review: {
        findings: [
          finding,
          { ...finding, id: "F2", severity: "low", disposition: "accepted" },
          { ...finding, id: "F3", severity: "medium" },
        ],
      },
    });
    expect(prompt).toContain("# Repair work item W1: Create a");
    expect(prompt).toContain("staged against parent commit parent-commit");
    expect(prompt).toContain("Owned files: a.txt.");
    expect(prompt).toContain("- F1 (high, open) at a.txt:1");
    expect(prompt).toContain("- F3 (medium, open) at a.txt:1");
    expect(prompt).not.toContain("F2 (");
    expect(prompt).toContain("### project (`git diff --check`): FAILED");
    expect(prompt).toContain("a.txt:1: trailing whitespace");
    expect(prompt).not.toContain("### A1");
    expect(prompt).not.toContain(content.outcome);
  });
  it("describes an integration conflict", () => {
    const contract = spec();
    const prompt = repairPrompt({
      spec: contract,
      item: {
        ...contract.items[0],
        id: "W1-conflict-0",
        files: ["a.txt", "b.txt"],
      },
      plan: [
        { id: "W1", plan: { steps: ["Write a.txt"], interfaces: [] } },
        { id: "W2", failure: "planner failed" },
      ],
      conflict: { source: "src", target: "tgt", files: ["a.txt"] },
    });
    expect(prompt).toContain("src merged into tgt");
    expect(prompt).toContain("Conflicted files:\n- a.txt");
    expect(prompt).toContain("### W1");
    expect(prompt).not.toContain("Other work items");
  });
});
