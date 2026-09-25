import { describe, expect, it } from "vitest";
import { normalizePaths, parseRule } from "../../../src/core/rules/parse.ts";

const BOM = String.fromCharCode(0xfeff);

describe("parseRule", () => {
  it("leaves a rule without frontmatter unconditional", () => {
    expect(parseRule("Use tabs.\n")).toEqual({ body: "Use tabs." });
  });

  it("reads paths as a YAML list", () => {
    expect(
      parseRule('---\npaths:\n  - "src/**/*.ts"\n  - tests/**\n---\n\nBody\n'),
    ).toEqual({ globs: ["src/**/*.ts", "tests/**"], body: "Body" });
  });

  it("reads paths as a single string", () => {
    expect(parseRule('---\npaths: "src/**/*.{ts,tsx}"\n---\nBody')).toEqual({
      globs: ["src/**/*.{ts,tsx}"],
      body: "Body",
    });
  });

  it("splits a comma-separated string and trims each glob", () => {
    expect(parseRule("---\npaths: src/**, docs/*.md ,\n---\nBody")).toEqual({
      globs: ["src/**", "docs/*.md"],
      body: "Body",
    });
  });

  it("keeps commas inside braces when splitting a string", () => {
    expect(parseRule("---\npaths: src/*.{ts,tsx}, docs/**\n---\nBody")).toEqual(
      { globs: ["src/*.{ts,tsx}", "docs/**"], body: "Body" },
    );
  });

  it("treats an empty list as no paths", () => {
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
  });

  it("returns nothing for a value that is neither list nor string", () => {
    expect(normalizePaths(undefined)).toBeUndefined();
    expect(normalizePaths(42)).toBeUndefined();
    expect(normalizePaths([1, 2])).toBeUndefined();
  });
});
