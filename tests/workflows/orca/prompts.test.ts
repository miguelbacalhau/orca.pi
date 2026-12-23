import { describe, expect, it } from "vitest";
import { codeReviewAgent } from "../../../src/agents/code-review.ts";
import { implementAgent } from "../../../src/agents/implement.ts";
import { smallerScope } from "../../../src/agents/instructions.ts";
import { planReviewAgent } from "../../../src/agents/plan-review.ts";
import { plannerAgent } from "../../../src/agents/spec.ts";
import { verifyAgent } from "../../../src/agents/verify.ts";
import type { Finding } from "../../../src/workflows/orca/contracts.ts";
import {
  agentCheck,
  agentContext,
  agentSpec,
  contractViewNote,
  findingsTurnRules,
  phaseImplementPrompt,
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
  it("shows a stage working on one item that item's design points and no other item's", () => {
    const spec = contract();
    spec.items[0].design = [{ id: "G1", text: "Own name: names itself" }];
    spec.items[1].design = [{ id: "G2", text: "Endings: LF, never CRLF" }];
    const own = JSON.stringify(agentContext({ spec, item: spec.items[1] }));
    expect(own).toContain("Endings: LF, never CRLF");
    expect(own).not.toContain("names itself");
    expect(own).not.toContain("G1");
    // Each of the item's points is said once: in the item, not in the list.
    expect(own.split("Endings: LF, never CRLF")).toHaveLength(2);
    // Without an item, as verification reads it, every binding is there.
    const whole = JSON.stringify(agentContext({ spec }));
    expect(whole).toContain("names itself");
    expect(whole).toContain("Endings: LF, never CRLF");
  });
});

describe("the agents and the design", () => {
  const flat = (prompt: string) => prompt.replace(/\s+/g, " ");
  it("holds the planner to the design and has it cite the points each phase realizes", () => {
    const prompt = flat(plannerAgent.systemPrompt);
    expect(prompt).toContain(
      "A design point binds the plan like a decided decision.",
    );
    expect(prompt).toContain(
      "Never restate a design point in other words, extend it or contradict it",
    );
    expect(prompt).toContain("the design points (G*) it realizes in design");
    expect(prompt).toContain(
      "a phase is built and reviewed against exactly the points it cites",
    );
    expect(prompt).toContain("A point no phase cites is shown to the user");
  });
  it("has the plan review hunt for a design point contradicted, ignored, extended or miscited", () => {
    const prompt = flat(planReviewAgent.systemPrompt);
    expect(prompt).toContain(
      "A design point contradicted, ignored or extended",
    );
    expect(prompt).toContain(
      "a phase whose design cites a point its goal and acceptance do not realize",
    );
    expect(prompt).toContain("alone it never widens the scope");
    // D* are decisions; no audit numbers direction as D1 any more.
    expect(prompt).not.toContain("direction (D1");
    expect(prompt).not.toContain("Spec review");
  });
  it("has the plan review hunt for what validation cannot see", () => {
    const prompt = flat(planReviewAgent.systemPrompt);
    for (const hunted of [
      "Unasked work: a phase, or part of one, that no requirement, decided decision or design point asks for, that a non-goal excludes",
      "A question settled silently",
      "a phase that needs code a later phase builds",
      "a command that would pass without the work",
      "Size: a phase too large for one implementer",
      "Confirmed work dropped: work of a pending phase in `installed`",
    ])
      expect(prompt).toContain(hunted);
    expect(prompt).toContain("Drop one you cannot cite");
    // The audits of the conversation share this agent, and validate nothing.
    expect(prompt).toContain(
      "In a plan review, validation has already checked",
    );
    expect(prompt).toContain("In an objective audit nothing has");
  });
  it("binds the implementer and the reviewer to the design points of the phase", () => {
    const implement = flat(implementAgent.systemPrompt);
    expect(implement).toContain(
      "build what each says the way it says it. Where a design point and the code disagree in a way only the user can settle, that is a question for the user",
    );
    expect(implement).toContain(
      "A design point that reads as removed since the plan binds nothing.",
    );
    const review = flat(codeReviewAgent.systemPrompt);
    expect(review).toContain(
      "a change that contradicts a design point the item realizes",
    );
    expect(review).toContain(
      "a contradicted design point the item realizes, a broken spec interface",
    );
    expect(review).toContain("Judge a design point in substance, not wording");
    // A removed point lifts itself alone, never the item's other points.
    expect(review).toContain(
      "A design point that reads as removed since the plan binds nothing, and only that one: every other point the item lists still binds.",
    );
    expect(review).not.toContain("or one that reads as removed");
  });
  it("has the verifier judge every design point, and tell a superseded one from a conflict", () => {
    const prompt = flat(verifyAgent.systemPrompt);
    expect(prompt).toContain(
      "give it a coverage entry under its id, as each requirement has one",
    );
    expect(prompt).toContain("`spec: <G id>`");
    expect(prompt).toContain(
      "the point is superseded, not missed: mark it met, and start its evidence with `superseded by <D id>`",
    );
    expect(prompt).toContain("`conflict: <G id> vs <D id>`");
    expect(prompt).toContain("never return repair guidance that picks a side");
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
    // An item that cites no design point is held to none.
    expect(prompt).not.toContain("Design points this item realizes");
  });
  it("holds the change to the text of the design points its item realizes", () => {
    const context = reviewContext();
    context.item = {
      ...context.item,
      design: [
        { id: "G1", text: "Own name: each file holds its own name" },
        { id: "G4", text: "Endings: LF, never CRLF" },
      ],
    };
    const prompt = phaseReviewPrompt(context);
    expect(prompt).toContain(
      "Design points this item realizes (binding: it is built the way each says):\n- G1: Own name: each file holds its own name\n- G4: Endings: LF, never CRLF",
    );
    // Before the acceptance checks, in the yardstick.
    expect(prompt.indexOf("Design points this item realizes")).toBeGreaterThan(
      prompt.indexOf("## Yardstick"),
    );
    expect(prompt.indexOf("Design points this item realizes")).toBeLessThan(
      prompt.indexOf("Acceptance checks:"),
    );
    // The implementer reads them as a section and in the item itself, and a
    // findings turn that resumes the phase carries them again.
    const implement = phaseImplementPrompt({ item: context.item });
    expect(implement).toContain(
      "## Design\n\nDesign points this item realizes (binding: it is built the way each says):\n- G1: Own name: each file holds its own name",
    );
    expect(
      JSON.parse(implement.slice(implement.lastIndexOf('{"context"'))).context
        .item.design,
    ).toEqual(context.item.design);
    expect(phaseImplementPrompt({ item: reviewContext().item })).not.toContain(
      "## Design",
    );
    const repair = {
      spec: context.spec,
      item: context.item,
      plan: context.plan,
    };
    expect(phaseRepairPrompt(repair, [], {}, { resume: true })).toContain(
      "- G4: Endings: LF, never CRLF",
    );
    expect(phaseRepairPrompt(repair)).not.toContain("G4");
    // The brief, the controller's gates and the plan's validation stay out.
    expect(prompt).not.toContain(content.title);
    expect(prompt).not.toContain(content.constraints[0].text);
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
    const prompt = codeReviewAgent.systemPrompt;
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
    expect(prompt).not.toContain(content.constraints[0].text);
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

  it("names what the fix turn before this one declined, once", () => {
    const heading = "## Declined by the fix turn before this one";
    const declines = [{ finding: "F3", reason: "The case cannot occur" }];
    const prompt = phaseRepairPrompt(repairContext(), [], {
      followUp: { declines },
    });
    expect(prompt.split(heading)).toHaveLength(2);
    expect(prompt.split("- F3: The case cannot occur")).toHaveLength(2);
    // A turn before this one that declined nothing leaves no section.
    expect(
      phaseRepairPrompt(repairContext(), [], { followUp: { declines: [] } }),
    ).not.toContain(heading);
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
