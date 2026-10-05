import { afterEach, describe, expect, it } from "vitest";
import { validate } from "../../../src/workflows/orca/contracts.ts";
import {
  reviewChecks,
  savedReviewSchema,
} from "../../../src/workflows/orca/pipeline.ts";
import { event, events } from "../../../src/workflows/orca/store.ts";
import { command, fixture, options, spec } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("review round checks", () => {
  it("runs the item's acceptance, then the project checks its integration names, each ID once", () => {
    const item = spec().items[0];
    const lint = { ...command, id: "lint", args: ["lint"] };
    const unrelated = { ...command, id: "unrelated" };
    expect(
      reviewChecks({ ...item, integrationChecks: ["project", "lint"] }, [
        command,
        lint,
        unrelated,
      ]).map((c) => c.id),
    ).toEqual(["A1", "project", "lint"]);
    // A synthetic repair item whose acceptance already is the project checks.
    expect(
      reviewChecks(
        {
          ...item,
          acceptance: options().checks,
          integrationChecks: ["project"],
        },
        options().checks,
      ),
    ).toEqual(options().checks);
  });
});

describe("saved reviews", () => {
  it("still reads reviews journaled before fix locations and declines", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const old = {
      id: "W1-CHECK-EVIDENCE-01",
      severity: "high",
      location: "W1 validation",
      rationale: "No integration-ci evidence",
      disposition: "open",
      evidence: "Only A1 was supplied",
    };
    event(f.manifest.directory, "review", {
      key: "W1",
      round: 0,
      tree: "tree",
      bytes: "bytes",
      message: "feat: a",
      previous: { findings: [] },
      findings: [old],
      checks: [{ id: "A1", ok: true, detail: "" }],
    });
    const saved = validate(
      savedReviewSchema,
      events(f.manifest.directory).findLast((e) => e.type === "review")?.data,
      "saved review",
    );
    expect(saved.findings).toEqual([old]);
    expect(saved.declines).toBeUndefined();
  });
});
