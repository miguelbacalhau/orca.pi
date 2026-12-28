import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  checkInputs,
  fingerprint,
  installSetup,
  isStamped,
  parseHeader,
  probeManifest,
  provisionSays,
  provisionWarning,
  provisionWorktree,
  restampSetup,
  runSetup,
  type SetupStatus,
  scriptChange,
  secretSays,
  setupFile,
  setupStatus,
  sourcePaths,
  splitSetup,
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
  return bare;
}

/**
 * A root holding `.orca/setup` and a `worktree` directory beside it: all
 * `runSetup` needs, without the git spawns a bare layout costs.
 */
function plainRoot(): { root: string; worktree: string } {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-setup-")),
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "worktree");
  fs.mkdirSync(worktree);
  return { root, worktree };
}

function script(root: string, body: string): void {
  fs.mkdirSync(path.join(root, ".orca"), { recursive: true });
  fs.writeFileSync(setupFile(root), `#!/usr/bin/env bash\n${body}\n`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Polls `condition` until it holds, failing after a generous deadline. A
 * killed orphan stays a zombie until launchd reaps it, and `kill(pid, 0)`
 * succeeds on a zombie, so "gone" is observed rather than assumed.
 */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The pid a script wrote to `file`, once it has written one. */
async function pidFrom(file: string): Promise<number> {
  let pid = 0;
  await until(() => {
    try {
      pid = Number(fs.readFileSync(file, "utf8"));
    } catch {
      return false;
    }
    return pid > 0;
  }, `a pid in ${file}`);
  return pid;
}

describe("runSetup", () => {
  it("runs in the worktree with the contract's environment", async () => {
    const { root, worktree } = plainRoot();
    const out = path.join(root, "env.txt");
    script(
      root,
      `printf '%s\\n' "$PWD" "$ORCA_WORKTREE" "$ORCA_REPO_ROOT" "$ORCA_ARRIVAL" > "${out}"`,
    );
    const run = await runSetup(root, worktree, "reused");
    expect(run).toMatchObject({
      outcome: "ok",
      stamped: false,
      rc: 0,
      tail: "",
    });
    expect(fs.readFileSync(out, "utf8").split("\n")).toEqual([
      worktree,
      worktree,
      root,
      "reused",
      "",
    ]);
  });

  it("runs with stdin closed, so a prompt fails instead of hanging", async () => {
    const { root, worktree } = plainRoot();
    script(root, "if read -r answer; then exit 3; else exit 7; fi");
    expect(await runSetup(root, worktree, "created")).toMatchObject({
      outcome: "failed",
      rc: 7,
    });
  });

  it("reports a failure with only the last 4 KB of output", async () => {
    const { root, worktree } = plainRoot();
    script(
      root,
      `head -c 10000 /dev/zero | tr '\\0' x; echo; echo "the real error" >&2; exit 2`,
    );
    const run = await runSetup(root, worktree, "created");
    expect(run.outcome).toBe("failed");
    expect(run.rc).toBe(2);
    expect(Buffer.byteLength(run.tail)).toBeLessThanOrEqual(4096);
    expect(run.tail.trim().endsWith("the real error")).toBe(true);
  });

  it("reports a run cut off at the cap as a timeout", async () => {
    const { root, worktree } = plainRoot();
    script(root, "exec sleep 600");
    expect(
      await runSetup(root, worktree, "created", { timeoutMs: 50 }),
    ).toMatchObject({ outcome: "timeout", rc: 124 });
  });

  it("kills what the script left running when it exits", async () => {
    const { root, worktree } = plainRoot();
    const pidFile = path.join(root, "leftover.pid");
    script(root, `sleep 600 & echo $! > "${pidFile}"; exit 0`);
    const run = await runSetup(root, worktree, "created");
    expect(run.outcome).toBe("ok");
    const leftover = Number(fs.readFileSync(pidFile, "utf8"));
    await until(() => !alive(leftover), "the leftover to die");
  });

  it("registers the group through onSpawn before the script runs", async () => {
    const { root, worktree } = plainRoot();
    const marker = path.join(root, "ran");
    script(root, `: > "${marker}"`);
    const seen: boolean[] = [];
    const run = await runSetup(root, worktree, "created", {
      onSpawn: () => {
        seen.push(fs.existsSync(marker));
      },
    });
    expect(run.outcome).toBe("ok");
    expect(seen).toEqual([false]);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("never runs the script when onSpawn throws, and rejects with its error", async () => {
    const { root, worktree } = plainRoot();
    const marker = path.join(root, "ran");
    script(root, `: > "${marker}"`);
    await expect(
      runSetup(root, worktree, "created", {
        onSpawn: () => {
          throw new Error("registration failed");
        },
      }),
    ).rejects.toThrow("registration failed");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("on abort, kills the whole process group and rejects", async () => {
    // The timeout takes the same path: both call the envelope's terminate.
    const { root, worktree } = plainRoot();
    const pidFile = path.join(root, "grandchild.pid");
    const told = path.join(root, "told");
    // The script says that it was asked to end: the KILL that follows
    // seconds later would end its group too, and give it no chance to clean up.
    script(
      root,
      `trap 'touch "${told}"; exit 143' TERM; sleep 600 & echo $! > "${pidFile}"; touch "${told}.ready"; wait`,
    );
    const controller = new AbortController();
    const run = runSetup(root, worktree, "created", {
      signal: controller.signal,
    });
    const grandchild = await pidFrom(pidFile);
    await until(() => fs.existsSync(`${told}.ready`), "the script to listen");
    controller.abort(new Error("stop"));
    await expect(run).rejects.toThrow("stop");
    await until(() => !alive(grandchild), "the grandchild to die");
    expect(fs.existsSync(told)).toBe(true);
  });
});

describe("provisionWorktree", () => {
  it("places secrets before the script runs and never throws on failure", async () => {
    const bare = layout();
    commitFile(bare.main, ".gitignore", ".npmrc\n");
    fs.mkdirSync(path.join(bare.root, ".orca", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(bare.root, ".orca", "secrets", ".npmrc"), "x\n");
    script(bare.root, "test -f .npmrc || exit 9; echo boom >&2; exit 4");

    const result = await provisionWorktree(
      exec,
      bare.root,
      bare.main,
      "created",
      {
        secrets: true,
      },
    );

    expect(result.secrets).toEqual([{ path: ".npmrc", outcome: "linked" }]);
    expect(result.setup).toMatchObject({ outcome: "failed", rc: 4 });
    expect(provisionWarning(result)).toBe("Provisioning: FAILED (rc 4) — boom");
    // A person is told the same with the output on rows of its own, and what to do.
    expect(provisionSays(result, "main")).toBe(
      [
        "The setup script failed in main (exit code 4).",
        "Its last output:",
        "  boom",
        "The worktree exists but may lack dependencies. /health setup makes the script again.",
      ].join("\n"),
    );
    expect(
      provisionSays(
        {
          ...result,
          setup: {
            ...result.setup,
            outcome: "timeout",
            seconds: 600,
            tail: "",
          },
        },
        "main",
      ),
    ).toBe(
      [
        "The setup script was stopped in main: it had not finished after 600 s.",
        "It printed nothing.",
        "The worktree exists but may lack dependencies. /health setup makes the script again.",
      ].join("\n"),
    );
    expect(
      (["unignored", "skipped-exists", "skipped-error", "linked"] as const).map(
        (outcome) => secretSays({ path: ".env", outcome }),
      ),
    ).toEqual([
      ".env: git does not ignore this path, so it was not linked (add it to .gitignore)",
      ".env: a file is already there",
      ".env: could not be linked",
      undefined,
    ]);
  });

  it("leaves secrets out when asked", async () => {
    const { root, worktree } = plainRoot();
    fs.mkdirSync(path.join(root, ".orca", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(root, ".orca", "secrets", ".env"), "x\n");
    const result = await provisionWorktree(exec, root, worktree, "created", {
      secrets: false,
    });
    expect(result.secrets).toBeUndefined();
    expect(fs.existsSync(path.join(worktree, ".env"))).toBe(false);
    expect(result.setup.outcome).toBe("absent");
    expect(provisionWarning(result)).toBeUndefined();
    expect(provisionSays(result, "wt")).toBeUndefined();
  });
});

describe("header, install and status", () => {
  it("parses the provenance header", () => {
    const header = parseHeader(
      [
        "#!/usr/bin/env bash",
        "# derived-from: package.json bun.lock",
        "# fingerprint: 0123456789abcdef",
        "# inspected: package.json=0123456789ab",
        "# verified: 2026-09-24 rc=0",
        "",
        "bun install",
      ].join("\n"),
    );
    expect(header).toEqual({
      derivedFrom: "package.json bun.lock",
      fingerprint: "0123456789abcdef",
      inspected: "package.json=0123456789ab",
      verified: "2026-09-24 rc=0",
    });
    expect(isStamped(header)).toBe(true);
    expect(isStamped({ fingerprint: "nothex", inspected: "-" })).toBe(false);
  });

  it("reads absent, then unstamped for a hand-written script", async () => {
    const { root, worktree } = plainRoot();
    expect(await setupStatus(exec, root)).toEqual({ state: "absent" });
    // No script is a clean no-op, not a failure.
    expect(await runSetup(root, worktree, "created")).toEqual({
      outcome: "absent",
      stamped: undefined,
      rc: undefined,
      seconds: undefined,
      tail: "",
    });
    script(root, "exit 0");
    expect(await setupStatus(exec, root)).toEqual({
      state: "unstamped",
      lines: 1,
    });
    expect((await runSetup(root, worktree, "created")).stamped).toBe(false);
  });

  it("installs behind a header, then reads current and later drifted with the path named", async () => {
    const bare = layout();
    commitFile(bare.main, "package.json", "{}\n");
    const fp = await installSetup(exec, bare.root, "#!/bin/sh\nexit 0\n", {
      sources: ["package.json"],
      verified: 'rc=0 check_rc=0 seconds=3 check="npm test"',
      date: new Date("2026-09-24T12:00:00Z"),
    });
    const text = fs.readFileSync(setupFile(bare.root), "utf8");
    const lines = text.split("\n");
    expect(lines[0]).toBe("#!/usr/bin/env bash");
    expect(lines).toContain("# derived-from: package.json");
    expect(lines).toContain(`# fingerprint: ${fp}`);
    expect(lines.find((line) => line.startsWith("# inspected: "))).toMatch(
      /^# inspected: package\.json=[0-9a-f]{12}$/,
    );
    expect(lines).toContain(
      '# verified: 2026-09-24 rc=0 check_rc=0 seconds=3 check="npm test"',
    );
    // The candidate's own shebang is dropped, the body kept verbatim.
    expect(text.endsWith("\n\nexit 0\n")).toBe(true);
    expect(await setupStatus(exec, bare.root)).toMatchObject({
      state: "current",
      fingerprint: fp,
      lines: 1,
    });
    expect((await runSetup(bare.root, bare.main, "created")).stamped).toBe(
      true,
    );

    commitFile(bare.main, "package-lock.json", "{}\n");
    expect(await setupStatus(exec, bare.root)).toMatchObject({
      state: "drifted",
      fingerprint: fp,
      changed: ["package-lock.json"],
    });
  });

  it("splits a script into its head and its body, to the byte", () => {
    const head =
      "#!/usr/bin/env bash\n# orca setup\n# derived-from: -\n# verified: x\n\n";
    // The body keeps the comment it begins with, one that reads like a field too.
    const body = "# verified: by hand\n\nexit 0";
    expect(splitSetup(`${head}${body}`)).toEqual({ head, body });
    expect(splitSetup(head)).toEqual({ head, body: "" });
    // Without provenance all of it is the body, but the shebang.
    expect(splitSetup("#!/bin/sh\n# mine\nexit 0\n")).toEqual({
      head: "",
      body: "# mine\nexit 0\n",
    });
  });

  it("says whether the script was edited only while it knows the install it is of", async () => {
    const bare = layout();
    let stamped = "";
    await installSetup(exec, bare.root, "exit 0\n", {
      sources: [],
      before: (text) => {
        stamped = text;
      },
    });
    const file = setupFile(bare.root);
    expect(fs.readFileSync(file, "utf8")).toBe(stamped);
    const edited = async (against?: string) => {
      const status = await setupStatus(exec, bare.root, undefined, against);
      if (status.state !== "current" && status.state !== "drifted")
        throw new Error(status.state);
      return status.edited;
    };
    expect(await edited()).toBeUndefined();
    expect(await edited(stamped)).toBe(false);
    fs.appendFileSync(file, "# mine\n");
    expect(await edited(stamped)).toBe(true);
    expect(await edited()).toBeUndefined();
    // Drifted as well: the two have nothing to do with each other.
    commitFile(bare.main, "package.json", "{}\n");
    expect(await edited(stamped)).toBe(true);
    // Another install is in its place: whatever its body is, nothing is known.
    fs.writeFileSync(file, stamped.replace(/^# orca setup.*$/m, "# another"));
    expect(await edited(stamped)).toBeUndefined();
  });

  it("stamps a script again with its body, and what else is in its head, to the byte", async () => {
    const bare = layout();
    commitFile(bare.main, "package.json", "{}\n");
    const file = setupFile(bare.root);
    await installSetup(exec, bare.root, "# deps\nexit 0\n", {
      sources: ["package.json", "tools"],
    });
    const body = "# deps\n# verified: by me\nexit 0  \n\necho no newline";
    const [head] = fs.readFileSync(file, "utf8").split("# deps\n");
    // A note of the user's among the provenance, and a line they took out.
    const edited = `${head
      .replace("# fingerprint:", "# keep an eye on this\n# fingerprint:")
      .replace(/^# inspected: .*\n/m, "")}${body}`;
    fs.writeFileSync(file, edited);
    fs.chmodSync(file, 0o755);
    expect((await setupStatus(exec, bare.root)).state).toBe("unstamped");
    commitFile(bare.main, "package.json", '{"a":1}\n');
    let placed = "";
    await restampSetup(exec, bare.root, edited, {
      sources: sourcePaths(parseHeader(edited).derivedFrom),
      verified: "rc=0",
      date: new Date("2026-12-28T12:00:00Z"),
      before: (text) => {
        placed = text;
      },
    });
    const text = fs.readFileSync(file, "utf8");
    expect(text).toBe(placed);
    expect(splitSetup(text).body).toBe(body);
    expect(text).toContain("\n# keep an eye on this\n");
    expect(parseHeader(text)).toMatchObject({
      derivedFrom: "package.json tools",
      verified: "2026-12-28 rc=0",
    });
    expect(text.match(/^# orca setup/gm)).toHaveLength(1);
    expect(fs.statSync(file).mode & 0o777).toBe(0o755);
    expect((await setupStatus(exec, bare.root)).state).toBe("current");

    // One without a head gets one, and refused it stays as it was.
    const plain = "#!/bin/bash -e\n# mine\nexit 0\n";
    fs.writeFileSync(file, plain);
    const stamp = (before?: () => void) =>
      restampSetup(exec, bare.root, plain, { sources: [], before });
    await expect(
      stamp(() => {
        throw new Error("changed");
      }),
    ).rejects.toThrow("changed");
    expect(fs.readFileSync(file, "utf8")).toBe(plain);
    await stamp();
    expect(splitSetup(fs.readFileSync(file, "utf8")).body).toBe(
      "# mine\nexit 0\n",
    );
    expect(fs.readFileSync(file, "utf8")).toMatch(
      /^#!\/bin\/bash -e\n# orca setup/,
    );
    expect((await setupStatus(exec, bare.root)).state).toBe("current");
    expect(fs.readdirSync(path.join(bare.root, ".orca"))).toEqual(["setup"]);
    // Where a link leads is somebody's file, which is theirs.
    const own = path.join(bare.root, "own");
    fs.renameSync(file, own);
    fs.symlinkSync(own, file);
    const before = fs.readFileSync(own, "utf8");
    await expect(
      restampSetup(exec, bare.root, before, { sources: [] }),
    ).rejects.toThrow("is a link");
    expect(fs.readFileSync(own, "utf8")).toBe(before);
  });

  it("shows what a candidate begins with as it is installed", async () => {
    const bare = layout();
    commitFile(bare.main, "package.json", "{}\n");
    const candidate = "# note\n# derived-from: Bootstrap\necho new\n";
    const { after } = scriptChange("echo old\n", candidate);
    await installSetup(exec, bare.root, candidate, { sources: [] });
    const text = fs.readFileSync(setupFile(bare.root), "utf8");
    expect(splitSetup(text).body).toBe(candidate);
    expect(after).toBe(candidate);
  });

  it("never drifts by Markdown, whatever the header names and wherever it lies", async () => {
    const bare = layout();
    commitFile(bare.main, "package.json", "{}\n");
    commitFile(bare.main, "README.md", "one\n");
    commitFile(bare.main, "tools/notes.md", "one\n");
    commitFile(bare.main, "tools/install", "one\n");
    await installSetup(exec, bare.root, "exit 0\n", {
      sources: ["package.json", "README.md", "tools"],
    });
    const file = setupFile(bare.root);
    const text = fs.readFileSync(file, "utf8");
    // It is left out as the header is written, in the plugin's own format.
    expect(parseHeader(text).derivedFrom).toBe("package.json tools");
    expect(text).not.toContain("README.md");
    // A header from before names it, and was stamped over it.
    const manifest = await probeManifest(exec, bare.root, "main", [
      "README.md",
      "tools",
    ]);
    const old = text
      .replace("package.json tools", "package.json README.md tools")
      .replace(
        /^# fingerprint: .*$/m,
        `# fingerprint: ${await fingerprint(exec, bare.root, manifest)}`,
      )
      .replace(
        /^# inspected: .*$/m,
        `# inspected: ${manifest
          .map((line) => line.split("\t"))
          .map(([name, oid]) => `${name}=${oid.slice(0, 12)}`)
          .join(" ")}`,
      );
    const states = async () => {
      const both: SetupStatus[] = [];
      for (const one of [text, old]) {
        fs.writeFileSync(file, one);
        both.push(await setupStatus(exec, bare.root));
      }
      return both;
    };
    expect((await states()).map(({ state }) => state)).toEqual([
      "current",
      "current",
    ]);
    // A change, a file that goes and a directory that appears.
    commitFile(bare.main, "README.md", "two\n");
    commitFile(bare.main, "tools/notes.md", "two\n");
    commitFile(bare.main, ".github/workflows/README.md", "one\n");
    expect((await states()).map(({ state }) => state)).toEqual([
      "current",
      "current",
    ]);
    // Beside a real change only that one is named, and what the drift is
    // told apart by (a dismissal is bound to it) is as it was after more Markdown.
    commitFile(bare.main, "tools/install", "two\n");
    const drifted = await states();
    for (const status of drifted)
      expect(status).toMatchObject({ state: "drifted", changed: ["tools"] });
    commitFile(bare.main, "README.md", "three\n");
    commitFile(bare.main, "tools/more.MD", "one\n");
    expect(await states()).toEqual(drifted);
    // Nor by whether the directory has any at all.
    git(bare.main, "rm", "-q", "tools/more.MD", "tools/notes.md");
    git(bare.main, "commit", "-qm", "no notes");
    expect(await states()).toEqual(drifted);
    commitFile(bare.main, "tools/install", "three\n");
    const further = await states();
    for (const [i, status] of further.entries())
      expect(status).not.toEqual(drifted[i]);
  });

  it("never drifts by Markdown beside a file with spaces in its name", async () => {
    const bare = layout();
    commitFile(bare.main, ".github/workflows/ci.yml", "one\n");
    commitFile(bare.main, ".github/workflows/CI Build.yml", "one\n");
    await installSetup(exec, bare.root, "exit 0\n", {
      sources: [".github/workflows/ci.yml"],
    });
    expect(fs.readFileSync(setupFile(bare.root), "utf8")).toContain(
      ".github/workflows/CI Build.yml=",
    );
    commitFile(bare.main, ".github/workflows/README.md", "one\n");
    expect(await setupStatus(exec, bare.root)).toMatchObject({
      state: "current",
    });
    commitFile(bare.main, ".github/workflows/CI Build.yml", "two\n");
    expect(await setupStatus(exec, bare.root)).toMatchObject({
      state: "drifted",
      changed: [".github/workflows/CI Build.yml"],
    });
  });

  it("matches git hash-object over the plugin's manifest bytes", async () => {
    const bare = layout();
    commitFile(bare.main, "go.mod", "module x\n");
    const fp = await installSetup(exec, bare.root, "exit 0\n", { sources: [] });
    const oid = (
      await exec.exec("git", ["rev-parse", "main:go.mod"], { cwd: bare.root })
    ).stdout.trim();
    const expected = (
      await exec.exec(
        "sh",
        ["-c", `printf 'go.mod\\t${oid}\\n' | git hash-object --stdin`],
        { cwd: bare.root },
      )
    ).stdout.trim();
    expect(fp).toBe(expected);
  });

  it("refuses a candidate that is empty or not valid bash, writing nothing", async () => {
    const bare = layout();
    await expect(
      installSetup(exec, bare.root, "  \n", { sources: [] }),
    ).rejects.toThrow("empty");
    await expect(
      installSetup(exec, bare.root, "if then fi\n", { sources: [] }),
    ).rejects.toThrow("not valid bash");
    expect(fs.existsSync(setupFile(bare.root))).toBe(false);
    expect(fs.readdirSync(path.join(bare.root, ".orca"))).toEqual([]);
  });
});

describe("checkInputs", () => {
  /**
   * A copy of a plain repository that is built once, its one commit `base`,
   * and a commit of `files` in it (path to content, null removes).
   */
  let template: { root: string; base: string } | undefined;
  afterAll(() => {
    if (template) fs.rmSync(template.root, { recursive: true, force: true });
  });
  function repository() {
    const fresh = () =>
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orca-inputs-")));
    const commitIn =
      (root: string) =>
      (files: Record<string, string | null>): string => {
        for (const [file, content] of Object.entries(files)) {
          const target = path.join(root, file);
          if (content === null) fs.rmSync(target);
          else {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, content);
          }
        }
        git(root, "add", "-A");
        git(root, "commit", "-q", "-m", "change");
        return git(root, "rev-parse", "HEAD");
      };
    if (template === undefined) {
      const root = fresh();
      git(root, "init", "-q", "-b", "main");
      const base = commitIn(root)({
        "art/a.png": "a",
        "art/tests/t.py": "t",
        "src/main.ts": "m",
        ".github/workflows/ci.yml": "ci",
        ".github/owners": "o",
        "odd/a*b": "star",
        "odd/aXb": "x",
        "odd/:x": "colon",
        'odd/q"\n': "quote",
      });
      template = { root, base };
    }
    const root = fresh();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.cpSync(template.root, root, { recursive: true });
    return { root, base: template.base, commit: commitIn(root) };
  }

  it("is the same only while the paths and the probes hold the same", async () => {
    const { root, base, commit } = repository();
    const inputs = (rev: string, ...paths: string[]) =>
      checkInputs(exec, root, rev, paths);
    // A commit elsewhere changes nothing a check of `art` reads.
    const elsewhere = commit({ "src/main.ts": "m2", "odd/aXb": "x2" });
    expect(await inputs(elsewhere, "art")).toBe(await inputs(base, "art"));
    // A path inside another, and one that holds a probe, are entries of their own.
    expect(await inputs(elsewhere, "art", "art/tests", ".github")).toBe(
      await inputs(base, "art", "art/tests", ".github"),
    );
    // Odd names are taken literally: `a*b` is not `aXb`, `:x` no magic.
    for (const odd of ["odd/a*b", "odd/:x", 'odd/q"\n'])
      expect(await inputs(elsewhere, odd)).toBe(await inputs(base, odd));
    expect(await inputs(elsewhere, "odd/aXb")).not.toBe(
      await inputs(base, "odd/aXb"),
    );
    expect(await inputs(elsewhere, "src")).not.toBe(await inputs(base, "src"));

    // Content deep inside a directory.
    const deep = commit({ "art/tests/t.py": "t2" });
    for (const paths of [["art"], ["art/tests"], ["art/a.png", "art"]])
      expect(await inputs(deep, ...paths)).not.toBe(
        await inputs(elsewhere, ...paths),
      );
    expect(await inputs(deep, "art/a.png")).toBe(
      await inputs(elsewhere, "art/a.png"),
    );

    // A mode alone, of the path itself and of a file under it.
    fs.chmodSync(path.join(root, "art/a.png"), 0o755);
    const mode = commit({});
    for (const file of ["art", "art/a.png"])
      expect(await inputs(mode, file)).not.toBe(await inputs(deep, file));
    expect(await inputs(mode, "art/tests")).toBe(
      await inputs(deep, "art/tests"),
    );

    // A probe that changes, appears or goes away, whatever the paths are.
    const workflow = commit({ ".github/workflows/ci.yml": "ci2" });
    expect(await inputs(workflow, "art")).not.toBe(await inputs(mode, "art"));
    const manifest = commit({ "package.json": "{}" });
    expect(await inputs(manifest, "art")).not.toBe(
      await inputs(workflow, "art"),
    );
    const gone = commit({ "package.json": null });
    expect(await inputs(gone, "art")).not.toBe(await inputs(manifest, "art"));
    expect(await inputs(gone, "art")).toBe(await inputs(workflow, "art"));

    // A file that became a directory of the same name.
    const typed = commit({ "odd/aXb": null, "odd/aXb/inner": "x2" });
    expect(await inputs(typed, "odd/aXb")).not.toBe(
      await inputs(gone, "odd/aXb"),
    );

    // A lockfile that the setup probes do not name.
    const lock = commit({ "bun.lock": "v1" });
    expect(await inputs(lock, "art")).not.toBe(await inputs(typed, "art"));
  });

  it("throws instead of answering when it cannot be sure", async () => {
    const { root, base: rev } = repository();
    const inputs = (paths: string[], at = rev, through = exec) =>
      checkInputs(through, root, at, paths);
    await expect(inputs([])).rejects.toThrow("need a path");
    // A path the tree does not hold, alone or beside one it holds.
    await expect(inputs(["assets"])).rejects.toThrow("does not hold assets");
    await expect(inputs(["art", "art/nope"])).rejects.toThrow("art/nope");
    // A prefix of a name, a trailing slash and the root are no entry.
    await expect(inputs(["ar"])).rejects.toThrow("does not hold");
    for (const file of ["art/", ".", "art/tests/"])
      await expect(inputs([file])).rejects.toThrow("not asked for");
    for (const file of ["../art", root, ":(top)art"])
      await expect(inputs([file])).rejects.toThrow();
    await expect(inputs(["art"], "no-such-rev")).rejects.toThrow("ls-tree");
    await expect(inputs(["art"], "")).rejects.toThrow();
    // An answer that was cut off is none.
    for (const flaw of [{ killed: true }, { truncated: true }, { code: 1 }]) {
      const flawed: typeof exec = {
        exec: async (...args) => ({ ...(await exec.exec(...args)), ...flaw }),
      };
      await expect(inputs(["art"], rev, flawed)).rejects.toThrow("ls-tree");
    }
    // So is one that ends inside an entry, or holds what is none: a probe
    // that was cut away would read as absent.
    for (const cut of [(out: string) => out.slice(0, -3), () => "garbage\0"]) {
      const flawed: typeof exec = {
        exec: async (...args) => {
          const result = await exec.exec(...args);
          return { ...result, stdout: cut(result.stdout) };
        },
      };
      await expect(inputs(["art"], rev, flawed)).rejects.toThrow("ls-tree");
    }
    expect(await inputs(["art"])).toMatch(/^[0-9a-f]{64}$/);
  });
});
