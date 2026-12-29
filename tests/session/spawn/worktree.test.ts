import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginQuit, quitOver } from "../../../src/core/execution/api.ts";
import {
  checkedOut,
  HalfMade,
  makeScratch,
  placeFor,
  settleScratch,
} from "../../../src/session/spawn/worktree.ts";
import {
  type BareRepo,
  createBareRepo,
  createConventionalRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";

let repo: BareRepo;
beforeEach(() => {
  repo = createBareRepo();
  const main = path.join(repo.root, "main");
  fs.writeFileSync(path.join(main, ".gitignore"), "ignored/\n*.log\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "ignore");
});
afterEach(() => repo.cleanup());

const main = () => path.join(repo.root, "main");
const make = async (signal = new AbortController().signal) =>
  makeScratch(
    await placeFor(exec, main(), path.join(repo.root, "never")),
    "agent-abc123",
    signal,
  );
const registered = () => git(main(), "worktree", "list");

it("is made beside the other worktrees, at the session's commit and without what is uncommitted there, and goes when nothing is left in it", async () => {
  fs.writeFileSync(path.join(main(), "mine.txt"), "uncommitted");
  const scratch = await make();
  expect(path.dirname(scratch.path)).toBe(fs.realpathSync(repo.root));
  expect(path.basename(scratch.path)).toContain("agent-abc123");
  expect(git(scratch.path, "rev-parse", "HEAD").trim()).toBe(
    git(main(), "rev-parse", "HEAD").trim(),
  );
  expect(fs.existsSync(path.join(scratch.path, "mine.txt"))).toBe(false);
  expect(await settleScratch(scratch)).toBeUndefined();
  expect(fs.existsSync(scratch.path)).toBe(false);
  expect(registered()).not.toContain("agent-abc123");
  expect(fs.readFileSync(path.join(main(), "mine.txt"), "utf8")).toBe(
    "uncommitted",
  );
});

it.each([
  [
    "a new file",
    "it holds files that were written, changed or removed there (new.txt)",
    (at: string) => fs.writeFileSync(path.join(at, "new.txt"), "x"),
  ],
  [
    "a changed file",
    "it holds files that were written, changed or removed there (.gitignore)",
    (at: string) => fs.appendFileSync(path.join(at, ".gitignore"), "x\n"),
  ],
  [
    "a commit",
    "it holds commits",
    (at: string) => git(at, "commit", "-qm", "x", "--allow-empty"),
  ],
  [
    "files git ignores",
    "it holds files that were written, changed or removed there (a.log, b.log, c.log and 1 more)",
    (at: string) => {
      for (const name of ["a", "b", "c", "d"])
        fs.writeFileSync(path.join(at, `${name}.log`), "x");
    },
  ],
  [
    "other words of the same length and time in a file the setup had made, which git ignores",
    "it holds files that were written, changed or removed there (setup.log)",
    (at: string) => {
      const file = path.join(at, "setup.log");
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(file, "agent's");
      fs.utimesSync(file, atime, mtime);
    },
  ],
  [
    "a file less that the setup had made",
    "it holds files that were written, changed or removed there (setup.log)",
    (at: string) => fs.rmSync(path.join(at, "setup.log")),
  ],
  [
    "a repository of its own in a directory git ignores",
    /^it holds files that were .*\(ignored\/theirs\/\.git/,
    (at: string) => {
      const inside = path.join(at, "ignored", "theirs");
      fs.mkdirSync(inside, { recursive: true });
      git(inside, "init", "-q");
    },
  ],
])("is kept when the agent left %s, and says so", async (_what, why, leave) => {
  provisioned();
  const scratch = await make();
  leave(scratch.path);
  expect(await settleScratch(scratch)).toEqual(
    typeof why === "string" ? why : expect.stringMatching(why),
  );
  expect(fs.existsSync(scratch.path)).toBe(true);
});

/** Has the setup of the repository leave a file that git ignores, while `also` happens. */
function provisioned(also = "") {
  const setup = path.join(repo.root, ".orca", "setup");
  fs.mkdirSync(path.dirname(setup), { recursive: true });
  fs.writeFileSync(
    setup,
    `#!/usr/bin/env bash\nprintf "%s" "setup's" > setup.log\n${also}\n`,
  );
  fs.chmodSync(setup, 0o755);
}

it("goes when all that is in it was there before the agent began, also what git ignores", async () => {
  provisioned();
  const scratch = await make();
  expect(fs.existsSync(path.join(scratch.path, "setup.log"))).toBe(true);
  expect(await settleScratch(scratch)).toBeUndefined();
  expect(fs.existsSync(scratch.path)).toBe(false);
});

it("is kept for what only git knows of, staged or put there while the setup ran", async () => {
  const staged = await make();
  // In the index alone: no file of it is in the worktree.
  fs.writeFileSync(path.join(repo.root, "patch"), "a draft");
  const blob = git(
    staged.path,
    "hash-object",
    "-w",
    path.join(repo.root, "patch"),
  ).trim();
  git(
    staged.path,
    ...["update-index", "--add", "--cacheinfo", `100644,${blob},draft`],
  );
  expect(await settleScratch(staged)).toBe(
    "it holds changes that git has not committed (draft)",
  );
  expect(git(staged.path, "show", ":draft")).toBe("a draft");
  git(staged.path, "reset", "-q");
  expect(await settleScratch(staged)).toBeUndefined();
  provisioned("echo theirs > draft.md");
  const beside = await make();
  expect(await settleScratch(beside)).toBe(
    "it holds changes that git has not committed (draft.md)",
  );
  expect(fs.existsSync(path.join(beside.path, "draft.md"))).toBe(true);
});

it("says what is checked out there now", async () => {
  const scratch = await make();
  const head = () => git(scratch.path, "rev-parse", "HEAD").slice(0, 10);
  expect(await checkedOut(scratch)).toBe(
    `at commit ${head()} and on no branch`,
  );
  git(scratch.path, "switch", "-qc", "demo/one");
  git(scratch.path, "commit", "-qm", "x", "--allow-empty");
  expect(head()).not.toBe(scratch.commit.slice(0, 10));
  expect(await checkedOut(scratch)).toBe(
    `at commit ${head()} and on branch demo/one`,
  );
});

it("is kept when what it began with could not be read", async () => {
  const scratch = await make();
  expect(await settleScratch({ ...scratch, files: undefined })).toMatch(
    /could not be compared/,
  );
  expect(fs.existsSync(scratch.path)).toBe(true);
});

it("ends the checkout when it is stopped, and keeps what that had written", async () => {
  const hook = path.join(
    git(main(), "rev-parse", "--path-format=absolute", "--git-common-dir"),
    "hooks",
    "post-checkout",
  );
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\necho x > theirs.txt\nsleep 30\n");
  fs.chmodSync(hook, 0o755);
  const stop = new AbortController();
  const began = Date.now();
  const making = make(stop.signal).catch((error: unknown) => error);
  const at = await vi.waitFor(() => {
    const name = fs
      .readdirSync(repo.root)
      .find((one) => one.includes("agent-abc123"));
    if (!name || !fs.existsSync(path.join(repo.root, name, "theirs.txt")))
      throw new Error("not yet");
    return path.join(fs.realpathSync(repo.root), name);
  });
  stop.abort();
  const error = await making;
  expect(Date.now() - began).toBeLessThan(15_000);
  expect(error).toBeInstanceOf(HalfMade);
  expect((error as HalfMade).path).toBe(at);
  expect(fs.existsSync(path.join(at, "theirs.txt"))).toBe(true);
}, 40_000);

it("is kept unseen when the process quits, and when git cannot say what is in it", async () => {
  const scratch = await make();
  beginQuit();
  try {
    expect(await settleScratch(scratch)).toMatch(/not looked at/);
  } finally {
    quitOver();
  }
  expect(fs.existsSync(scratch.path)).toBe(true);
  fs.rmSync(path.join(scratch.path, ".git"));
  // Whether git says so, or the files do.
  expect(await settleScratch(scratch)).toBeTruthy();
  expect(fs.existsSync(scratch.path)).toBe(true);
});

it("leaves nothing behind when it is stopped while it is made", async () => {
  await expect(make(AbortSignal.abort())).rejects.toThrow();
  expect(registered()).not.toContain("agent-abc123");
  expect(fs.readdirSync(repo.root).join()).not.toContain("agent-abc123");
});

it("takes no directory that is there already", async () => {
  const scratch = await make();
  fs.writeFileSync(path.join(scratch.path, "theirs.txt"), "x");
  await expect(make()).rejects.toThrow(/EEXIST/);
  expect(fs.existsSync(path.join(scratch.path, "theirs.txt"))).toBe(true);
});

it("goes elsewhere in an ordinary checkout, whose neighbours are not Orca's", async () => {
  const ordinary = createConventionalRepo();
  try {
    const elsewhere = path.join(ordinary.root, ".git", "x");
    const place = await placeFor(exec, ordinary.root, elsewhere);
    expect(place).toMatchObject({ beside: elsewhere });
    expect(place).not.toHaveProperty("root");
    const scratch = await makeScratch(
      place,
      "agent-abc123",
      new AbortController().signal,
    );
    expect(path.dirname(scratch.path)).toBe(elsewhere);
    expect(await settleScratch(scratch)).toBeUndefined();
  } finally {
    ordinary.cleanup();
  }
});

it("is refused in words where there is no commit", async () => {
  await expect(placeFor(exec, "/", "/nowhere")).rejects.toThrow(
    "there is no commit here to make a worktree of",
  );
});
