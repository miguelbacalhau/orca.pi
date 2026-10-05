/**
 * The factories that make a contract, an implementation, and a workflow
 * definition infer their schema types from their arguments, plus the strict
 * boundary validator the runner applies to args, phase inputs, phase outputs,
 * and the result.
 */
import type { Static, TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import type {
  PhaseContext,
  PhaseContract,
  PhaseImplementation,
  WorkflowDefinition,
} from "./types.ts";

/** Declares a phase: its title and the schemas of its input and output. */
export function declarePhase<In extends TSchema, Out extends TSchema>(
  title: string,
  input: In,
  output: Out,
): PhaseContract<In, Out> {
  return { title, input, output };
}

/**
 * Pairs `contract` with the code that fulfils it. `run` is contextually typed
 * by the contract, so a body whose input parameter or return value does not
 * match the contract's derived types is rejected where it is written.
 */
export function implementPhase<In extends TSchema, Out extends TSchema>(
  contract: PhaseContract<In, Out>,
  run: (p: PhaseContext, input: Static<In>) => Promise<Static<Out>>,
): PhaseImplementation<In, Out> {
  return { contract, run };
}

/**
 * An identity with inference: ties `run`'s `args` parameter to the `args`
 * schema and its return value to the `result` schema.
 */
export function defineWorkflow<
  Args extends TSchema,
  Result extends TSchema,
  Host = undefined,
>(
  definition: WorkflowDefinition<Args, Result, Host>,
): WorkflowDefinition<Args, Result, Host> {
  return definition;
}

/** Thrown by `WorkflowContext.gate` when the check answers `{ ok: false }`. */
export class GateFailed extends Error {
  readonly gate: string;
  readonly detail: string;

  constructor(gate: string, detail: string) {
    super(`gate "${gate}" failed: ${singleLine(detail)}`);
    this.name = "GateFailed";
    this.gate = gate;
    this.detail = detail;
  }
}

/** How many validation errors are folded into the one-line failure detail. */
const MAX_ERROR_DETAILS = 3;

/**
 * Strictly validates `value` against `schema`; the returned string, when
 * there is one, is the one-line failure naming `what` and the first few
 * offending paths, the same discipline schema'd subagent output gets.
 */
export function describeSchemaFailure(
  what: string,
  schema: TSchema,
  value: unknown,
): string | undefined {
  if (Check(schema, value)) return undefined;
  const detail = Errors(schema, value)
    .slice(0, MAX_ERROR_DETAILS)
    .map((error) => {
      const path = error.instancePath === "" ? "/" : error.instancePath;
      return `${path}: ${error.message}`;
    })
    .join("; ");
  const suffix = detail === "" ? "" : `: ${singleLine(detail)}`;
  return `${what} does not conform to schema${suffix}`;
}

/** Collapses every ECMAScript line terminator so a message stays one line. */
function singleLine(text: string): string {
  return text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim();
}
