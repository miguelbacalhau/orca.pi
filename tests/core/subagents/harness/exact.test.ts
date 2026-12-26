import { describe, expect, it } from "vitest";
import {
  exactModel,
  sameModel,
} from "../../../../src/core/subagents/harness/exact.ts";

const launch = { systemPrompt: "", cwd: "/r", isolated: true, approve: false };

describe("an exact launch's model", () => {
  it("is the one it names, and none is no launch", () => {
    expect(exactModel({ ...launch, model: "claude-opus-5-6" }, "claude")).toBe(
      "claude-opus-5-6",
    );
    expect(() => exactModel(launch, "claude")).toThrow(
      "an exact launch on claude needs a model",
    );
  });

  it.each([
    ["claude-opus-5-6", "claude-opus-5-6"],
    // A snapshot of the alias, as a provider reports it.
    ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"],
    ["gpt-4o", "gpt-4o-2024-08-06"],
    ["claude-opus-5-6", "claude-opus-5-6@20261101"],
    // A context window beside the id.
    ["claude-opus-5-6", "claude-opus-5-6[1m]"],
    // A gateway's route before the id, on either side.
    ["openai/gpt-5.5", "gpt-5.5"],
    ["gpt-5.5", "openai/gpt-5.5"],
    // A snapshot that was asked for, as itself.
    ["openai/gpt-4o-2024-08-06", "gpt-4o-2024-08-06"],
    ["claude-sonnet-4-5-20250929", "claude-sonnet-4-5-20250929[1m]"],
  ])("takes %s as answered by %s", (asked, reported) => {
    expect(sameModel(asked, reported)).toBe(true);
  });

  it.each([
    ["claude-fable-5-2", "claude-opus-5"],
    ["claude-opus-5-6", "claude-sonnet-5-6"],
    // A longer id is another model, never a snapshot.
    ["gpt-4o", "gpt-4o-mini"],
    ["claude-opus-5", "claude-opus-5-5"],
    ["gpt-5.5", "openai/gpt-5.5-mini"],
    // A date that was asked for is part of the name: another snapshot, or
    // whatever the undated name now is, is not what was asked for.
    ["gpt-4o-2024-08-06", "gpt-4o-2024-11-20"],
    ["openai/gpt-4o-2024-08-06", "openai/gpt-4o-2024-11-20"],
    ["gpt-4o-2024-08-06", "gpt-4o"],
  ])("takes %s as not answered by %s", (asked, reported) => {
    expect(sameModel(asked, reported)).toBe(false);
  });
});
