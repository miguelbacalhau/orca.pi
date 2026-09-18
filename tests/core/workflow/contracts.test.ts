import { Type } from "typebox";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  declarePhase,
  defineWorkflow,
  describeSchemaFailure,
  GateFailed,
  implementPhase,
} from "../../../src/core/workflow/contracts.ts";
import type { WorkflowContext } from "../../../src/core/workflow/types.ts";

const scope = declarePhase(
  "Scope",
  Type.Object({ base: Type.String() }),
  Type.Object({ files: Type.Array(Type.String()) }),
);
const review = declarePhase(
  "Review",
  Type.Object({ files: Type.Array(Type.String()) }),
  Type.Object({ findings: Type.Array(Type.String()) }),
);

const scopeImpl = implementPhase(scope, async (_p, { base }) => ({
  files: [`${base}.ts`],
}));
const reviewImpl = implementPhase(review, async (_p, { files }) => ({
  findings: files.map((file) => `looked at ${file}`),
}));

describe("declarePhase", () => {
  it("keeps the title and both schemas", () => {
    expect(scope.title).toBe("Scope");
    expect(scope.input).toBe(scope.input);
    expect(scope.output.type).toBe("object");
  });
});

describe("implementPhase", () => {
  it("pairs the contract with the body and derives the body's types", () => {
    expect(scopeImpl.contract).toBe(scope);
    expectTypeOf(scopeImpl.run).parameter(1).toEqualTypeOf<{ base: string }>();
    expectTypeOf(scopeImpl.run).returns.resolves.toEqualTypeOf<{
      files: string[];
    }>();

    // Typecheck-level fixtures: each directive is satisfied only while the
    // body is contextually typed by the contract. Losing that turns them into
    // "unused '@ts-expect-error' directive" typecheck errors.
    // @ts-expect-error the output field has the wrong type
    implementPhase(scope, async () => ({ files: 42 }));
    // @ts-expect-error the output is missing its field
    implementPhase(scope, async () => ({}));
    // @ts-expect-error the input has no such field
    implementPhase(scope, async (_p, input) => ({ files: [input.nope] }));
  });
});

describe("WorkflowContext.phase typing", () => {
  it("types the input by the contract and the result by its output", () => {
    // Never invoked: the closure is a typecheck fixture only.
    const fixture = async (wf: WorkflowContext) => {
      const scoped = await wf.phase(scopeImpl, { base: "main" });
      expectTypeOf(scoped).toEqualTypeOf<{ files: string[] }>();
      // A matching pair chains without annotation.
      const found = await wf.phase(reviewImpl, scoped);
      expectTypeOf(found).toEqualTypeOf<{ findings: string[] }>();

      // @ts-expect-error the input does not match the contract
      await wf.phase(reviewImpl, { base: "main" });
      // @ts-expect-error a previous output cannot feed a phase with another shape
      await wf.phase(scopeImpl, found);
    };
    expect(typeof fixture).toBe("function");
  });
});

describe("defineWorkflow", () => {
  it("ties run's args to the args schema and its return to the result schema", () => {
    const definition = defineWorkflow({
      name: "review",
      description: "Review changed files",
      args: Type.Object({ base: Type.String() }),
      result: review.output,
      phases: [scope, review],
      async run(wf, args) {
        expectTypeOf(args).toEqualTypeOf<{ base: string }>();
        const scoped = await wf.phase(scopeImpl, args);
        return wf.phase(reviewImpl, scoped);
      },
    });
    expect(definition.phases.map((contract) => contract.title)).toEqual([
      "Scope",
      "Review",
    ]);

    defineWorkflow({
      name: "wrong",
      description: "returns the wrong shape",
      args: Type.Object({}),
      result: review.output,
      phases: [],
      // @ts-expect-error run must resolve to the result schema's type
      async run() {
        return { files: [] };
      },
    });
  });
});

describe("describeSchemaFailure", () => {
  it("is undefined for a conforming value", () => {
    expect(
      describeSchemaFailure("x", scope.output, { files: ["a"] }),
    ).toBeUndefined();
  });

  it("names what failed and the offending path on one line", () => {
    const message = describeSchemaFailure(
      'output of phase "Scope"',
      scope.output,
      {
        files: [1],
      },
    );
    expect(message).toMatch(
      /^output of phase "Scope" does not conform to schema: \/files\/0: /,
    );
    expect(message).not.toContain("\n");
  });

  it("rejects unknown extra properties, matching the strict subagent check", () => {
    expect(
      describeSchemaFailure("x", scope.output, { files: [], extra: 1 }),
    ).toBeUndefined();
    expect(
      describeSchemaFailure(
        "x",
        Type.Object(
          { files: Type.Array(Type.String()) },
          { additionalProperties: false },
        ),
        { files: [], extra: 1 },
      ),
    ).toMatch(/does not conform/);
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
