import { describe, expect, it } from "vitest";
import {
  assertAssessment,
  attributeObjections,
  reviewBlocks,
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
