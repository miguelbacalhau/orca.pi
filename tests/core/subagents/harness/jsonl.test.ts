import { describe, expect, it } from "vitest";
import { createJsonlReader } from "../../../../src/core/subagents/harness/jsonl.ts";

describe("createJsonlReader", () => {
  it("yields the same events however the stream is cut", () => {
    const stream = '{"a":1}\n{"b":"olá — ✓"}\n{"c":[1,2]}\n';
    const whole = createJsonlReader().feed(stream);
    expect(whole).toEqual([{ a: 1 }, { b: "olá — ✓" }, { c: [1, 2] }]);
    const reader = createJsonlReader();
    const pieces = [...stream].flatMap((char) => reader.feed(char));
    expect(pieces).toEqual(whole);
  });

  it("drains a trailing unterminated line only on flush, and flush is idempotent", () => {
    const reader = createJsonlReader();
    expect(reader.feed('{"a":1}\n{"b":2}')).toEqual([{ a: 1 }]);
    expect(reader.flush()).toEqual([{ b: 2 }]);
    expect(reader.flush()).toEqual([]);
  });

  it("splits on LF only, strips a CR, and skips blank and malformed lines", () => {
    const reader = createJsonlReader();
    expect(reader.feed('{"a":"x y"}\r\n\n   \nnot json\n{"b":2}\n')).toEqual([
      { a: "x y" },
      { b: 2 },
    ]);
  });

  it("drops a line over the limit without holding it, and says what it skipped", () => {
    const skipped: [string, string][] = [];
    const reader = createJsonlReader({
      limit: 20,
      onSkip: (why, start) => skipped.push([why, start]),
    });
    const long = `{"a":"${"x".repeat(30)}"}`;
    const read = [...`${long}\n{"b":2}\nnope\n\n${long}`].flatMap((char) =>
      reader.feed(char),
    );
    expect([...read, ...reader.flush()]).toEqual([{ b: 2 }]);
    expect(skipped).toEqual([
      ["too long", long.slice(0, 21)],
      ["malformed", "nope"],
      ["too long", long.slice(0, 21)],
    ]);
  });
});
