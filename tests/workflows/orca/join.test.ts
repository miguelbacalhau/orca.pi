import { describe, expect, it } from "vitest";
import { objectiveRenderers } from "../../../src/workflows/orca/api.ts";

describe("objective calls in a row", () => {
  const { tools } = objectiveRenderers();
  const result = (summary: string, model = "a/opus") => ({
    content: [{ type: "text" as const, text: "{}" }],
    details: { summary, models: [model] },
    isError: false,
  });

  it("join as one row with a line each", () => {
    for (const name of ["obj_decide", "obj_update", "obj_investigate"])
      expect(tools[name]?.join?.([result("One"), result("Two")])).toMatchObject(
        { details: { summary: "One\nTwo", models: ["a/opus"] } },
      );
    expect(tools.obj_ask?.join).toBeUndefined();
  });

  it("stay apart when another model made one", () => {
    expect(
      tools.obj_decide?.join?.([result("One"), result("Two", "a/fable")]),
    ).toBeUndefined();
  });
});
