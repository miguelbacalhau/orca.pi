import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalPath,
  matchingGlob,
  resolveToolPath,
} from "../../../src/core/rules/match.ts";
import type { Rule } from "../../../src/core/rules/parse.ts";

const rule = (globs: string[], base = "/repo"): Rule => ({
  path: "/repo/.claude/rules/r.md",
  source: "project",
  base,
  globs,
  body: "",
});

describe("matchingGlob", () => {
  it("supports ** and braces, a ./ prefix, and answers the first glob that matches", () => {
    const tsx = rule(["src/**/*.{ts,tsx}"]);
    expect(matchingGlob(tsx, "/repo/src/a.ts")).toBe("src/**/*.{ts,tsx}");
    expect(matchingGlob(tsx, "/repo/src/deep/er/b.tsx")).toBe(
      "src/**/*.{ts,tsx}",
    );
    expect(matchingGlob(tsx, "/repo/src/c.js")).toBeUndefined();
    expect(matchingGlob(tsx, "/repo/lib/a.ts")).toBeUndefined();
    expect(matchingGlob(rule(["./src/*.ts"]), "/repo/src/a.ts")).toBe(
      "./src/*.ts",
    );
    expect(matchingGlob(rule(["docs/**", "**/*.md"]), "/repo/a/b.md")).toBe(
      "**/*.md",
    );
  });

  it("never matches a path outside the rule's base", () => {
    const any = rule(["**"]);
    expect(matchingGlob(any, "/elsewhere/a.ts")).toBeUndefined();
    expect(matchingGlob(any, "/repo-sibling/a.ts")).toBeUndefined();
    expect(matchingGlob(any, "/repo")).toBeUndefined();
  });

  it("never matches an unconditional rule", () => {
    const always: Rule = { ...rule([]), globs: undefined };
    expect(matchingGlob(always, "/repo/a.ts")).toBeUndefined();
  });
});

describe("resolveToolPath", () => {
  it("resolves against cwd, strips a leading @, expands ~, and keeps absolute paths", () => {
    expect(resolveToolPath("src/a.ts", "/repo")).toBe("/repo/src/a.ts");
    expect(resolveToolPath("../x/a.ts", "/repo/sub")).toBe("/repo/x/a.ts");
    expect(resolveToolPath("@src/a.ts", "/repo")).toBe("/repo/src/a.ts");
    expect(resolveToolPath("~/a.ts", "/repo")).toBe(join(homedir(), "a.ts"));
    expect(resolveToolPath("~", "/repo")).toBe(homedir());
    expect(resolveToolPath("/abs/a.ts", "/repo")).toBe("/abs/a.ts");
  });
});

describe("canonicalPath", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "orca-rules-match-")));
    await mkdir(join(dir, "repo", "src"), { recursive: true });
    await writeFile(join(dir, "repo", "src", "a.ts"), "");
    await symlink(join(dir, "repo"), join(dir, "link"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("resolves a symlinked checkout through realpath", async () => {
    const file = await canonicalPath(join(dir, "link", "src", "a.ts"));
    expect(file).toBe(join(dir, "repo", "src", "a.ts"));
    expect(matchingGlob(rule(["src/*.ts"], join(dir, "repo")), file)).toBe(
      "src/*.ts",
    );
  });

  it("keeps the missing tail of a file that does not exist yet", async () => {
    expect(await canonicalPath(join(dir, "link", "src", "new", "b.ts"))).toBe(
      join(dir, "repo", "src", "new", "b.ts"),
    );
  });
});
