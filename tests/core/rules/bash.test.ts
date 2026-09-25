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
  bashPaths,
  existingFiles,
  shellCommands,
} from "../../../src/core/rules/bash.ts";

describe("shellCommands", () => {
  it("splits at operators and newlines, resolving quotes and escapes", () => {
    expect(
      shellCommands(
        `sed -n '1,20p' "src/b c.ts" && grep -n foo src/d.ts | head; echo a\\ b\nls`,
      ),
    ).toEqual([
      ["sed", "-n", "1,20p", "src/b c.ts"],
      ["grep", "-n", "foo", "src/d.ts"],
      ["head"],
      ["echo", "a b"],
      ["ls"],
    ]);
  });

  it("keeps operators inside quotes, and ends a word at a redirection", () => {
    expect(
      shellCommands(`python3 -c "a(); b | c" >out.ts 2>&1 <in.txt`),
    ).toEqual([
      ["python3", "-c", "a(); b | c", "out.ts", "2"],
      ["1", "in.txt"],
    ]);
  });
});

describe("bashPaths", () => {
  const cwd = "/repo";

  it("resolves the words that look like paths against cwd", () => {
    expect(bashPaths("cat src/a.ts ../x/b.go /abs/c.md", cwd)).toEqual([
      "/repo/src/a.ts",
      "/x/b.go",
      "/abs/c.md",
    ]);
  });

  it("follows cd for the commands after it", () => {
    const paths = bashPaths(
      "cd backend && sed -i 's/a/b/' pkg/x.go; cd .. && cat y.ts",
      cwd,
    );
    expect(paths).toContain("/repo/backend/pkg/x.go");
    expect(paths).toContain("/repo/y.ts");
  });

  it("reaches into flag values, file:line, and quoted python source", () => {
    const paths = bashPaths(
      `tool --file=src/a.ts; grep x src/b.ts:3; python3 -c "open('src/c.ts','w').write('x')"`,
      cwd,
    );
    expect(paths).toEqual(
      expect.arrayContaining([
        "/repo/src/a.ts",
        "/repo/src/b.ts",
        "/repo/src/c.ts",
      ]),
    );
  });

  it("finds a heredoc's target", () => {
    expect(
      bashPaths("cat > src/new.ts <<'EOF'\nexport const a = 1;\nEOF", cwd),
    ).toContain("/repo/src/new.ts");
  });

  it("expands ~/ and skips flags, bare dots, and plain words", () => {
    expect(bashPaths("ls -la . .. ~/notes/x.md --verbose foo", cwd)).toEqual([
      join(homedir(), "notes", "x.md"),
    ]);
  });

  it("cannot see paths built at run time", () => {
    expect(bashPaths('for f in a b; do cat "$f.ts"; done', cwd)).toEqual([
      "/repo/f.ts",
    ]);
  });
});

describe("existingFiles", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "orca-rules-bash-")));
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "a.ts"), "");
    await symlink(join(dir, "src"), join(dir, "link"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps regular files by realpath, once, and drops directories and missing paths", async () => {
    expect(
      await existingFiles([
        join(dir, "src", "a.ts"),
        join(dir, "link", "a.ts"),
        join(dir, "src"),
        join(dir, "src", "missing.ts"),
      ]),
    ).toEqual([join(dir, "src", "a.ts")]);
  });
});
