import { describe, expect, it } from "vitest";
import {
  attributeObjections,
  briefCitations,
  canonicalModel,
  contentSchema,
  type Finding,
  optionsSchema,
  recordedReviewSchema,
  repairSchema,
  repeatedFindings,
  reviewBlocks,
  reviewEscalations,
  reviewOpen,
  reviewSchema,
  unsettledReview,
  validate,
} from "../../../src/workflows/orca/contracts.ts";
import { command, content, options } from "./fixture.ts";

describe("feature execution contracts", () => {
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
  it("still reads a legacy run's doubt rule, checkpoint, setup and cleanup, and needs none of them", () => {
    // What a build before objectives recorded.
    expect(validate(contentSchema, content, "brief")).toEqual(content);
    const legacy = { ...options(), setup: [command], cleanup: [] };
    expect(validate(optionsSchema, legacy, "options")).toEqual(legacy);
    // What an objective's run records.
    const { doubtRule: _rule, checkpoint: _checkpoint, ...current } = content;
    expect(validate(contentSchema, current, "brief")).toEqual(current);
    expect(validate(optionsSchema, options(), "options")).toEqual(options());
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
  it("leaves the findings the user settled out of a review, by ID", () => {
    const finding: Finding = {
      id: "F1",
      severity: "critical",
      location: "a.ts:1",
      rationale: "Wrong",
      disposition: "open",
      evidence: "none",
      rebuttal: "The user's reason is wrong",
    };
    const review = { findings: [finding, { ...finding, id: "F2" }] };
    expect(unsettledReview(review, [])).toBe(review);
    const open = unsettledReview(review, [{ finding: "F1", reason: "No" }]);
    expect(open.findings.map((f) => f.id)).toEqual(["F2"]);
    expect(reviewBlocks(open)).toBe(true);
    expect(
      reviewBlocks(
        unsettledReview(open, [{ finding: "F2", reason: "Nor this" }]),
      ),
    ).toBe(false);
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
