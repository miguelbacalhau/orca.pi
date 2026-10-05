import { describe, expect, it } from "vitest";
import {
  assertAssessment,
  attributeObjections,
  canonicalModel,
  reviewBlocks,
  reviewOpen,
  validateSpec,
} from "../../../src/workflows/orca/contracts.ts";
import { content, options, spec } from "./fixture.ts";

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
          coverage: content.requirements.map((r) => ({
            briefId: r.id,
            preserved: true,
            evidence: "yes",
          })),
          blockers: ["API prerequisite needs its dependent to pass"],
        },
        content,
      ),
    ).toThrow("intermediate");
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
