import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  discoverRules,
  projectDirs,
} from "../../../src/core/rules/discover.ts";

let dir: string;
let home: string;
let repo: string;
let pkg: string;

async function file(path: string, content = `# ${path}`): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "orca-rules-discover-")));
  home = join(dir, "home");
  repo = join(dir, "work", "repo");
  pkg = join(repo, "pkg");
  await mkdir(pkg, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("projectDirs", () => {
  it("lists top down to cwd, outermost first", () => {
    expect(projectDirs("/r/a/b", "/r")).toEqual(["/r", "/r/a", "/r/a/b"]);
    expect(projectDirs("/r", "/r")).toEqual(["/r"]);
  });

  it("keeps only cwd when cwd is outside top", () => {
    expect(projectDirs("/elsewhere", "/r")).toEqual(["/elsewhere"]);
    expect(projectDirs("/r-sibling", "/r")).toEqual(["/r-sibling"]);
  });
});

describe("discoverRules", () => {
  it("orders user rules, then outer to inner, each lexicographic, stopping at top", async () => {
    const rules = join(repo, ".claude", "rules");
    await file(join(home, ".claude", "rules", "u.md"));
    await file(join(dir, "work", ".claude", "rules", "above-top.md"));
    await file(join(rules, "b.md"));
    await file(join(rules, "a.md"));
    await file(join(rules, "sub", "c.md"));
    await file(join(rules, "notes.txt"));
    await file(join(pkg, ".claude", "rules", "inner.md"));

    const { rules: found, warnings } = await discoverRules({
      home,
      cwd: pkg,
      top: repo,
    });

    expect(warnings).toEqual([]);
    expect(found.map((rule) => [rule.source, rule.path, rule.base])).toEqual([
      ["user", join(home, ".claude", "rules", "u.md"), repo],
      ["project", join(rules, "a.md"), repo],
      ["project", join(rules, "b.md"), repo],
      ["project", join(rules, "sub", "c.md"), repo],
      ["project", join(pkg, ".claude", "rules", "inner.md"), pkg],
    ]);
  });

  it("follows symlinked files and directories, survives a cycle, and dedupes by realpath", async () => {
    const rules = join(repo, ".claude", "rules");
    const shared = join(dir, "shared");
    await file(join(shared, "s.md"));
    await file(join(shared, "dir", "x.md"));
    await file(join(rules, "a.md"));
    await symlink(join(shared, "s.md"), join(rules, "linked.md"));
    await symlink(join(shared, "dir"), join(rules, "linkdir"));
    await symlink(join(rules, "a.md"), join(rules, "dup.md"));
    await symlink(rules, join(rules, "loop"));
    await mkdir(join(pkg, ".claude", "rules"), { recursive: true });
    await symlink(join(shared, "s.md"), join(pkg, ".claude", "rules", "s.md"));

    const { rules: found, warnings } = await discoverRules({
      home,
      cwd: pkg,
      top: repo,
    });

    expect(warnings).toEqual([]);
    expect(found.map((rule) => rule.path)).toEqual([
      join(rules, "a.md"),
      join(shared, "dir", "x.md"),
      join(shared, "s.md"),
    ]);
  });

  it("parses each rule's paths and body", async () => {
    await file(
      join(repo, ".claude", "rules", "ts.md"),
      '---\npaths: ["src/**/*.ts"]\n---\nUse strict types.\n',
    );

    const { rules } = await discoverRules({ home, cwd: repo, top: repo });

    expect(rules).toEqual([
      {
        path: join(repo, ".claude", "rules", "ts.md"),
        source: "project",
        base: repo,
        globs: ["src/**/*.ts"],
        body: "Use strict types.",
      },
    ]);
  });

  it("warns about and skips a malformed or dangling rule", async () => {
    const rules = join(repo, ".claude", "rules");
    await file(join(rules, "bad.md"), "---\npaths: [unclosed\n---\nBody");
    await file(join(rules, "good.md"));
    await symlink(join(dir, "missing.md"), join(rules, "dangling.md"));

    const { rules: found, warnings } = await discoverRules({
      home,
      cwd: repo,
      top: repo,
    });

    expect(found.map((rule) => rule.path)).toEqual([join(rules, "good.md")]);
    expect(warnings).toHaveLength(2);
    expect(warnings).toContainEqual(
      `rules: skipped ${join(rules, "dangling.md")}: ENOENT`,
    );
    expect(
      warnings.some((warning) =>
        warning.startsWith(`rules: skipped ${join(rules, "bad.md")}: `),
      ),
    ).toBe(true);
  });

  it("finds nothing, silently, where no rules directory exists", async () => {
    expect(await discoverRules({ home, cwd: pkg, top: repo })).toEqual({
      rules: [],
      warnings: [],
    });
  });

  it("resolves a symlinked cwd before walking to top", async () => {
    await file(join(repo, ".claude", "rules", "a.md"));
    await symlink(repo, join(dir, "alias"));

    const { rules } = await discoverRules({
      home,
      cwd: join(dir, "alias", "pkg"),
      top: repo,
    });

    expect(rules.map((rule) => rule.path)).toEqual([
      join(repo, ".claude", "rules", "a.md"),
    ]);
  });
});
