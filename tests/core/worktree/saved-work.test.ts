import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Exec } from "../../../src/core/execution/api.ts";
import {
  moveWork,
  saveWork,
  workOnto,
} from "../../../src/core/worktree/api.ts";
import { type BareRepo, createBareRepo, exec, git } from "./fixture.ts";

const REF = "refs/orca/key/P1";
let repo: BareRepo;
let cwd: string;
let base: string;

const at = (name: string) => path.join(cwd, name);
const write = (name: string, content: string) => {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), content);
};
/** Everything in the checkout, ignored files too: mode and content by path. */
const files = () =>
  Object.fromEntries(
    fs
      .readdirSync(cwd, { recursive: true, withFileTypes: true })
      .filter((e) => !e.isDirectory() && e.name !== ".git")
      .map((e) => path.join(e.parentPath, e.name))
      .map((file) => {
        const stat = fs.lstatSync(file);
        return [
          path.relative(cwd, file),
          stat.isSymbolicLink()
            ? `-> ${fs.readlinkSync(file)}`
            : `${stat.mode & 0o100 ? "x" : "-"} ${fs.readFileSync(file, "utf8")}`,
        ];
      })
      .sort(),
  );
const status = () => git(cwd, "status", "--porcelain", "--untracked-files=all");
const save = (over: Exec = exec) =>
  saveWork(over, cwd, { base, ref: REF, message: "P1 set aside" });
/** `exec` that fails, or does `instead` first, at the `n`-th command `match` picks. */
const cutAt = (
  match: (line: string) => boolean,
  instead: () => void = () => {
    throw new Error("cut off");
  },
): Exec => {
  let met = false;
  return {
    exec: async (command, args, options) => {
      if (!met && match(args.join(" "))) {
        met = true;
        instead();
      }
      return exec.exec(command, args, options);
    },
  };
};

beforeEach(() => {
  repo = createBareRepo();
  cwd = repo.feature;
  write(".gitignore", "*.log\n");
  write("changed.txt", "one\n");
  write("removed.txt", "gone soon\n");
  write("run.sh", "echo\n");
  write("folder/in.txt", "in a folder\n");
  write("file", "a file\n");
  write("untracked-later.txt", "still here\n");
  fs.symlinkSync("changed.txt", at("link"));
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "base");
  base = git(cwd, "rev-parse", "HEAD");
});
afterEach(() => repo.cleanup());

/** A bit of everything a phase may leave, part of it staged. */
const work = () => {
  write("changed.txt", "two\n");
  git(cwd, "add", "changed.txt");
  write("changed.txt", "three\n");
  fs.rmSync(at("removed.txt"));
  fs.chmodSync(at("run.sh"), 0o755);
  write("new dir/né w.txt", "new\n");
  fs.rmSync(at("link"));
  fs.symlinkSync("run.sh", at("link"));
  fs.rmSync(at("folder"), { recursive: true });
  write("folder", "a file now\n");
  fs.rmSync(at("file"));
  write("file/deep.txt", "a folder now\n");
  // Out of git's hands by what the phase itself did.
  write(".gitignore", "*.log\nuntracked-later.txt\n");
  git(cwd, "rm", "-q", "--cached", "untracked-later.txt");
  write("untracked-later.txt", "edited\n");
  write("debug.log", "ignored\n");
};

describe("work that is kept", () => {
  it("is all there on the ref, and nothing in the checkout, its index or its branch changed", async () => {
    work();
    const before = [files(), status(), git(cwd, "ls-files", "--stage")];
    const saved = await save();
    expect([files(), status(), git(cwd, "ls-files", "--stage")]).toEqual(
      before,
    );
    expect(git(cwd, "rev-parse", "HEAD")).toBe(base);
    expect(git(cwd, "stash", "list")).toBe("");
    expect(saved).toEqual({
      ref: REF,
      commit: git(cwd, "rev-parse", REF),
      staged: git(cwd, "rev-parse", `${REF}-staged`),
    });
    expect(git(cwd, "rev-parse", `${REF}^@`)).toBe(base);
    // Read back from git alone, it is what was there but for what git ignores.
    const other = path.join(repo.root, "other");
    git(cwd, "worktree", "add", "-q", "--detach", other, REF);
    const held = files();
    delete held["debug.log"];
    cwd = other;
    expect(files()).toEqual(held);
  });

  it("goes back into the clean checkout as it was, without the ignored files being touched", async () => {
    const clean = files();
    work();
    const worked = files();
    const { commit, staged } = (await save()) ?? { commit: "" };
    await moveWork(exec, cwd, commit, base, staged);
    expect(files()).toEqual({ ...clean, "debug.log": "- ignored\n" });
    expect(status()).toBe("");
    expect(git(cwd, "symbolic-ref", "--short", "HEAD")).toBe("feature/x");
    await moveWork(exec, cwd, base, commit);
    expect(files()).toEqual(worked);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(base);
  });

  it("is seen where the checkout's index hides it", async () => {
    git(cwd, "update-index", "--assume-unchanged", "changed.txt");
    git(cwd, "update-index", "--skip-worktree", "run.sh");
    write("changed.txt", "hidden\n");
    write("run.sh", "hidden too\n");
    await save();
    expect(git(cwd, "show", `${REF}:changed.txt`)).toBe("hidden");
    expect(git(cwd, "show", `${REF}:run.sh`)).toBe("hidden too");
  });

  it("is none where nothing changed", async () => {
    write("debug.log", "ignored\n");
    expect(await save()).toBeUndefined();
    expect(git(cwd, "for-each-ref", "refs/orca")).toBe("");
  });

  it("never replaces other work, and is found again after a crash", async () => {
    write("changed.txt", "first\n");
    const first = await save();
    expect(await save()).toEqual(first);
    write("changed.txt", "second\n");
    const second = await save();
    expect(second?.ref).toBe(`${REF}-2`);
    expect(await save()).toEqual(second);
    expect(git(cwd, "show", `${REF}:changed.txt`)).toBe("first");
    expect(git(cwd, "show", `${REF}-2:changed.txt`)).toBe("second");
  });

  it("has what was only staged on a ref beside it, and none where that is in the work or its base", async () => {
    write("changed.txt", "staged\n");
    write("only-staged.txt", "staged\n");
    git(cwd, "add", "-A");
    write("changed.txt", "two\n");
    fs.rmSync(at("only-staged.txt"));
    const saved = await save();
    const staged = git(cwd, "rev-parse", `${REF}-staged`);
    expect(saved).toEqual({
      ref: REF,
      commit: git(cwd, "rev-parse", REF),
      staged,
    });
    expect(git(cwd, "show", `${staged}:changed.txt`)).toBe("staged");
    expect(git(cwd, "show", `${staged}:only-staged.txt`)).toBe("staged");
    expect(git(cwd, "show", "--format=", "--name-only", REF)).toBe(
      "changed.txt",
    );
    expect(await save()).toEqual(saved);
    // Without it nobody may replace the index.
    const { commit } = saved ?? { commit: "" };
    await expect(moveWork(exec, cwd, commit, base)).rejects.toThrow(
      "Staged since by something else: changed.txt, only-staged.txt",
    );
    await moveWork(exec, cwd, commit, base, staged);
    expect(status()).toBe("");

    // All of it only staged, over a checkout that is its base's again.
    write("changed.txt", "staged later\n");
    git(cwd, "add", "-A");
    write("changed.txt", "one\n");
    const second = await save();
    expect(second?.ref).toBe(`${REF}-2`);
    expect(git(cwd, "show", `${second?.staged}:changed.txt`)).toBe(
      "staged later",
    );
    git(cwd, "reset", "-q", "--hard");
    write("changed.txt", "three\n");
    git(cwd, "add", "-A");
    expect((await save())?.staged).toBeUndefined();
  });

  it("is refused where git would not hold all of it, or it changes meanwhile", async () => {
    write("changed.txt", "two\n");
    await expect(
      save(
        cutAt(
          (line) => line.includes("update-ref"),
          () => write("changed.txt", "three\n"),
        ),
      ),
    ).rejects.toThrow("changed while they were saved");
    expect(fs.readFileSync(at("changed.txt"), "utf8")).toBe("three\n");
    fs.mkdirSync(at("nested"));
    git(at("nested"), "init", "-q");
    write("nested/a.txt", "a\n");
    git(at("nested"), "add", "-A");
    git(at("nested"), "commit", "-q", "-m", "a");
    await expect(save()).rejects.toThrow("nested: a repository of its own");
  });
});

describe("moving the checkout between two trees", () => {
  it.each(["read-tree -m -u", "update-index -q", "diff --name-only"])(
    "goes on after it was cut off at %s",
    async (command) => {
      const clean = files();
      work();
      const { commit, staged } = (await save()) ?? { commit: "" };
      await expect(
        moveWork(
          cutAt((line) => line.includes(command)),
          cwd,
          commit,
          base,
          staged,
        ),
      ).rejects.toThrow("cut off");
      await moveWork(exec, cwd, commit, base, staged);
      expect(files()).toEqual({ ...clean, "debug.log": "- ignored\n" });
      expect(status()).toBe("");
      // Once more is nothing.
      await moveWork(exec, cwd, commit, base, staged);
      expect(status()).toBe("");
    },
  );

  it("goes on from files of which some are back already", async () => {
    const clean = files();
    work();
    const { commit, staged } = (await save()) ?? { commit: "" };
    write("changed.txt", "one\n");
    fs.rmSync(at("folder"));
    fs.rmSync(at("file"), { recursive: true });
    write("removed.txt", "gone soon\n");
    await moveWork(exec, cwd, commit, base, staged);
    expect(files()).toEqual({ ...clean, "debug.log": "- ignored\n" });
  });

  it("changes nothing where something was edited since, and leaves what is in neither tree", async () => {
    work();
    const { commit, staged } = (await save()) ?? { commit: "" };
    write("mine.txt", "mine\n");
    write("changed.txt", "edited by hand\n");
    const before = files();
    await expect(moveWork(exec, cwd, commit, base, staged)).rejects.toThrow(
      "Changed since by something else: changed.txt",
    );
    expect(files()).toEqual(before);
    write("changed.txt", "three\n");
    await moveWork(exec, cwd, commit, base, staged);
    expect(fs.readFileSync(at("mine.txt"), "utf8")).toBe("mine\n");
    expect(status()).toBe("?? mine.txt");
  });

  it("changes nothing where something was staged since", async () => {
    work();
    const saved = await save();
    const { commit, staged } = saved ?? { commit: "" };
    write("later.txt", "staged since\n");
    git(cwd, "add", "later.txt");
    fs.rmSync(at("later.txt"));
    const before = [files(), git(cwd, "ls-files", "--stage")];
    await expect(moveWork(exec, cwd, commit, base, staged)).rejects.toThrow(
      "Staged since by something else: later.txt",
    );
    expect([files(), git(cwd, "ls-files", "--stage")]).toEqual(before);
    git(cwd, "rm", "-q", "--cached", "later.txt");
    await moveWork(exec, cwd, commit, base, staged);
    expect(status()).toBe("");
  });

  it("changes nothing where ignored files are in the way of what comes back", async () => {
    // Git itself would remove both without a word.
    fs.rmSync(at("file"));
    write("file/z.log", "ignored\n");
    fs.rmSync(at("removed.txt"));
    write(".gitignore", "*.log\nremoved.txt\n");
    const { commit, staged } = (await save()) ?? { commit: "" };
    const before = files();
    await expect(moveWork(exec, cwd, commit, base, staged)).rejects.toThrow(
      "Files that git ignores are in the way: file/z.log",
    );
    expect(files()).toEqual(before);
  });
});

describe("work on another commit", () => {
  const onto = async () => {
    const { commit } = (await save()) ?? { commit: "" };
    git(cwd, "checkout", "-q", "-f", base);
    return (name: string, content: string) => {
      write(name, content);
      git(cwd, "add", "-A");
      git(cwd, "commit", "-q", "-m", "since");
      return workOnto(exec, cwd, {
        ...{ base, work: commit },
        onto: git(cwd, "rev-parse", "HEAD"),
      });
    };
  };
  it("is itself on its own base, and joined with what came since", async () => {
    write("changed.txt", "two\n");
    const { commit } = (await save()) ?? { commit: "" };
    expect(await workOnto(exec, cwd, { base, work: commit, onto: base })).toBe(
      git(cwd, "rev-parse", `${commit}^{tree}`),
    );
    const tree = await (await onto())("other.txt", "since\n");
    expect(git(cwd, "show", `${tree}:changed.txt`)).toBe("two");
    expect(git(cwd, "show", `${tree}:other.txt`)).toBe("since");
  });
  it("is none where the two conflict, or have the same change", async () => {
    write("changed.txt", "two\n");
    const since = await onto();
    expect(await since("changed.txt", "else\n")).toBeUndefined();
    expect(await since("changed.txt", "two\n")).toBeUndefined();
  });
});
