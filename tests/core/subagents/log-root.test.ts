import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  repositoryPlace,
  resolveLogRoot,
} from "../../../src/core/subagents/log-root.ts";

const dirs: string[] = [];

/** A temp directory by its canonical path, as git would report it. */
function makeTempDir(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "log-root-")),
  );
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function layout(...names: string[]) {
  const root = makeTempDir();
  for (const name of names)
    fs.mkdirSync(path.join(root, name), { recursive: true });
  return { root, home: path.join(root, "home") };
}

describe("repositoryPlace", () => {
  it("is inside the common directory of an ordinary clone, which git never stages", () => {
    const { root, home } = layout("repo/.git");
    const repo = path.join(root, "repo");
    expect(
      repositoryPlace({
        cwd: repo,
        home,
        commonDir: path.join(repo, ".git"),
        worktrees: [repo],
      }),
    ).toBe(path.join(repo, ".git", "orca", "logs"));
  });

  it("is the same directory from every linked worktree", () => {
    const { root, home } = layout("repo/.git", "linked");
    const repo = path.join(root, "repo");
    const linked = path.join(root, "linked");
    const input = {
      home,
      commonDir: path.join(repo, ".git"),
      worktrees: [repo, linked],
    };
    expect(repositoryPlace({ cwd: linked, ...input })).toBe(
      repositoryPlace({ cwd: repo, ...input }),
    );
    expect(repositoryPlace({ cwd: linked, ...input })).toBe(
      path.join(repo, ".git", "orca", "logs"),
    );
  });

  it("is inside the bare repository of the bare layout, beside its worktrees", () => {
    const { root, home } = layout("repo/.bare", "repo/main");
    const repo = path.join(root, "repo");
    expect(
      repositoryPlace({
        cwd: path.join(repo, "main"),
        home,
        commonDir: path.join(repo, ".bare"),
        worktrees: [path.join(repo, "main")],
      }),
    ).toBe(path.join(repo, ".bare", "orca", "logs"));
  });

  it("leaves a checkout that holds its own git directory, keyed by that directory", () => {
    const { root, home } = layout("repo/gitdir", "other/gitdir");
    const repo = path.join(root, "repo");
    const resolved = repositoryPlace({
      cwd: repo,
      home,
      commonDir: path.join(repo, "gitdir"),
      worktrees: [repo],
    });
    expect(path.dirname(resolved)).toBe(path.join(home, ".orca", "logs"));
    expect(path.basename(resolved)).toMatch(/^[0-9a-f]{16}$/);
    // Whichever directory of the checkout the session starts in.
    expect(
      repositoryPlace({
        cwd: path.join(repo, "src"),
        home,
        commonDir: path.join(repo, "gitdir"),
        worktrees: [repo],
      }),
    ).toBe(resolved);
    // And another repository's logs are another directory.
    const other = path.join(root, "other");
    expect(
      repositoryPlace({
        cwd: other,
        home,
        commonDir: path.join(other, "gitdir"),
        worktrees: [other],
      }),
    ).not.toBe(resolved);
  });

  it("compares canonical paths, so a symlinked worktree path hides nothing", () => {
    const { root, home } = layout("repo/gitdir");
    const repo = path.join(root, "repo");
    const alias = path.join(root, "alias");
    fs.symlinkSync(repo, alias);
    const resolved = repositoryPlace({
      cwd: alias,
      home,
      commonDir: path.join(alias, "gitdir"),
      worktrees: [alias],
    });
    expect(resolved.startsWith(path.join(home, ".orca", "logs"))).toBe(true);
    // The git directory reached through a link from outside is inside all the same.
    const linkedGit = path.join(root, "elsewhere.git");
    fs.symlinkSync(path.join(repo, "gitdir"), linkedGit);
    expect(
      repositoryPlace({
        cwd: repo,
        home,
        commonDir: linkedGit,
        worktrees: [repo],
      }),
    ).toBe(resolved);
  });

  it("takes a git directory whose name starts with two dots for what it is: inside the checkout", () => {
    const { root, home } = layout("repo/..metadata", "repo/...");
    const repo = path.join(root, "repo");
    for (const name of ["..metadata", "..."]) {
      const resolved = repositoryPlace({
        cwd: repo,
        home,
        commonDir: path.join(repo, name),
        worktrees: [repo],
      });
      expect(path.dirname(resolved)).toBe(path.join(home, ".orca", "logs"));
    }
    // A sibling of the checkout is outside it, whatever it is called.
    fs.mkdirSync(path.join(root, "..metadata"));
    expect(
      repositoryPlace({
        cwd: repo,
        home,
        commonDir: path.join(root, "..metadata"),
        worktrees: [repo],
      }),
    ).toBe(path.join(root, "..metadata", "orca", "logs"));
  });

  it("follows a link at orca or orca/logs before deciding, and touches nothing it rejects", () => {
    for (const link of ["orca", path.join("orca", "logs")]) {
      const { root, home } = layout("repo/.git", "repo/notes");
      const repo = path.join(root, "repo");
      const target = path.join(repo, "notes");
      fs.chmodSync(target, 0o755);
      fs.mkdirSync(path.dirname(path.join(repo, ".git", link)), {
        recursive: true,
      });
      fs.symlinkSync(target, path.join(repo, ".git", link));
      const resolved = repositoryPlace({
        cwd: repo,
        home,
        commonDir: path.join(repo, ".git"),
        worktrees: [repo],
      });
      // The writer would have followed the link into the checkout.
      expect(path.dirname(resolved)).toBe(path.join(home, ".orca", "logs"));
      expect(fs.statSync(target).mode & 0o777).toBe(0o755);
      expect(fs.readdirSync(target)).toEqual([]);
      expect(fs.existsSync(home)).toBe(false);
    }
    // A link that stays outside every checkout is followed, and named by
    // where it leads.
    const { root, home } = layout("repo/.git/orca", "store");
    const repo = path.join(root, "repo");
    fs.symlinkSync(
      path.join(root, "store"),
      path.join(repo, ".git", "orca", "logs"),
    );
    expect(
      repositoryPlace({
        cwd: repo,
        home,
        commonDir: path.join(repo, ".git"),
        worktrees: [repo],
      }),
    ).toBe(path.join(root, "store"));
  });

  it("refuses when the fallback is inside a checkout too, by a path or through a link", () => {
    // The home directory is itself a checkout of the repository.
    const { root } = layout("home/cfg");
    const home = path.join(root, "home");
    expect(() =>
      repositoryPlace({
        cwd: home,
        home,
        commonDir: path.join(home, "cfg"),
        worktrees: [home],
      }),
    ).toThrow(/No place to record outside a checkout/);
    expect(fs.existsSync(path.join(home, ".orca"))).toBe(false);

    const linked = layout("repo/gitdir", "repo/notes", "home");
    const repo = path.join(linked.root, "repo");
    fs.symlinkSync(path.join(repo, "notes"), path.join(linked.home, ".orca"));
    expect(() =>
      repositoryPlace({
        cwd: repo,
        home: linked.home,
        commonDir: path.join(repo, "gitdir"),
        worktrees: [repo],
      }),
    ).toThrow(/No place to record outside a checkout/);
    expect(fs.readdirSync(path.join(repo, "notes"))).toEqual([]);
  });

  it("leaves the repository when git cannot locate one of its checkouts, to the same place from each", () => {
    // A `--separate-git-dir` checkout seen from its linked worktree: the
    // main checkout, which holds the git directory, is not listed.
    const { root, home } = layout("repo/gitdir", "linked");
    const repo = path.join(root, "repo");
    const commonDir = path.join(repo, "gitdir");
    const fromLinked = repositoryPlace({
      cwd: path.join(root, "linked"),
      home,
      commonDir,
      worktrees: [path.join(root, "linked")],
      unlocated: true,
    });
    expect(path.dirname(fromLinked)).toBe(path.join(home, ".orca", "logs"));
    expect(
      repositoryPlace({
        cwd: repo,
        home,
        commonDir,
        worktrees: [repo, path.join(root, "linked")],
        unlocated: true,
      }),
    ).toBe(fromLinked);
  });

  it("is under the home directory outside git, keyed by the starting directory", () => {
    const { root, home } = layout("a", "b");
    const a = repositoryPlace({ cwd: path.join(root, "a"), home });
    expect(path.dirname(a)).toBe(path.join(home, ".orca", "logs"));
    expect(repositoryPlace({ cwd: path.join(root, "a"), home })).toBe(a);
    expect(repositoryPlace({ cwd: path.join(root, "b"), home })).not.toBe(a);
    // Resolving creates nothing.
    expect(fs.existsSync(home)).toBe(false);
  });
});

describe("resolveLogRoot", () => {
  /**
   * A repository `name` with its common directory at `git` and its checkout
   * at `checkout` in it, and an agent directory beside it.
   */
  function repository(name = "repo", git = ".git", checkout = "") {
    const { root, home } = layout(path.join(name, git));
    const repo = path.join(root, name);
    const commonDir = path.join(repo, git);
    const agentDir = path.join(root, "agent");
    return {
      root,
      repo,
      commonDir,
      roots: path.join(agentDir, "sessions", "orca"),
      input: {
        cwd: path.join(repo, checkout),
        home,
        agentDir,
        commonDir,
        worktrees: [path.join(repo, checkout)],
      },
    };
  }
  const nameFile = (commonDir: string) =>
    path.join(commonDir, "orca", "log-root");

  it("is beside Pi's sessions under the repository's name and an id, which the common directory remembers", () => {
    const { root, repo, commonDir, roots, input } = repository();
    const resolved = resolveLogRoot(input);
    expect(path.dirname(resolved)).toBe(roots);
    expect(path.basename(resolved)).toMatch(/^repo-[0-9a-f]{6}$/);
    expect(fs.readFileSync(nameFile(commonDir), "utf8")).toBe(
      `${path.basename(resolved)}\n`,
    );
    expect(fs.statSync(nameFile(commonDir)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(nameFile(commonDir))).mode & 0o777).toBe(
      0o700,
    );
    expect(fs.readdirSync(path.join(commonDir, "orca"))).toEqual(["log-root"]);
    // The directory itself is the first recording's to make.
    expect(fs.existsSync(path.join(root, "agent"))).toBe(false);
    // Again, and from a linked worktree, it is the same.
    const linked = path.join(root, "linked");
    expect(resolveLogRoot(input)).toBe(resolved);
    expect(
      resolveLogRoot({ ...input, cwd: linked, worktrees: [repo, linked] }),
    ).toBe(resolved);
  });

  it("names a repository by the directory that holds it, as a plain directory name", () => {
    const named = (name: string, git: string) =>
      path.basename(resolveLogRoot(repository(name, git, "main").input));
    expect(named("untitled_game_2", ".bare")).toMatch(
      /^untitled_game_2-[0-9a-f]{6}$/,
    );
    expect(named("store", "foo.git")).toMatch(/^foo-[0-9a-f]{6}$/);
    expect(named("store", "plain")).toMatch(/^plain-[0-9a-f]{6}$/);
    expect(named(".my repo: 2!", ".git")).toMatch(/^my_repo__2_-[0-9a-f]{6}$/);
  });

  it("gives an awkward name a log root that the next session finds again", () => {
    for (const [name, expected] of [
      ["-project", /^project-/],
      ["--", /^repository-/],
      ["...", /^repository-/],
      [".a.b.", /^a\.b\.-/],
      ["two words", /^two_words-/],
      ["!?*", /^___-/],
      ["x".repeat(200), /^x{128}-/],
      // Cut by bytes, before the character that would not fit whole.
      [`a${"𝒳".repeat(40)}`, /^a𝒳{31}-/u],
      ["проект-二", /^проект-二-/],
    ] as const) {
      // Remembered in an ordinary clone, derived in a bare repository
      // whose checkout git cannot locate.
      const clone = repository(name);
      const first = resolveLogRoot(clone.input);
      expect(path.basename(first)).toMatch(expected);
      expect(path.basename(first)).toMatch(/-[0-9a-f]{6}$/);
      expect(resolveLogRoot(clone.input)).toBe(first);
      const bare = repository("store", `${name}.git`, "main");
      const derived = resolveLogRoot({ ...bare.input, unlocated: true });
      expect(path.basename(derived)).toMatch(expected);
      expect(path.basename(derived)).toMatch(/-[0-9a-f]{12}$/);
      expect(path.dirname(derived)).toBe(bare.roots);
      for (const made of [first, derived])
        expect(Buffer.byteLength(path.basename(made))).toBeLessThan(160);
    }
  });

  it("sees an agent directory inside a checkout whose path is spelled in another case", ({
    skip,
  }) => {
    const { repo, commonDir, input } = repository("main");
    const spelled = path.join(path.dirname(repo), "MAIN");
    // Only where the file system takes both spellings for one directory.
    skip(!fs.existsSync(spelled));
    expect(
      resolveLogRoot({ ...input, agentDir: path.join(spelled, "agent") }),
    ).toBe(path.join(commonDir, "orca", "logs"));
    // And a repository reached by another spelling is the one it is.
    expect(
      repositoryPlace({
        ...input,
        cwd: spelled,
        commonDir: path.join(spelled, ".git"),
        worktrees: [spelled],
      }),
    ).toBe(repositoryPlace(input));
  });

  it("keeps its log root when the repository is moved, renamed or converted", () => {
    const { root, repo, commonDir, input } = repository();
    const resolved = resolveLogRoot(input);
    const moved = path.join(root, "elsewhere");
    fs.renameSync(repo, moved);
    fs.renameSync(path.join(moved, ".git"), path.join(moved, ".bare"));
    expect(commonDir).not.toBe(path.join(moved, ".bare"));
    expect(
      resolveLogRoot({
        ...input,
        cwd: path.join(moved, "main"),
        commonDir: path.join(moved, ".bare"),
        worktrees: [path.join(moved, "main")],
      }),
    ).toBe(resolved);
  });

  it("takes only a plain directory name from the file, and leaves what is none", () => {
    const { commonDir, roots, input } = repository();
    const file = nameFile(commonDir);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "given-1\n");
    expect(resolveLogRoot(input)).toBe(path.join(roots, "given-1"));
    let derived: string | undefined;
    for (const content of [
      "../../elsewhere\n",
      "a/b\n",
      "a\\b\n",
      "..\n",
      ".hidden\n",
      "\n",
      "one\ntwo\n",
      "dot.\n",
      "x".repeat(2000),
      // Few characters, and more bytes than a file's name may have.
      `${"二".repeat(100)}\n`,
    ]) {
      fs.writeFileSync(file, content);
      const resolved = resolveLogRoot(input);
      expect(path.dirname(resolved)).toBe(roots);
      // By where the repository is, then, the same each time.
      expect(path.basename(resolved)).toMatch(/^repo-[0-9a-f]{12}$/);
      expect(resolved).toBe(derived ?? resolved);
      derived = resolved;
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
    // Nor is a directory one.
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(resolveLogRoot(input)).toBe(derived);
  });

  it("writes no name where a checkout could stage it, or git cannot locate every checkout", () => {
    const inside = repository("repo", "gitdir");
    const resolved = resolveLogRoot(inside.input);
    expect(path.dirname(resolved)).toBe(inside.roots);
    expect(path.basename(resolved)).toMatch(/^gitdir-[0-9a-f]{12}$/);
    expect(resolveLogRoot(inside.input)).toBe(resolved);
    expect(fs.readdirSync(inside.commonDir)).toEqual([]);
    // A link at `orca` leads into the checkout as well.
    const linked = repository();
    fs.mkdirSync(path.join(linked.repo, "notes"));
    fs.symlinkSync(
      path.join(linked.repo, "notes"),
      path.join(linked.commonDir, "orca"),
    );
    expect(path.basename(resolveLogRoot(linked.input))).toMatch(
      /^repo-[0-9a-f]{12}$/,
    );
    expect(fs.readdirSync(path.join(linked.repo, "notes"))).toEqual([]);

    const apart = repository("apart", "store.git", "main");
    const unlocated = resolveLogRoot({ ...apart.input, unlocated: true });
    expect(path.basename(unlocated)).toMatch(/^store-[0-9a-f]{12}$/);
    expect(fs.readdirSync(apart.commonDir)).toEqual([]);
    // A common directory that is not there is given nothing either.
    const gone = path.join(apart.root, "gone", ".git");
    expect(
      path.basename(resolveLogRoot({ ...apart.input, commonDir: gone })),
    ).toMatch(/^gone-[0-9a-f]{12}$/);
    expect(fs.existsSync(path.dirname(gone))).toBe(false);
  });

  it("is named by the starting directory outside git, and creates nothing", () => {
    const { root, home } = layout("a", "b");
    const agentDir = path.join(root, "agent");
    const at = (name: string) =>
      resolveLogRoot({ cwd: path.join(root, name), home, agentDir });
    expect(path.dirname(at("a"))).toBe(path.join(agentDir, "sessions", "orca"));
    expect(path.basename(at("a"))).toMatch(/^a-[0-9a-f]{12}$/);
    expect(at("a")).toBe(at("a"));
    expect(at("b")).not.toBe(at("a"));
    expect(fs.readdirSync(root).sort()).toEqual(["a", "b"]);
    expect(fs.readdirSync(path.join(root, "a"))).toEqual([]);
  });

  it("leaves an agent directory that is inside a checkout for the repository's own place", () => {
    const { repo, commonDir, input } = repository();
    const own = path.join(commonDir, "orca", "logs");
    expect(resolveLogRoot({ ...input, agentDir: path.join(repo, "pi") })).toBe(
      own,
    );
    expect(fs.existsSync(path.join(repo, "pi"))).toBe(false);
    // Through a link too: the writer would follow it.
    fs.mkdirSync(path.join(input.agentDir, "sessions"), { recursive: true });
    fs.mkdirSync(path.join(repo, "notes"));
    fs.symlinkSync(
      path.join(repo, "notes"),
      path.join(input.agentDir, "sessions", "orca"),
    );
    expect(resolveLogRoot(input)).toBe(own);
    expect(fs.readdirSync(path.join(repo, "notes"))).toEqual([]);
  });

  it("takes a log root that is the top of a checkout itself for inside it", () => {
    const { repo, commonDir, roots, input } = repository();
    const name = path.basename(resolveLogRoot(input));
    fs.mkdirSync(roots, { recursive: true });
    fs.symlinkSync(repo, path.join(roots, name));
    expect(resolveLogRoot(input)).toBe(path.join(commonDir, "orca", "logs"));
    // And so the repository's own place, led to a checkout the same way.
    const linked = path.join(path.dirname(repo), "linked");
    fs.mkdirSync(linked);
    fs.symlinkSync(linked, path.join(commonDir, "orca", "logs"));
    const own = repositoryPlace({ ...input, worktrees: [repo, linked] });
    expect(path.dirname(own)).toBe(path.join(input.home, ".orca", "logs"));
  });

  it("refuses when the repository's own place is inside a checkout too", () => {
    const { root } = layout("home/cfg");
    const home = path.join(root, "home");
    expect(() =>
      resolveLogRoot({
        cwd: home,
        home,
        agentDir: path.join(home, ".pi", "agent"),
        commonDir: path.join(home, "cfg"),
        worktrees: [home],
      }),
    ).toThrow(/No place to record outside a checkout/);
    expect(fs.readdirSync(home)).toEqual(["cfg"]);
    expect(fs.readdirSync(path.join(home, "cfg"))).toEqual([]);
  });
});
