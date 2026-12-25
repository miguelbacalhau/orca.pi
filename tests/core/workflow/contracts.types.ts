import { Type } from "typebox";
import { expectTypeOf } from "vitest";
import {
  declarePhase,
  defineWorkflow,
  implementPhase,
} from "../../../src/core/workflow/contracts.ts";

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

// Typecheck only. The runner tests exercise the phases in order.
export function checkWorkflowTypes() {
  expectTypeOf(scopeImpl.run).parameter(1).toEqualTypeOf<{ base: string }>();
  expectTypeOf(scopeImpl.run).returns.resolves.toEqualTypeOf<{
    files: string[];
  }>();
  // @ts-expect-error the output field has the wrong type
  implementPhase(scope, async () => ({ files: 42 }));
  // @ts-expect-error the output is missing its field
  implementPhase(scope, async () => ({}));
  // @ts-expect-error the input has no such field
  implementPhase(scope, async (_p, input) => ({ files: [input.nope] }));

  defineWorkflow({
    name: "review",
    description: "Review changed files",
    args: scope.input,
    result: review.output,
    phases: [scope, review],
    async run(wf, args) {
      expectTypeOf(args).toEqualTypeOf<{ base: string }>();
      const scoped = await wf.phase(scopeImpl, args);
      expectTypeOf(scoped).toEqualTypeOf<{ files: string[] }>();
      const found = await wf.phase(reviewImpl, scoped);
      expectTypeOf(found).toEqualTypeOf<{ findings: string[] }>();
      // @ts-expect-error the input does not match the contract
      await wf.phase(reviewImpl, { base: "main" });
      // @ts-expect-error a previous output cannot feed an incompatible phase
      await wf.phase(scopeImpl, found);
      return found;
    },
  });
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
}
