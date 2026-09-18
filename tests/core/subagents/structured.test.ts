import { Type } from "typebox";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  parseStructuredOutput,
  renderSchemaInstruction,
} from "../../../src/core/subagents/structured.ts";

const schema = Type.Object({ name: Type.String(), count: Type.Number() });

describe("renderSchemaInstruction", () => {
  it("embeds the schema JSON verbatim", () => {
    expect(renderSchemaInstruction(schema)).toContain(JSON.stringify(schema));
  });

  it("demands a final message that is only JSON", () => {
    expect(renderSchemaInstruction(schema)).toMatch(
      /only a single JSON value that conforms/i,
    );
  });

  it("forbids prose and code fences", () => {
    const instruction = renderSchemaInstruction(schema);
    expect(instruction).toMatch(/no prose/i);
    expect(instruction).toMatch(/no code fences/i);
  });
});

describe("parseStructuredOutput", () => {
  it("accepts conforming JSON and returns the parsed value", () => {
    const result = parseStructuredOutput(schema, '{"name":"a","count":1}');
    expect(result).toEqual({ ok: true, value: { name: "a", count: 1 } });
  });

  it("types the parsed value as the schema's static type", () => {
    const result = parseStructuredOutput(schema, '{"name":"a","count":1}');
    if (!result.ok) throw new Error(result.error);
    expectTypeOf(result.value).toEqualTypeOf<{ name: string; count: number }>();
  });

  it("tolerates only JSON.parse's own surrounding whitespace", () => {
    const result = parseStructuredOutput(
      schema,
      '\n  {"name":"a","count":1}\n\n',
    );
    expect(result).toEqual({ ok: true, value: { name: "a", count: 1 } });
  });

  it("rejects malformed JSON", () => {
    const result = parseStructuredOutput(schema, "{not json");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^structured output is not valid JSON: .+/);
  });

  it("rejects JSON that does not conform, naming the offending fields", () => {
    const result = parseStructuredOutput(schema, '{"name":42}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(
      /^structured output does not conform to schema/,
    );
    expect(result.error).toMatch(/name/);
    expect(result.error).toMatch(/count/);
    expect(result.error).not.toMatch(/[\r\n\u2028\u2029]/);
  });

  it("rejects markdown-fenced JSON rather than stripping the fences", () => {
    const result = parseStructuredOutput(
      schema,
      '```json\n{"name":"a","count":1}\n```',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^structured output is not valid JSON: .+/);
  });

  it("rejects prose-wrapped JSON rather than extracting the JSON", () => {
    const result = parseStructuredOutput(
      schema,
      'Here is the result: {"name":"a","count":1}',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^structured output is not valid JSON: .+/);
  });

  it("keeps the error on one line when a property name contains a newline", () => {
    const newlineSchema = Type.Object({ "bad\nkey": Type.String() });
    const result = parseStructuredOutput(newlineSchema, "{}");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(
      /^structured output does not conform to schema/,
    );
    expect(result.error).toMatch(/bad key/);
    expect(result.error).not.toMatch(/[\r\n\u2028\u2029]/);
  });

  it("neutralizes U+2028/U+2029 line separators in the validation detail", () => {
    const separatorSchema = Type.Object({
      "bad\u2028key\u2029x": Type.String(),
    });
    const result = parseStructuredOutput(separatorSchema, "{}");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(
      /^structured output does not conform to schema/,
    );
    expect(result.error).toMatch(/bad key x/);
    expect(result.error).not.toMatch(/[\r\n\u2028\u2029]/);
  });

  it("keeps the error on one line when the text spans several lines", () => {
    const result = parseStructuredOutput(schema, 'Here is:\n{"name":"a"}\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^structured output is not valid JSON: .+/);
    expect(result.error).not.toMatch(/[\r\n\u2028\u2029]/);
  });

  it("rejects empty text", () => {
    const result = parseStructuredOutput(schema, "");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^structured output is not valid JSON: .+/);
  });
});
