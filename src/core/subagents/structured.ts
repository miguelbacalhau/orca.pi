/**
 * Pure helpers for schema'd subagent output: renders the instruction block that
 * tells a child its final message must be only JSON, and strictly parses and
 * validates that final message against the schema.
 *
 * Parsing is deliberately unforgiving. Nothing is stripped before `JSON.parse`,
 * so a fenced or prose-wrapped final message is a reported failure rather than a
 * silent success — the caller's whole guarantee is that a conforming value came
 * back or that non-conformance is detectable.
 */
import type { Static, TSchema } from "typebox";
import { Check, Errors } from "typebox/value";

/** How many validation errors are folded into the one-line failure detail. */
const MAX_ERROR_DETAILS = 3;

/** The instruction block appended to a schema'd child's system prompt. */
export function renderSchemaInstruction(schema: TSchema): string {
  return [
    "## Structured output (required)",
    "",
    "Your final message must be only a single JSON value that conforms to the",
    "JSON Schema below. Output raw JSON only: no prose, no explanation, no",
    "markdown, and no code fences before or after the JSON.",
    "",
    JSON.stringify(schema),
  ].join("\n");
}

/**
 * `text` parsed as JSON and nothing else: nothing is stripped first, so a
 * fenced or prose-wrapped reply is a reported failure.
 */
export function parseStrictJson(
  text: string,
): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(text) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      error: `structured output is not valid JSON: ${singleLine(detail)}`,
    };
  }
}

/** Validates an already parsed `value` against `schema`. */
export function checkStructuredOutput<T extends TSchema>(
  schema: T,
  value: unknown,
): { ok: true; value: Static<T> } | { ok: false; error: string } {
  if (Check(schema, value)) return { ok: true, value };
  return { ok: false, error: describeValidationFailure(schema, value) };
}

/** Strictly parses `text` as JSON and validates it against `schema`. */
export function parseStructuredOutput<T extends TSchema>(
  schema: T,
  text: string,
): { ok: true; value: Static<T> } | { ok: false; error: string } {
  const parsed = parseStrictJson(text);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  return checkStructuredOutput(schema, parsed.value);
}

/** Folds the first few validation errors into one human-readable line. */
function describeValidationFailure(schema: TSchema, value: unknown): string {
  const detail = Errors(schema, value)
    .slice(0, MAX_ERROR_DETAILS)
    .map((error) => {
      const path = error.instancePath === "" ? "/" : error.instancePath;
      return `${path}: ${error.message}`;
    })
    .join("; ");
  const suffix = detail === "" ? "" : `: ${singleLine(detail)}`;
  return `structured output does not conform to schema${suffix}`;
}

/**
 * Collapses line breaks in externally derived detail (engine parse messages,
 * schema property names) so the returned `error` is always one line. The class
 * covers every ECMAScript line terminator, not just CR/LF, so a U+2028 or
 * U+2029 smuggled in through a schema or the child's text cannot split it.
 */
function singleLine(text: string): string {
  return text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim();
}
