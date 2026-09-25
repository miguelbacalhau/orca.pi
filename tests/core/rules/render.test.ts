import { describe, expect, it } from "vitest";
import type { Rule } from "../../../src/core/rules/parse.ts";
import {
  renderAlways,
  renderScoped,
  sentinelPaths,
} from "../../../src/core/rules/render.ts";

const rule = (path: string, body: string, globs?: string[]): Rule => ({
  path,
  source: "project",
  base: "/repo",
  body,
  ...(globs ? { globs } : {}),
});

describe("renderAlways", () => {
  it("wraps each rule in pi's project_instructions tag inside project_rules", () => {
    expect(renderAlways([rule("/r/a.md", "A"), rule("/r/b.md", "B")])).toBe(
      "\n\n<project_rules>\n\n" +
        '<project_instructions path="/r/a.md">\nA\n</project_instructions>\n\n' +
        '<project_instructions path="/r/b.md">\nB\n</project_instructions>\n\n' +
        "</project_rules>\n",
    );
  });
});

describe("renderScoped", () => {
  it("leads with a sentinel and names the matching glob", () => {
    const text = renderScoped([
      { rule: rule("/r/ts.md", "TS", ["src/**/*.ts"]), glob: "src/**/*.ts" },
    ]);
    expect(text).toBe(
      '<!-- pi-rules: ["/r/ts.md"] -->\n' +
        '<project_instructions path="/r/ts.md" scope="matched: src/**/*.ts">\nTS\n</project_instructions>\n',
    );
  });

  it("round-trips its realpaths through sentinelPaths", () => {
    const paths = ["/r/a.md", "/r/with space, and comma.md"];
    const text = renderScoped(
      paths.map((path) => ({ rule: rule(path, "x", ["*"]), glob: "*" })),
    );
    expect(sentinelPaths(text)).toEqual(paths);
  });
});

describe("sentinelPaths", () => {
  it("finds nothing in text that does not start with the sentinel", () => {
    expect(sentinelPaths("file contents")).toEqual([]);
    expect(sentinelPaths('x\n<!-- pi-rules: ["/a"] -->')).toEqual([]);
    expect(sentinelPaths("<!-- pi-rules: not json -->\n")).toEqual([]);
    expect(sentinelPaths('<!-- pi-rules: {"a":1} -->')).toEqual([]);
  });
});
