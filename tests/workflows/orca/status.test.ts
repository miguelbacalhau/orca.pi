import { describe, expect, it } from "vitest";
import {
  indicatorColor,
  noticeLevel,
  phaseName,
  runStatus,
  statusRow,
  statusText,
} from "../../../src/workflows/orca/status.ts";

type State = Parameters<typeof runStatus>[0];
const state = (patch: Partial<State>): State => ({
  status: "running-recently-observed",
  cancellation: "none",
  outcome: undefined,
  ...patch,
});
const finished = (status: string) =>
  state({ status: "finished", outcome: { status } });

describe("run status table", () => {
  it("gives every run state one symbol, word, and color", () => {
    const row = (s: State) => {
      const { symbol, word, color } = runStatus(s);
      return [symbol, word, color];
    };
    expect(row(state({}))).toEqual(["⠋", "running", "accent"]);
    expect(row(state({ status: "awaiting-resolution" }))).toEqual([
      "!",
      "needs input",
      "warning",
    ]);
    expect(row(state({ status: "owned-or-uncertain" }))).toEqual([
      "?",
      "unobserved",
      "warning",
    ]);
    expect(row(state({ status: "interrupted" }))).toEqual([
      "■",
      "interrupted",
      "warning",
    ]);
    expect(row(state({ cancellation: "requested" }))).toEqual([
      "■",
      "cancelling",
      "warning",
    ]);
    expect(row(finished("complete"))).toEqual(["✓", "done", "success"]);
    expect(row(finished("succeeded"))).toEqual(["✓", "done", "success"]);
    expect(row(finished("blocked"))).toEqual(["✕", "blocked", "error"]);
    expect(row(finished("failed"))).toEqual(["✕", "failed", "error"]);
  });

  it("lets a pending resolution outrank a cancellation, and an interruption outrank a stale one", () => {
    expect(
      runStatus(
        state({ status: "awaiting-resolution", cancellation: "cancelling" }),
      ).kind,
    ).toBe("needs-input");
    expect(
      runStatus(state({ status: "interrupted", cancellation: "requested" }))
        .kind,
    ).toBe("interrupted");
    expect(
      runStatus(
        state({ status: "owned-or-uncertain", cancellation: "cancelling" }),
      ).kind,
    ).toBe("cancelling");
  });

  it("turns the spinner only while running", () => {
    expect(statusRow("running", 1).symbol).toBe("⠙");
    expect(statusRow("running", 11).symbol).toBe("⠙");
    expect(statusText(state({}), 2)).toBe("⠹ running");
    expect(statusText(finished("complete"), 2)).toBe("✓ done");
  });

  it("maps a status's color to the notice level of its line", () => {
    expect(noticeLevel(statusRow("done"))).toBe("success");
    expect(noticeLevel(statusRow("interrupted"))).toBe("warning");
    expect(noticeLevel(statusRow("blocked"))).toBe("error");
    expect(noticeLevel(statusRow("running"))).toBe("info");
  });
});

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
