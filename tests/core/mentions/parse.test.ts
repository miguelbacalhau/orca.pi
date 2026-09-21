import { describe, expect, it } from "vitest";
import { isCommandLine, mentions } from "../../../src/core/mentions/parse.ts";

describe("mentions", () => {
  it("reads an @ token at the start and after whitespace", () => {
    expect(mentions("@a.ts explain")).toEqual(["a.ts"]);
    expect(mentions("explain @src/index.ts and\n@b.ts\tplus @c")).toEqual([
      "src/index.ts",
      "b.ts",
      "c",
    ]);
  });

  it("opens a token after a quote or `=`, as pi's completer does", () => {
    expect(mentions("path=@a.ts '@b.ts'")).toEqual(["a.ts", "b.ts'"]);
  });

  it("ignores an @ in the middle of a word", () => {
    expect(mentions("mail me@example.com or a@b")).toEqual([]);
    expect(mentions("a bare @ names nothing")).toEqual([]);
  });

  it("takes a quoted path whole, spaces included", () => {
    expect(mentions('see @"my file.ts" and @"dir/other one.md"')).toEqual([
      "my file.ts",
      "dir/other one.md",
    ]);
  });

  it("keeps the order and drops repeats", () => {
    expect(mentions('@b @a @b @"a"')).toEqual(["b", "a"]);
  });

  it("names nothing on a `/` or `!` line", () => {
    expect(mentions("/review @src/index.ts")).toEqual([]);
    expect(mentions("  !cat @src/index.ts")).toEqual([]);
    expect(isCommandLine("/x")).toBe(true);
    expect(isCommandLine("not /x")).toBe(false);
  });
});
