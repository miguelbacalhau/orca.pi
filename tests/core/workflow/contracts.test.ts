import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
  describeSchemaFailure,
  GateFailed,
} from "../../../src/core/workflow/contracts.ts";

describe("describeSchemaFailure", () => {
  it("is undefined for a conforming value and names the offending path on one line otherwise", () => {
    const output = Type.Object({ files: Type.Array(Type.String()) });
    expect(
      describeSchemaFailure("x", output, { files: ["a"] }),
    ).toBeUndefined();
    const message = describeSchemaFailure('output of phase "Scope"', output, {
      files: [1],
    });
    expect(message).toMatch(
      /^output of phase "Scope" does not conform to schema: \/files\/0: /,
    );
    expect(message).not.toContain("\n");
  });
});

describe("GateFailed", () => {
  it("carries the gate name and detail, with a one-line message", () => {
    const error = new GateFailed("typecheck", "error TS2322\nsecond line");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("GateFailed");
    expect(error.gate).toBe("typecheck");
    expect(error.detail).toBe("error TS2322\nsecond line");
    expect(error.message).toBe(
      'gate "typecheck" failed: error TS2322 second line',
    );
  });
});
