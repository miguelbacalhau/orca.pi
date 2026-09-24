import * as fs from "node:fs";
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

describe("runSetup", () => {
  it("is a clean no-op without a script", async () => {
    const bare = layout();
    expect(await runSetup(bare.root, bare.main, "created")).toEqual({
      outcome: "absent",
      stamped: undefined,
      rc: undefined,
      seconds: undefined,
      tail: "",
    });
  });

  it("runs in the worktree with the contract's environment", async () => {
    const bare = layout();
    const out = path.join(bare.root, "env.txt");
    script(
      bare.root,
      `printf '%s\\n' "$PWD" "$ORCA_WORKTREE" "$ORCA_REPO_ROOT" "$ORCA_ARRIVAL" > "${out}"`,
    );
    const run = await runSetup(bare.root, bare.main, "reused");
    expect(run).toMatchObject({
      outcome: "ok",
      stamped: false,
      rc: 0,
      tail: "",
    });
    expect(fs.readFileSync(out, "utf8").split("\n")).toEqual([
      bare.main,
      bare.main,
      bare.root,
      "reused",
      "",
    ]);
  });

  it("runs with stdin closed, so a prompt fails instead of hanging", async () => {
    const bare = layout();
    script(bare.root, "if read -r answer; then exit 3; else exit 7; fi");
    expect(await runSetup(bare.root, bare.main, "created")).toMatchObject({
      outcome: "failed",
      rc: 7,
    });
  });

  it("reports a failure with only the last 4 KB of output", async () => {
    const bare = layout();
    script(
      bare.root,
      `head -c 10000 /dev/zero | tr '\\0' x; echo; echo "the real error" >&2; exit 2`,
    );
    const run = await runSetup(bare.root, bare.main, "created");
    expect(run.outcome).toBe("failed");
    expect(run.rc).toBe(2);
    expect(Buffer.byteLength(run.tail)).toBeLessThanOrEqual(4096);
    expect(run.tail.trim().endsWith("the real error")).toBe(true);
  });

  it("times out at the cap and kills the whole process group", async () => {
    const bare = layout();
    const pidFile = path.join(bare.root, "grandchild.pid");
    script(bare.root, `sleep 30 & echo $! > "${pidFile}"; echo started; wait`);
    const run = await runSetup(bare.root, bare.main, "created", {
      timeoutMs: 500,
    });
    expect(run).toMatchObject({ outcome: "timeout", rc: 124 });
    expect(run.tail).toContain("started");
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    expect(alive(grandchild)).toBe(false);
  });

  it("kills what the script left running when it exits", async () => {
    const bare = layout();
    const pidFile = path.join(bare.root, "leftover.pid");
    script(bare.root, `sleep 30 & echo $! > "${pidFile}"; exit 0`);
    const run = await runSetup(bare.root, bare.main, "created");
    expect(run.outcome).toBe("ok");
    expect(alive(Number(fs.readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("rejects when aborted, after the group is gone", async () => {
    const bare = layout();
    script(bare.root, "sleep 30");
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stop")), 200);
    await expect(
      runSetup(bare.root, bare.main, "created", { signal: controller.signal }),
    ).rejects.toThrow("stop");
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
    const bare = layout();
    fs.mkdirSync(path.join(bare.root, ".orca", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(bare.root, ".orca", "secrets", ".env"), "x\n");
    const result = await provisionWorktree(
      exec,
      bare.root,
      bare.main,
      "created",
      {
        secrets: false,
      },
    );
    expect(result.secrets).toBeUndefined();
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
    const bare = layout();
    expect(await setupStatus(exec, bare.root)).toEqual({ state: "absent" });
    script(bare.root, "npm install");
    expect(await setupStatus(exec, bare.root)).toEqual({
      state: "unstamped",
      lines: 1,
    });
    expect((await runSetup(bare.root, bare.main, "created")).stamped).toBe(
      false,
    );
  });

  it("installs behind a header, then reads current and later drifted with the path named", async () => {
    const bare = layout();
    commitFile(bare.main, "package.json", "{}\n");
    const fp = await installSetup(exec, bare.root, "#!/bin/sh\nnpm install\n", {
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
    expect(text.endsWith("\n\nnpm install\n")).toBe(true);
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
