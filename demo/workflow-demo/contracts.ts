import { type Static, Type } from "typebox";
import { declarePhase } from "../../src/core/workflow/api.ts";

/**
 * The demo's phase contracts, and the worked example of the contract model: a
 * phase is declared once, here, and implemented in `phases/<name>.ts`. The
 * workflow file (`index.ts`) and each implementing file import this module
 * and nothing else from each other, so the contract is the only shared truth.
 */

/** One reviewer finding, as the schema'd subagent must report it. */
export const findingSchema = Type.Object({
  file: Type.String(),
  line: Type.Number(),
  severity: Type.Union([
    Type.Literal("low"),
    Type.Literal("medium"),
    Type.Literal("high"),
  ]),
  summary: Type.String(),
});

/** What one reviewer child answers with: every finding for one file. */
export const reviewOutputSchema = Type.Object({
  findings: Type.Array(findingSchema),
});

/** Scope: from a base ref to the list of files worth reviewing. */
export const scope = declarePhase(
  "Scope",
  Type.Object({ base: Type.String() }),
  Type.Object({ files: Type.Array(Type.String()) }),
);

/**
 * Review: from that list to every finding, one child per file. `logRoot` is
 * where the children are recorded: a phase gets everything it reads as input.
 */
export const review = declarePhase(
  "Review",
  Type.Object({ files: Type.Array(Type.String()), logRoot: Type.String() }),
  Type.Object({ findings: Type.Array(findingSchema) }),
);

/** The workflow's result: the review phase's output. */
export type ReviewResult = Static<typeof review.output>;
