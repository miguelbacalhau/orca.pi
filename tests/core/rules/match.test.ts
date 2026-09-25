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
  it("supports ** and brace expansion", () => {
    const tsx = rule(["src/**/*.{ts,tsx}"]);
    expect(matchingGlob(tsx, "/repo/src/a.ts")).toBe("src/**/*.{ts,tsx}");
    expect(matchingGlob(tsx, "/repo/src/deep/er/b.tsx")).toBe(
      "src/**/*.{ts,tsx}",
    );
    expect(matchingGlob(tsx, "/repo/src/c.js")).toBeUndefined();
    expect(matchingGlob(tsx, "/repo/lib/a.ts")).toBeUndefined();
  });

  it("returns the first glob that matches", () => {
    expect(matchingGlob(rule(["docs/**", "**/*.md"]), "/repo/a/b.md")).toBe(
      "**/*.md",
    );
  });

  it("accepts a ./-prefixed glob", () => {
    expect(matchingGlob(rule(["./src/*.ts"]), "/repo/src/a.ts")).toBe(
      "./src/*.ts",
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

  it("pins the limits of path.matchesGlob: dot segments and single-item braces", () => {
    expect(matchingGlob(rule(["src/**/*.ts"]), "/repo/src/.hidden/b.ts")).toBe(
      undefined,
    );
    expect(matchingGlob(rule(["*"]), "/repo/.env")).toBeUndefined();
    expect(matchingGlob(rule(["*.{ts}"]), "/repo/a.ts")).toBeUndefined();
  });
});

describe("resolveToolPath", () => {
  it("resolves relative paths against cwd", () => {
    expect(resolveToolPath("src/a.ts", "/repo")).toBe("/repo/src/a.ts");
    expect(resolveToolPath("../x/a.ts", "/repo/sub")).toBe("/repo/x/a.ts");
  });

  it("strips a leading @", () => {
    expect(resolveToolPath("@src/a.ts", "/repo")).toBe("/repo/src/a.ts");
  });

  it("expands ~", () => {
    expect(resolveToolPath("~/a.ts", "/repo")).toBe(join(homedir(), "a.ts"));
    expect(resolveToolPath("~", "/repo")).toBe(homedir());
  });

  it("keeps absolute paths", () => {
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
