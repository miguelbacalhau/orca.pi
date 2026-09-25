import { describe, expect, it } from "vitest";
import { normalizePaths, parseRule } from "../../../src/core/rules/parse.ts";

const BOM = String.fromCharCode(0xfeff);

describe("parseRule", () => {
  it("leaves a rule without frontmatter unconditional", () => {
    expect(parseRule("Use tabs.\n")).toEqual({ body: "Use tabs." });
  });

  it("reads paths as a list, a string, or comma-separated globs", () => {
    for (const [text, globs] of [
      [
        '---\npaths:\n  - "src/**/*.ts"\n  - tests/**\n---\n\nBody\n',
        ["src/**/*.ts", "tests/**"],
      ],
      ['---\npaths: "src/**/*.{ts,tsx}"\n---\nBody', ["src/**/*.{ts,tsx}"]],
      // Each glob is trimmed, and a comma inside braces does not split.
      ["---\npaths: src/**, docs/*.md ,\n---\nBody", ["src/**", "docs/*.md"]],
      [
        "---\npaths: src/*.{ts,tsx}, docs/**\n---\nBody",
        ["src/*.{ts,tsx}", "docs/**"],
      ],
    ] as const) {
      expect(parseRule(text), text).toEqual({ globs, body: "Body" });
    }
    // An empty list is no paths at all.
    expect(parseRule("---\npaths: []\n---\nBody")).toEqual({ body: "Body" });
  });

  it("strips a BOM and normalises CRLF", () => {
    expect(parseRule(`${BOM}---\r\npaths: a/**\r\n---\r\nOne\r\nTwo`)).toEqual({
      globs: ["a/**"],
      body: "One\nTwo",
    });
  });

  it("throws on malformed YAML, for the caller to skip", () => {
    expect(() => parseRule("---\npaths: [unclosed\n---\nBody")).toThrow();
  });
});

describe("normalizePaths", () => {
  it("drops non-string and empty entries", () => {
    expect(
      normalizePaths(["a/**", 3, null, "", "  ", { x: 1 }, " b "]),
    ).toEqual(["a/**", "b"]);
    // A value that is neither list nor string, or no strings, is nothing.
    expect(normalizePaths(undefined)).toBeUndefined();
    expect(normalizePaths(42)).toBeUndefined();
    expect(normalizePaths([1, 2])).toBeUndefined();
  });
});
