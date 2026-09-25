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
});

describe("parseStructuredOutput", () => {
  it("accepts conforming JSON, tolerating only JSON.parse's surrounding whitespace, typed by the schema", () => {
    for (const text of [
      '{"name":"a","count":1}',
      '\n  {"name":"a","count":1}\n\n',
    ]) {
      const result = parseStructuredOutput(schema, text);
      expect(result).toEqual({ ok: true, value: { name: "a", count: 1 } });
      if (!result.ok) throw new Error(result.error);
      expectTypeOf(result.value).toEqualTypeOf<{
        name: string;
        count: number;
      }>();
    }
  });

  it.each([
    ["malformed JSON", "{not json"],
    ["markdown-fenced JSON", '```json\n{"name":"a","count":1}\n```'],
    ["prose-wrapped JSON", 'Here is the result: {"name":"a","count":1}'],
    ["multi-line prose", 'Here is:\n{"name":"a"}\n'],
    ["empty text", ""],
  ])("rejects %s as not valid JSON, on one line", (_label, text) => {
    const result = parseStructuredOutput(schema, text);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^structured output is not valid JSON: .+/);
    expect(result.error).not.toMatch(/[\r\n\u2028\u2029]/);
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

  it.each([
    ["a newline", "bad\nkey", /bad key/],
    ["U+2028/U+2029 separators", "bad\u2028key\u2029x", /bad key x/],
  ])(
    "keeps the error on one line when a property name contains %s",
    (_label, key, expected) => {
      const result = parseStructuredOutput(
        Type.Object({ [key]: Type.String() }),
        "{}",
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatch(
        /^structured output does not conform to schema/,
      );
      expect(result.error).toMatch(expected);
      expect(result.error).not.toMatch(/[\r\n\u2028\u2029]/);
    },
  );
});
