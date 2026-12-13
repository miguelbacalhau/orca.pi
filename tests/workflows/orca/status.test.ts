import { describe, expect, it } from "vitest";
import {
  executorIndicator,
  indicatorColor,
  phaseName,
} from "../../../src/workflows/orca/status.ts";

describe("indicator color", () => {
  it("reads the footer indicator's color off its leading symbol", () => {
    expect(indicatorColor("⠙ orca spec")).toBe("accent");
    expect(indicatorColor("! orca needs input")).toBe("warning");
    expect(indicatorColor("■ orca cancelling")).toBe("warning");
    expect(indicatorColor("✓ done")).toBe("success");
    expect(indicatorColor("✕ failed")).toBe("error");
    expect(indicatorColor("orca")).toBeUndefined();
    expect(indicatorColor("")).toBeUndefined();
  });
});

describe("phase names", () => {
  it("shows the short name of a stored phase, and lowercases any other", () => {
    expect(
      [
        "Preflight",
        "Specification",
        "Planning",
        "Implementation",
        "Verification",
        "Setup",
      ].map(phaseName),
    ).toEqual(["preflight", "spec", "plan", "implement", "verify", "setup"]);
  });
});

describe("executor indicator", () => {
  it("says a loop's phase, its count and stage, a ruling awaited, and a stop", () => {
    expect(
      executorIndicator(
        { kind: "loop", phase: "P3", total: 6, stage: "review" },
        0,
      ),
    ).toBe("⠋ orca P3/6 review");
    expect(executorIndicator({ kind: "loop", phase: "P1", total: 2 }, 1)).toBe(
      "⠙ orca P1/2",
    );
    expect(executorIndicator({ kind: "loop", total: 2 }, 0)).toBe(
      "⠋ orca final acceptance",
    );
    expect(
      executorIndicator(
        { kind: "loop", phase: "P3", total: 6, waiting: true, stopping: true },
        0,
      ),
    ).toBe("! orca needs input");
    expect(
      executorIndicator(
        { kind: "loop", phase: "P3", total: 6, stopping: true },
        0,
      ),
    ).toBe("■ orca stopping");
  });
});
