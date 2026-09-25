import { describe, expect, it } from "vitest";
import { isCommandLine, mentions } from "../../../src/core/mentions/parse.ts";

describe("mentions", () => {
  it("reads @ tokens at the start and after whitespace, quoted ones whole, once each", () => {
    expect(mentions("@a.ts explain")).toEqual(["a.ts"]);
    expect(mentions("explain @src/index.ts and\n@b.ts\tplus @c")).toEqual([
      "src/index.ts",
      "b.ts",
      "c",
    ]);
    // Never in the middle of a word, and a bare @ names nothing.
    expect(mentions("mail me@example.com or a@b")).toEqual([]);
    expect(mentions("a bare @ names nothing")).toEqual([]);
    // A quoted path is taken whole, spaces included.
    expect(mentions('see @"my file.ts" and @"dir/other one.md"')).toEqual([
      "my file.ts",
      "dir/other one.md",
    ]);
    // In order, without repeats.
    expect(mentions('@b @a @b @"a"')).toEqual(["b", "a"]);
  });

  it("opens a token after a quote or `=`, as pi's completer does", () => {
    expect(mentions("path=@a.ts '@b.ts'")).toEqual(["a.ts", "b.ts'"]);
  });

  it("names nothing on a `/` or `!` line", () => {
    expect(mentions("/review @src/index.ts")).toEqual([]);
    expect(mentions("  !cat @src/index.ts")).toEqual([]);
    expect(isCommandLine("/x")).toBe(true);
    expect(isCommandLine("not /x")).toBe(false);
  });
});
