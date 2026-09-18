import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { locateRepo, readSnapshot } from "../../../src/core/worktree/git.ts";
import {
  type CheckoutReport,
  cleanupConversion,
  cloneBare,
  cloneTarget,
  convertToBare,
  inspectCheckout,
  leftovers,
  repositoryNameFromUrl,
} from "../../../src/core/worktree/init.ts";
import {
  type ConventionalRepo,
  commitFile,
  createBareRepo,
  createConventionalRepo,
  exec,
  git,
} from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function plain(branch?: string): ConventionalRepo {
  const repo = createConventionalRepo(branch);
  cleanups.push(repo.cleanup);
  return repo;
}

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function reportFor(root: string): Promise<CheckoutReport> {
  const inspection = await inspectCheckout(exec, root);
  if (inspection.kind !== "checkout") {
    throw new Error(`expected a checkout, got ${JSON.stringify(inspection)}`);
  }
  return inspection.report;
}

async function refusal(cwd: string): Promise<string> {
  const inspection = await inspectCheckout(exec, cwd);
  if (inspection.kind !== "refused") {
    throw new Error(`expected a refusal, got ${JSON.stringify(inspection)}`);
  }
  return inspection.reason;
}

describe("inspectCheckout", () => {
  it("reports a conventional checkout with its untracked entries, .orca excluded", async () => {
    const repo = plain();
    fs.mkdirSync(path.join(repo.root, ".orca", "pi"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".orca", "pi", "x.json"), "{}\n");
    const report = await reportFor(repo.root);
    expect(report).toEqual({
      root: repo.root,
      branch: "main",
      slug: "main",
      gitDir: path.join(repo.root, ".git"),
      untracked: repo.untracked,
      tracked: [".gitignore", "README.md", "src"],
    });
  });

  it("finds no repository outside git", async () => {
    expect(await inspectCheckout(exec, tempDir("orca-nogit-"))).toEqual({
      kind: "none",
    });
  });

  it("refuses the bare layout itself", async () => {
    const bare = createBareRepo();
    cleanups.push(bare.cleanup);
    expect(await refusal(bare.root)).toBe(
      "already a bare-repository worktree layout",
    );
    expect(await refusal(bare.main)).toBe(
      "already a bare-repository worktree layout",
    );
  });

  it("refuses a subdirectory of the checkout", async () => {
    const repo = plain();
    expect(await refusal(path.join(repo.root, "src"))).toContain(
      "not the checkout's top level",
    );
  });

  it("refuses a detached HEAD", async () => {
    const repo = plain();
    git(repo.root, "checkout", "-q", "--detach");
    expect(await refusal(repo.root)).toContain("detached");
  });

  it("refuses staged and unstaged changes but not untracked files", async () => {
    const repo = plain();
    fs.appendFileSync(path.join(repo.root, "README.md"), "more\n");
    expect(await refusal(repo.root)).toContain("staged or unstaged changes");
    git(repo.root, "add", "README.md");
    expect(await refusal(repo.root)).toContain("staged or unstaged changes");
  });

  it("refuses other registered worktrees, from either side", async () => {
    const repo = plain();
    const linked = `${repo.root}-linked`;
    git(repo.root, "worktree", "add", "-q", linked, "-b", "other");
    cleanups.push(() => fs.rmSync(linked, { recursive: true, force: true }));
    expect(await refusal(repo.root)).toContain(
      "other worktrees are registered",
    );
    expect(await refusal(linked)).toContain("not a .git directory");
  });

  it("refuses submodules", async () => {
    const repo = plain();
    commitFile(repo.root, ".gitmodules", "");
    expect(await refusal(repo.root)).toContain("submodules");
  });
});

describe("convertToBare", () => {
  it("produces the layout, moves untracked entries, and sets the default", async () => {
    const repo = plain();
    const report = await reportFor(repo.root);
    const result = await convertToBare(exec, report);
    const worktree = path.join(repo.root, "main");
    expect(result).toEqual({
      root: repo.root,
      commonDir: path.join(repo.root, ".bare"),
      worktree,
      slug: "main",
      branch: "main",
      moved: 3,
      clean: true,
      missing: [],
    });

    expect(fs.readFileSync(path.join(repo.root, ".git"), "utf8")).toBe(
      "gitdir: ./.bare\n",
    );
    expect(await locateRepo(exec, repo.root)).toEqual({
      kind: "root",
      commonDir: result.commonDir,
      root: repo.root,
    });
    const snapshot = await readSnapshot(exec, worktree);
    expect(snapshot?.default).toBe(worktree);
    expect(snapshot?.entries.map((entry) => entry.name)).toEqual(["main"]);

    for (const entry of repo.untracked) {
      expect(fs.existsSync(path.join(worktree, entry)), entry).toBe(true);
      expect(fs.existsSync(path.join(repo.root, entry)), entry).toBe(false);
    }
    expect(fs.readFileSync(path.join(worktree, "README.md"), "utf8")).toBe(
      "# plain\n",
    );
    expect(git(worktree, "status", "--porcelain", "--ignored")).toBe(
      "?? notes.txt\n?? scratch/\n!! debug.log",
    );
  });

  it("converts a namespaced branch to its slug", async () => {
    const repo = plain("release/2026");
    const result = await convertToBare(exec, await reportFor(repo.root));
    expect(result.slug).toBe("release-2026");
    expect(result.worktree).toBe(path.join(repo.root, "release-2026"));
    expect(git(result.worktree, "branch", "--show-current")).toBe(
      "release/2026",
    );
    expect(
      git(
        result.commonDir,
        "config",
        "--file",
        path.join(result.commonDir, "config"),
        "orca.defaultWorktree",
      ),
    ).toBe("release-2026");
  });

  it("names the reversal when a step fails", async () => {
    const repo = plain();
    const report = await reportFor(repo.root);
    // A directory at the target is refused before anything moves.
    fs.mkdirSync(path.join(repo.root, "main"));
    await expect(convertToBare(exec, report)).rejects.toThrow(/already exists/);
    expect(fs.existsSync(report.gitDir)).toBe(true);
    // A dangling symlink passes the pre-check (existsSync follows it) and
    // makes `git worktree add` fail once `.git` has already moved.
    fs.rmdirSync(path.join(repo.root, "main"));
    fs.symlinkSync("/nonexistent", path.join(repo.root, "main"));
    const error = await convertToBare(exec, report).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/git worktree add main main failed/);
    expect(String(error)).toContain("rm .git");
    expect(String(error)).toContain("git config core.bare false");
    expect(String(error)).toContain("mv .bare .git");
  });
});

describe("leftovers and cleanupConversion", () => {
  it("classifies the old checkout as deletable and a stray entry as refused", async () => {
    const repo = plain();
    const report = await reportFor(repo.root);
    await convertToBare(exec, report);
    expect(leftovers(report)).toEqual({
      deletable: [".gitignore", "README.md", "scratch", "src"],
      refused: [],
    });
    fs.writeFileSync(path.join(repo.root, "stray.txt"), "");
    expect(leftovers(report).refused).toEqual(["stray.txt"]);
    expect(() => cleanupConversion(report)).toThrow(/stray\.txt/);
    expect(fs.existsSync(path.join(repo.root, "README.md"))).toBe(true);
  });

  it("deletes the deletable entries and leaves the layout and .orca", async () => {
    const repo = plain();
    fs.mkdirSync(path.join(repo.root, ".orca"));
    fs.writeFileSync(path.join(repo.root, ".orca", "keep"), "");
    const report = await reportFor(repo.root);
    await convertToBare(exec, report);
    expect(cleanupConversion(report)).toEqual([
      ".gitignore",
      "README.md",
      "scratch",
      "src",
    ]);
    expect(fs.readdirSync(repo.root).sort()).toEqual([
      ".bare",
      ".git",
      ".orca",
      "main",
    ]);
    expect(fs.existsSync(path.join(repo.root, ".orca", "keep"))).toBe(true);
    expect(git(path.join(repo.root, "main"), "status", "--porcelain")).toBe(
      "?? notes.txt\n?? scratch/",
    );
  });
});

describe("cloneBare", () => {
  it("derives the target from the url", () => {
    expect(repositoryNameFromUrl("git@github.com:org/repo.git")).toBe("repo");
    expect(repositoryNameFromUrl("https://example.com/org/repo")).toBe("repo");
    expect(repositoryNameFromUrl("/tmp/x/repo.git/")).toBe("repo");
    expect(() => repositoryNameFromUrl("/")).toThrow(/repository name/);
    expect(cloneTarget("/w", "https://example.com/org/repo.git")).toBe(
      "/w/repo",
    );
    expect(cloneTarget("/w", "https://example.com/org/repo.git", "here")).toBe(
      "/w/here",
    );
  });

  it("clones a bare fixture into the layout with a default worktree", async () => {
    const source = createBareRepo();
    cleanups.push(source.cleanup);
    const parent = tempDir("orca-clone-");
    const root = cloneTarget(parent, `${source.commonDir}/`, "cloned");
    const result = await cloneBare(exec, source.commonDir, root);
    expect(result).toEqual({
      root,
      commonDir: path.join(root, ".bare"),
      worktree: path.join(root, "main"),
      slug: "main",
      branch: "main",
    });
    const snapshot = await readSnapshot(exec, result.worktree);
    expect(snapshot?.default).toBe(result.worktree);
    expect(snapshot?.root).toBe(root);
    expect(fs.existsSync(path.join(result.worktree, "README.md"))).toBe(true);
    expect(
      git(result.commonDir, "config", "--get", "remote.origin.fetch"),
    ).toBe("+refs/heads/*:refs/remotes/origin/*");
    expect(git(result.commonDir, "branch", "-r")).toContain("origin/feature/x");
    await expect(cloneBare(exec, source.commonDir, root)).rejects.toThrow(
      /already exists/,
    );
  });

  it("names the reversal when the clone fails", async () => {
    const parent = tempDir("orca-clone-");
    const root = path.join(parent, "nope");
    const error = await cloneBare(
      exec,
      path.join(parent, "missing"),
      root,
    ).catch((e: Error) => e);
    expect(String(error)).toMatch(/git clone --bare .* failed/);
    expect(String(error)).toContain(`rm -rf ${root}`);
  });
});
