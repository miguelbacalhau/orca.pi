import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  pathsProven,
  proven,
  verified,
  verifySetup,
} from "../../../src/core/provision/api.ts";
import {
  type BareRepo,
  commitFile,
  createBareRepo,
  exec,
  git,
} from "../worktree/fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function layout(): BareRepo {
  const bare = createBareRepo();
  cleanups.push(bare.cleanup);
  commitFile(bare.main, ".gitignore", "node_modules/\n.env\n");
  return bare;
}

/** Registered worktree names beside `main` and `feature`. */
function extraWorktrees(bare: BareRepo): string[] {
  return git(bare.root, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => path.basename(line.slice("worktree ".length)))
    .filter((name) => !["main", "feature", ".bare"].includes(name));
}

describe("verifySetup", () => {
  it("proves a candidate in a throwaway worktree at the trunk tip and removes it", async () => {
    const bare = layout();
    fs.mkdirSync(path.join(bare.root, ".orca", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(bare.root, ".orca", "secrets", ".env"), "x\n");
    const result = await verifySetup(
      exec,
      bare.root,
      [
        "test -L .env || exit 5",
        'test "$ORCA_ARRIVAL" = created || exit 6',
        "mkdir -p node_modules && echo dep > node_modules/dep",
        "echo installed",
      ].join("\n"),
      { check: "test -f node_modules/dep && echo checked" },
    );
    expect(result).toMatchObject({
      rc: 0,
      checkRc: 0,
      clean: true,
      removed: true,
      trunk: "main",
    });
    expect(result.secrets).toEqual([{ path: ".env", outcome: "linked" }]);
    expect(result.tail).toContain("checked");
    expect(path.basename(result.worktree)).toMatch(/^orca\.\.doctor-/);
    expect(verified(result)).toBe(true);
    expect(fs.existsSync(result.worktree)).toBe(false);
    expect(extraWorktrees(bare)).toEqual([]);
  });

  it("removes the worktree on failure too, and skips the check", async () => {
    const bare = layout();
    const result = await verifySetup(exec, bare.root, "echo nope; exit 3", {
      check: "echo should-not-run",
    });
    expect(result).toMatchObject({ rc: 3, checkRc: undefined, removed: true });
    expect(result.tail).not.toContain("should-not-run");
    expect(verified(result)).toBe(false);
    expect(extraWorktrees(bare)).toEqual([]);
  });

  it("fails a candidate that rewrites a tracked file or leaves untracked output", async () => {
    const bare = layout();
    commitFile(bare.main, "bun.lock", "v1\n");
    const result = await verifySetup(
      exec,
      bare.root,
      "echo v2 > bun.lock; echo out > build.txt",
      { check: "true" },
    );
    expect(result).toMatchObject({
      rc: 0,
      checkRc: 0,
      clean: false,
      removed: true,
    });
    expect(result.dirty).toContain("?? build.txt");
    expect(result.dirty.join("\n")).toContain("bun.lock");
    expect(verified(result)).toBe(false);
  });

  it("reports a failing check", async () => {
    const bare = layout();
    const result = await verifySetup(exec, bare.root, "exit 0", {
      check: "echo broken >&2; exit 2",
    });
    expect(result).toMatchObject({ rc: 0, checkRc: 2, clean: true });
    expect(result.tail).toContain("broken");
    expect(verified(result)).toBe(false);
  });

  it("proves each check in the provisioned tree, on its own", async () => {
    const bare = layout();
    commitFile(bare.main, "bun.lock", "v1\n");
    const result = await verifySetup(
      exec,
      bare.root,
      "mkdir -p node_modules && echo dep > node_modules/dep",
      {
        checks: [
          { id: "deps", run: "test -f node_modules/dep", timeoutMs: 10000 },
          { id: "red", run: "echo failing >&2; exit 4", timeoutMs: 10000 },
          { id: "slow", run: "sleep 600", timeoutMs: 1000 },
          {
            id: "dirty",
            run: "echo v2 > bun.lock; echo out > out.txt",
            timeoutMs: 10000,
          },
          { id: "after", run: "test ! -f out.txt", timeoutMs: 10000 },
          { id: "stdin", run: 'read line; test -z "$line"', timeoutMs: 5000 },
        ],
      },
    );
    expect(result).toMatchObject({ rc: 0, clean: true, removed: true });
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));
    expect(proven(byId.deps)).toBe(true);
    expect(byId.red).toMatchObject({ rc: 4, clean: true });
    expect(byId.red.tail).toContain("failing");
    expect(byId.slow).toMatchObject({ rc: 124, timedOut: true });
    expect(byId.dirty).toMatchObject({ rc: 0, clean: false });
    expect(byId.dirty.dirty).toContain("?? out.txt");
    expect(byId.dirty.dirty).toContain("(tracked bytes changed)");
    // The dirty check was put back before the next one ran.
    expect(proven(byId.after)).toBe(true);
    // stdin is closed: the read ends at once instead of hanging.
    expect(byId.stdin.timedOut).toBe(false);
    expect(result.checks.filter(proven).map((c) => c.id)).toEqual([
      "deps",
      "after",
      "stdin",
    ]);
    expect(verified(result)).toBe(true);
  });

  it("runs no check after a failed candidate", async () => {
    const bare = layout();
    const result = await verifySetup(exec, bare.root, "exit 1", {
      checks: [{ id: "test", run: "true", timeoutMs: 1000 }],
    });
    expect(result.checks).toEqual([]);
  });

  /**
   * A trunk with inputs (`art`, a probe), files outside them, a secret, and
   * a branch `release` of the same tree at another commit. Built once and
   * copied: git records worktree links as absolute paths, so the copy
   * rewrites them.
   */
  let template: BareRepo | undefined;
  afterAll(() => template?.cleanup());
  function withInputs(): BareRepo {
    if (template === undefined) {
      template = createBareRepo();
      const { main, root } = template;
      const files: Record<string, string> = {
        ".gitignore": "node_modules/\n.env\n",
        "art/a.png": "a",
        "art/tests/t.py": "t",
        Makefile: "all:",
        "src/deep/other.txt": "other",
        "src/:odd*": "odd",
        "bun.lock": "v1",
        "tools/run.sh": "run",
      };
      for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(main, file)), { recursive: true });
        fs.writeFileSync(path.join(main, file), content);
      }
      fs.chmodSync(path.join(main, "tools/run.sh"), 0o755);
      // A tracked link that leads out of every worktree, to a file of the user's.
      fs.writeFileSync(path.join(root, "theirs.txt"), "theirs");
      fs.symlinkSync("../theirs.txt", path.join(main, "link"));
      git(main, "add", "-A");
      git(main, "commit", "-qm", "inputs");
      git(main, "branch", "release");
      git(main, "commit", "-q", "--allow-empty", "-m", "next");
      fs.mkdirSync(path.join(root, ".orca", "secrets"), { recursive: true });
      fs.writeFileSync(path.join(root, ".orca", "secrets", ".env"), "x\n");
    }
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "orca-wt-")),
    );
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.cpSync(template.root, root, { recursive: true, verbatimSymlinks: true });
    const source = template.root;
    const commonDir = path.join(root, ".bare");
    for (const name of fs.readdirSync(path.join(commonDir, "worktrees")))
      for (const file of [
        path.join(commonDir, "worktrees", name, "gitdir"),
        path.join(root, name, ".git"),
      ])
        fs.writeFileSync(
          file,
          fs.readFileSync(file, "utf8").replaceAll(source, root),
        );
    return { ...template, root, commonDir, main: path.join(root, "main") };
  }

  const check = (id: string, run: string, paths?: string[]) => ({
    id,
    run,
    timeoutMs: 60_000,
    paths,
  });

  it("proves a check's paths by a second run on its inputs alone, after every ordinary proof", async () => {
    const bare = withInputs();
    const release = git(bare.main, "rev-parse", "release");
    const seen = path.join(bare.root, "seen.txt");
    const present = [
      "art/a.png",
      "art/tests/t.py",
      "Makefile",
      "node_modules/dep",
      ".env",
      "src",
      "src/deep/other.txt",
      "src/:odd*",
      "bun.lock",
      "link",
      "tools/run.sh",
    ];
    const look = `{ ${present
      .map((file) => `test -e '${file}' && echo '${file}'`)
      .join(
        "; ",
      )}; test -x art/a.png && echo executable; echo --; } >> '${seen}'`;
    // In the second run only, where `src` is gone.
    const second = (run: string) => `test -d src || { ${run}; }`;
    const result = await verifySetup(
      exec,
      bare.root,
      "mkdir -p node_modules && echo dep > node_modules/dep",
      {
        checks: [
          // Leaves `HEAD` on a branch, in both of its runs.
          check("switches", "git checkout -q release", ["art"]),
          check("reads-more", "test -f src/deep/other.txt", ["art"]),
          check("red", "exit 3", ["art"]),
          // Leaves the inputs themselves and the index in another state.
          check(
            "damages",
            second("echo x > stray.txt; rm art/tests/t.py; chmod +x art/a.png"),
            ["art"],
          ),
          // Green in a clean tree; without the other files it stages their
          // removal and is red.
          check("stages", "git add -u && git diff --cached --quiet", ["art"]),
          check("art", look, ["art/tests", "art"]),
          // Without `.gitignore` this removes the dependencies and the secret.
          check("cleans", "git clean -fdq && test -f node_modules/dep", [
            "art",
          ]),
          check("absent", "true", ["art", "nowhere"]),
          check("after", `test -L .env && ${look}`),
        ],
      },
    );
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));
    const [first, after, alone] = fs
      .readFileSync(seen, "utf8")
      .split("--\n")
      .map((block) => block.split("\n").filter(Boolean));
    // Both ordinary runs saw the whole provisioned tree, the one listed
    // after a check that removes the dependencies in its second run too.
    expect(first).toEqual(present);
    expect(after).toEqual(present);
    expect(result.checks.filter(proven).map((c) => c.id)).toEqual([
      "switches",
      "reads-more",
      "damages",
      "stages",
      "art",
      "cleans",
      "absent",
      "after",
    ]);
    // Its paths, the probes and what git does not track stay, as the commit
    // has them, whatever the second runs before it did; every other tracked
    // file and the directories they leave empty are gone.
    expect(alone).toEqual([
      "art/a.png",
      "art/tests/t.py",
      "Makefile",
      "node_modules/dep",
      ".env",
      // Bun's text lockfile, which the setup probes lack.
      "bun.lock",
    ]);
    expect(pathsProven(byId.art)).toBe(true);
    // Green in the whole tree, red without a file outside its paths.
    expect(byId["reads-more"].inputs).toMatchObject({ rc: 1, timedOut: false });
    expect(pathsProven(byId["reads-more"])).toBe(false);
    expect(byId.stages.inputs).toMatchObject({ rc: 1 });
    expect(byId.cleans.inputs).toMatchObject({ rc: 1 });
    expect(pathsProven(byId.damages)).toBe(true);
    // The tree was made the commit again without moving the branch a check
    // had left `HEAD` on.
    expect(pathsProven(byId.switches)).toBe(true);
    expect(git(bare.main, "rev-parse", "release")).toBe(release);
    expect(release).not.toBe(git(bare.main, "rev-parse", "main"));
    // No second run for a check that is not proven, has no paths, or names
    // a path the commit does not hold.
    for (const id of ["red", "after", "absent"]) {
      expect(byId[id].inputs).toBeUndefined();
      expect(pathsProven(byId[id])).toBe(false);
    }
    expect(result).toMatchObject({ rc: 0, clean: true, removed: true });
    expect(fs.readFileSync(path.join(bare.root, "theirs.txt"), "utf8")).toBe(
      "theirs",
    );
    expect(git(bare.main, "status", "--porcelain")).toBe("");
    expect(extraWorktrees(bare)).toEqual([]);
  });

  it("removes a file outside the inputs whose index entry is stale", async () => {
    const bare = withInputs();
    // Without optional locks no status refreshes the index, so the file the
    // check touched stays listed as changed while its bytes are the same.
    const stale: typeof exec = {
      exec: (command, args, options) =>
        new Promise((resolve) => {
          execFile(
            command,
            args,
            {
              cwd: options?.cwd,
              encoding: "utf8",
              env: {
                ...process.env,
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_SYSTEM: "/dev/null",
                GIT_OPTIONAL_LOCKS: "0",
              },
            },
            (error, stdout, stderr) =>
              resolve({
                stdout,
                stderr,
                code: error === null ? 0 : 1,
                killed: false,
                truncated: false,
              }),
          );
        }),
    };
    const result = await verifySetup(stale, bare.root, "true", {
      checks: [
        check(
          "touches",
          "touch -t 200001010000 src/deep/other.txt; test -f src/deep/other.txt",
          ["art"],
        ),
      ],
    });
    expect(proven(result.checks[0])).toBe(true);
    expect(result.checks[0].inputs).toMatchObject({ rc: 1 });
  });

  it("gives no proof when the list of tracked files cannot be trusted", async () => {
    const bare = withInputs();
    // A hook that lets a worktree be made and would run at every later
    // checkout: putting the tree back never starts it.
    const hooked = path.join(bare.root, "hooked");
    const hook = path.join(bare.commonDir, "hooks", "post-checkout");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(
      hook,
      `#!/bin/sh\ncase "$1" in 0000*) ;; *) echo ran >> '${hooked}' ;; esac\n`,
      { mode: 0o755 },
    );
    const flaws = [
      { stdout: "" },
      { truncated: true },
      { killed: true },
      { code: 1 },
      { stdout: "100644 0123456789012345678901234567890123456789 0\tart/a.p" },
      { stdout: "garbage\0" },
      // A name that was no UTF-8.
      { stdout: `100644 ${"0".repeat(40)} 0\tart/a\uFFFD\0` },
    ];
    let asked = 0;
    // Each check's list has the next flaw; the last one's has none.
    const flawed: typeof exec = {
      exec: async (command, args, options) => ({
        ...(await exec.exec(command, args, options)),
        ...(args.join(" ") === "ls-files --stage -z" ? flaws[asked++] : {}),
      }),
    };
    const result = await verifySetup(flawed, bare.root, "true", {
      checks: [...flaws, {}].map((_, index) =>
        check(`art-${index}`, "true", ["art"]),
      ),
    });
    expect(result.checks.map(proven)).toEqual(
      flaws.map(() => true).concat(true),
    );
    expect(result.checks.map(pathsProven)).toEqual(
      flaws.map(() => false).concat(true),
    );
    expect(result.checks.slice(0, -1).map((c) => c.inputs)).toEqual(
      flaws.map(() => undefined),
    );
    expect(fs.existsSync(hooked)).toBe(false);
  });

  it("does not count a second run that hit its cap, nor one of a check that left the tree dirty", () => {
    const proof = {
      id: "slow",
      rc: 0,
      timedOut: false,
      seconds: 1,
      clean: true,
      dirty: [],
      tail: "",
    };
    const green = { rc: 0, timedOut: false, seconds: 5, tail: "" };
    expect(pathsProven({ ...proof, inputs: green })).toBe(true);
    expect(pathsProven({ ...proof, clean: false, inputs: green })).toBe(false);
    expect(pathsProven({ ...proof, rc: 1, inputs: green })).toBe(false);
    expect(
      pathsProven({ ...proof, inputs: { ...green, rc: 124, timedOut: true } }),
    ).toBe(false);
    expect(
      pathsProven({ ...proof, inputs: { ...green, timedOut: true } }),
    ).toBe(false);
  });

  it("rejects with the abort when the second run is aborted, and removes the worktree", async () => {
    const bare = withInputs();
    const started = path.join(bare.root, "started");
    const controller = new AbortController();
    const reason = new Error("stopped");
    const running = verifySetup(exec, bare.root, "true", {
      checks: [
        {
          id: "art",
          run: `test -d src || { echo > '${started}'; sleep 600; }`,
          timeoutMs: 900_000,
          paths: ["art"],
        },
      ],
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true));
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    expect(extraWorktrees(bare)).toEqual([]);
    expect(fs.readFileSync(path.join(bare.root, "theirs.txt"), "utf8")).toBe(
      "theirs",
    );
  });

  it("rejects with the abort when it comes while the tree is put back", async () => {
    const bare = withInputs();
    const controller = new AbortController();
    const reason = new Error("stopped");
    // As a scoped exec does: the git that is cut off fails.
    const aborting: typeof exec = {
      exec: async (command, args, options) => {
        if (!args.includes("checkout"))
          return exec.exec(command, args, options);
        controller.abort(reason);
        throw new Error("cut off");
      },
    };
    await expect(
      verifySetup(aborting, bare.root, "true", {
        checks: [check("art", "true", ["art"])],
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(extraWorktrees(bare)).toEqual([]);
  });
});
