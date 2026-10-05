import { describe, expect, it } from "vitest";
import {
  assertAssessment,
  attributeObjections,
  briefCitations,
  canonicalModel,
  type Finding,
  recordedReviewSchema,
  recordedSpecSchema,
  repairSchema,
  repeatedFindings,
  reviewBlocks,
  reviewEscalations,
  reviewOpen,
  reviewSchema,
  validate,
  validateSpec,
} from "../../../src/workflows/orca/contracts.ts";
import { content, contract, coveredIds, options, spec } from "./fixture.ts";

describe("feature execution contracts", () => {
  it("accepts mapped disjoint work and rejects missing scope, cycles and overlap", () => {
    expect(validateSpec(spec(), content, options()).items).toHaveLength(2);
    const omitted = spec();
    omitted.requirements.pop();
    omitted.items.pop();
    expect(() => validateSpec(omitted, content, options())).toThrow(
      "Omitted approved requirement",
    );
    const cycle = spec();
    cycle.items[0].dependencies = ["W2"];
    cycle.items[1].dependencies = ["W1"];
    expect(() => validateSpec(cycle, content, options())).toThrow("cycle");
    const overlap = spec();
    overlap.items[1].files = ["a.txt"];
    expect(() => validateSpec(overlap, content, options())).toThrow(
      "Overlapping ownership",
    );
  });
  it("binds the brief's outcome, inputs, outputs and doubt rule verbatim", () => {
    const brief = {
      ...content,
      outcome: "Exactly this outcome",
      inputs: ["An input"],
      doubtRule: "prefer-complete" as const,
    };
    const bound = validateSpec(spec(), brief, options());
    expect(bound).toMatchObject({
      outcome: "Exactly this outcome",
      inputs: ["An input"],
      outputs: content.outputs,
      doubtRule: "prefer-complete",
      constraints: spec().constraints,
      direction: spec().direction,
    });
    expect(bound).toEqual({ ...contract(), ...bound });
    // The spec stage cannot author them: its draft has no place for them.
    expect(() =>
      validateSpec(
        { ...spec(), outcome: "Something else" },
        content,
        options(),
      ),
    ).toThrow("Invalid spec");
    expect(() =>
      validateSpec(
        { ...spec(), doubtRule: "prefer-complete" },
        content,
        options(),
      ),
    ).toThrow("Invalid spec");
  });
  it("numbers the brief's constraints and direction in brief order", () => {
    expect(
      briefCitations({ ...content, constraints: ["a", "b"], direction: ["c"] }),
    ).toEqual({
      constraints: [
        { id: "C1", text: "a" },
        { id: "C2", text: "b" },
      ],
      direction: [{ id: "D1", text: "c" }],
    });
  });
  it("requires every brief constraint and direction to be cited, and only known ones", () => {
    const brief = { ...content, constraints: ["First", "Second"] };
    expect(() => validateSpec(spec(), brief, options())).toThrow(
      "Omitted approved constraint C2: Second",
    );
    const merged = spec();
    merged.constraints = [{ briefIds: ["C1", "C2"], text: "Both, refined" }];
    expect(validateSpec(merged, brief, options()).constraints).toEqual(
      merged.constraints,
    );
    const undirected = spec();
    undirected.direction = [];
    expect(() => validateSpec(undirected, content, options())).toThrow(
      "Omitted approved direction D1",
    );
    const unknown = spec();
    unknown.constraints.push({ briefIds: ["C9"], text: "Invented" });
    expect(() => validateSpec(unknown, content, options())).toThrow(
      "Unknown constraint citation C9",
    );
    const crossed = spec();
    crossed.direction = [{ briefIds: ["C1"], text: "Wrong kind" }];
    expect(() => validateSpec(crossed, content, options())).toThrow(
      "Unknown direction citation C1",
    );
    // A brief without any needs empty lists, and the draft must say so.
    const bare = { ...content, constraints: [], direction: [] };
    expect(
      validateSpec(
        { ...spec(), constraints: [], direction: [] },
        bare,
        options(),
      ),
    ).toMatchObject({ constraints: [], direction: [] });
    const { constraints: _omitted, ...silent } = spec();
    expect(() => validateSpec(silent, bare, options())).toThrow("Invalid spec");
  });
  it("still reads specs saved before they carried the brief's binding fields", () => {
    const { constraints: _constraints, direction: _direction, ...old } = spec();
    expect(validate(recordedSpecSchema, old, "saved spec")).toEqual(old);
    expect(validate(recordedSpecSchema, contract(), "saved spec")).toEqual(
      contract(),
    );
    expect(validate(recordedSpecSchema, spec(), "saved spec")).toEqual(spec());
  });
  it.each([
    "../outside",
    "/absolute",
    "a/../../b",
    ".pi/data",
    ".git/config",
    "*.ts",
    "a\\b",
  ])("rejects unsafe file %s", (file) => {
    const input = spec();
    input.items[0].files = [file];
    expect(() => validateSpec(input, content, options())).toThrow(
      "Unsafe ownership",
    );
  });
  it("rejects weak semantic coverage even with all requirement IDs", () => {
    expect(() =>
      assertAssessment(
        {
          coverage: [
            { briefId: "R1", preserved: true, evidence: "yes" },
            { briefId: "R2", preserved: false, evidence: "weakened" },
          ],
          blockers: [],
        },
        content,
      ),
    ).toThrow("not preserved");
    expect(() =>
      assertAssessment(
        {
          coverage: coveredIds().map((id) => ({
            briefId: id,
            preserved: true,
            evidence: "yes",
          })),
          blockers: ["API prerequisite needs its dependent to pass"],
        },
        content,
      ),
    ).toThrow("intermediate");
    const covered = (ids: string[], weakened?: string) => ({
      coverage: ids.map((id) => ({
        briefId: id,
        preserved: id !== weakened,
        evidence: "checked",
      })),
      blockers: [],
    });
    expect(() =>
      assertAssessment(covered(coveredIds()), content),
    ).not.toThrow();
    // Constraints and direction are reviewed like requirements.
    expect(() =>
      assertAssessment(covered(["R1", "R2", "D1"]), content),
    ).toThrow("not preserved");
    expect(() =>
      assertAssessment(covered(coveredIds(), "C1"), content),
    ).toThrow("not preserved");
  });
  it("derives blocking reviews and rejects accepted-away high severity", () => {
    const finding = {
      id: "F1",
      severity: "high" as const,
      location: "a:1",
      rationale: "broken",
      disposition: "accepted" as const,
      evidence: "reason",
    };
    expect(reviewBlocks({ findings: [finding] })).toBe(true);
    expect(reviewBlocks({ findings: [{ ...finding, severity: "low" }] })).toBe(
      false,
    );
    expect(
      reviewBlocks({ findings: [{ ...finding, disposition: "fixed" }] }),
    ).toBe(false);
  });
  it("never blocks on open medium/low findings, but lists them as open", () => {
    const finding = {
      id: "F1",
      severity: "medium" as const,
      location: "a:1",
      rationale: "nit",
      disposition: "open" as const,
      evidence: "diff",
    };
    const review = {
      findings: [
        finding,
        { ...finding, id: "F2", severity: "low" as const },
        { ...finding, id: "F3", disposition: "accepted" as const },
        { ...finding, id: "F4", severity: "high" as const },
      ],
    };
    expect(reviewBlocks({ findings: review.findings.slice(0, 3) })).toBe(false);
    expect(reviewOpen(review).map((f) => f.id)).toEqual(["F1", "F2"]);
  });
  it("requires a fix location from reviewers but reads saved findings without one as local", () => {
    const saved = {
      id: "F1",
      severity: "medium" as const,
      location: "a:1",
      rationale: "nit",
      disposition: "open" as const,
      evidence: "diff",
    };
    expect(() =>
      validate(reviewSchema, { findings: [saved] }, "review"),
    ).toThrow("Invalid review");
    const recorded = validate(
      recordedReviewSchema,
      { findings: [saved] },
      "saved review",
    );
    expect(reviewOpen(recorded).map((f) => f.id)).toEqual(["F1"]);
    expect(reviewEscalations(recorded)).toEqual([]);
    expect(
      validate(
        reviewSchema,
        {
          findings: [
            { ...saved, fixLocation: "local-code", rebuttal: "Still wrong" },
          ],
        },
        "review",
      ).findings,
    ).toHaveLength(1);
  });
  it("escalates blocking findings whose fix belongs outside the item, and only reports the rest", () => {
    const finding: Finding = {
      id: "F1",
      severity: "high",
      location: "a:1",
      rationale: "interface contradicts R1",
      disposition: "open",
      evidence: "spec",
      fixLocation: "spec-interfaces",
    };
    const review = {
      findings: [
        finding,
        { ...finding, id: "F2", fixLocation: "local-code" as const },
        { ...finding, id: "F3", disposition: "fixed" as const },
        { ...finding, id: "F4", severity: "medium" as const },
      ],
    };
    expect(reviewEscalations(review).map((f) => f.id)).toEqual(["F1"]);
    // A non-local medium earns no repair round: no repair can reach it.
    expect(reviewOpen(review)).toEqual([]);
    expect(reviewBlocks(review)).toBe(true);
  });
  it("finds blocking findings a review repeats without rebutting the repair's decline", () => {
    const finding: Finding = {
      id: "F1",
      severity: "high",
      location: "a:1",
      rationale: "no CI evidence",
      disposition: "open",
      evidence: "none",
      fixLocation: "local-code",
    };
    const previous = {
      findings: [
        finding,
        { ...finding, id: "F2" },
        { ...finding, id: "F3", severity: "low" as const },
      ],
    };
    const review = {
      findings: [
        finding,
        { ...finding, id: "F2", rebuttal: "The reason misreads R1" },
        { ...finding, id: "F3" },
        { ...finding, id: "F4" },
      ],
    };
    const declines = [{ finding: "F2", reason: "R1 asks for this" }];
    // F2 is newly justified; F3 was not blocking before; F4 is new.
    expect(
      repeatedFindings(previous, review, declines).map((f) => f.id),
    ).toEqual(["F1"]);
    // A rebuttal of a finding the repair never declined justifies nothing.
    expect(repeatedFindings(previous, review, []).map((f) => f.id)).toEqual([
      "F1",
      "F2",
    ]);
    expect(
      repeatedFindings(
        previous,
        { findings: [{ ...finding, disposition: "fixed" }] },
        [],
      ),
    ).toEqual([]);
  });
  it("requires a repair to say which findings it declined", () => {
    const change = { message: "fix: a", summary: "Fixed", blockers: [] };
    expect(() => validate(repairSchema, change, "repair")).toThrow();
    expect(
      validate(
        repairSchema,
        { ...change, declines: [{ finding: "F1", reason: "Wrong premise" }] },
        "repair",
      ).declines,
    ).toEqual([{ finding: "F1", reason: "Wrong premise" }]);
  });
  it("attributes objections to the items they name, or to all", () => {
    expect(
      attributeObjections(
        ["W1 and W2 overlap", "W10 drifts", "Undeclared dependency"],
        ["W1", "W2", "W10"],
      ),
    ).toEqual({
      W1: ["W1 and W2 overlap", "Undeclared dependency"],
      W2: ["W1 and W2 overlap", "Undeclared dependency"],
      W10: ["W10 drifts", "Undeclared dependency"],
    });
  });
});

describe("canonicalModel", () => {
  it("renames the provider Pi renamed and leaves every other pin alone", () => {
    expect(canonicalModel("azure-openai-responses/gpt-5")).toBe("azure/gpt-5");
    expect(canonicalModel("azure/gpt-5")).toBe("azure/gpt-5");
    expect(canonicalModel("openai/gpt-5")).toBe("openai/gpt-5");
    expect(canonicalModel("azure-openai-responses")).toBe(
      "azure-openai-responses",
    );
  });
});
