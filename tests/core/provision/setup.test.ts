import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installSetup,
  isStamped,
  parseHeader,
  provisionWarning,
  provisionWorktree,
  runSetup,
  setupFile,
  setupStatus,
} from "../../../src/core/provision/api.ts";
import {
  type BareRepo,
  commitFile,
  createBareRepo,
  exec,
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
