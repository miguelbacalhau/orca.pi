import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  openMainRecording,
  readRecordings,
} from "../../../src/core/subagents/api.ts";
import {
  convertToBare,
  inspectCheckout,
} from "../../../src/core/worktree/api.ts";
import {
  ensureLogRoot,
  logRoot,
  logs,
  refreshLogRoot,
  setMainRecording,
  store,
} from "../../../src/session/agents/logs.ts";
import {
  createBareRepo,
  createConventionalRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";

const cleanups: Array<() => void> = [];
const previousHome = process.env.HOME;
let home: string;

function tempDir(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-logs-")),
  );
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

beforeEach(() => {
  // Nothing here may reach the real home directory.
  home = tempDir();
  process.env.HOME = home;
});

afterEach(() => {
  store.set(undefined);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const session = { id: "pi-1", reason: "startup" };

describe("refreshLogRoot", () => {
  it("is undefined until resolved, then the common directory's orca/logs", async () => {
    expect(logRoot()).toBeUndefined();
    const repo = createConventionalRepo();
    cleanups.push(repo.cleanup);
    const root = await refreshLogRoot(exec, repo.root);
    expect(root).toBe(path.join(repo.root, ".git", "orca", "logs"));
    expect(logRoot()).toBe(root);
    // From a subdirectory of the checkout too.
    expect(await refreshLogRoot(exec, path.join(repo.root, "src"))).toBe(root);
    // Resolving creates nothing: the first recording does.
    expect(fs.existsSync(root)).toBe(false);
  });

  it("gives linked worktrees one log root, so a recording made in one is read from the other", async () => {
    const repo = createConventionalRepo();
    cleanups.push(repo.cleanup);
    const linked = path.join(tempDir(), "linked");
    git(repo.root, "worktree", "add", "-q", "-b", "topic", linked);

    const fromMain = await refreshLogRoot(exec, repo.root);
    const recording = openMainRecording(fromMain, { cwd: repo.root, session });
    recording.close();

    const fromLinked = await refreshLogRoot(exec, linked);
    expect(fromLinked).toBe(fromMain);
    expect(readRecordings(fromLinked, [recording.id])).toMatchObject([
      { id: recording.id, cwd: repo.root, status: "completed" },
    ]);
    // Neither checkout holds a log, tracked or not.
    expect(git(repo.root, "status", "--porcelain", "--ignored")).not.toMatch(
      /orca|jsonl/,
    );
    expect(git(linked, "status", "--porcelain", "--ignored")).toBe("");
  });

  it("gives the bare layout's worktrees and its root one log root, inside the bare repository", async () => {
    const repo = createBareRepo();
    cleanups.push(repo.cleanup);
    const expected = path.join(repo.commonDir, "orca", "logs");
    expect(await refreshLogRoot(exec, repo.main)).toBe(expected);
    expect(await refreshLogRoot(exec, repo.feature)).toBe(expected);
    expect(await refreshLogRoot(exec, repo.root)).toBe(expected);
  });

  it("leaves a checkout that holds its own git directory for the home directory", async () => {
    const checkout = tempDir();
    git(
      checkout,
      "init",
      "-q",
      "--separate-git-dir",
      path.join(checkout, "gitdir"),
    );
    const root = await refreshLogRoot(exec, checkout);
    expect(path.dirname(root)).toBe(path.join(home, ".orca", "logs"));
    expect(root.startsWith(checkout)).toBe(false);
    openMainRecording(root, { cwd: checkout, session }).close();
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(home, ".orca")).mode & 0o777).toBe(0o700);
    // A git directory apart from its checkout does not say where that
    // checkout is, so a linked worktree could not rule it out: its logs
    // leave the repository as well, from wherever they are asked for.
    const apart = tempDir();
    const gitDir = path.join(tempDir(), "apart.git");
    git(apart, "init", "-q", "--separate-git-dir", gitDir);
    const apartRoot = await refreshLogRoot(exec, apart);
    expect(path.dirname(apartRoot)).toBe(path.join(home, ".orca", "logs"));
    expect(apartRoot).not.toBe(root);
  });

  it("gives a checkout that holds its own git directory and its linked worktree one log root, outside both", async () => {
    const checkout = tempDir();
    const gitDir = path.join(checkout, "gitdir");
    git(checkout, "init", "-q", "-b", "main", "--separate-git-dir", gitDir);
    git(checkout, "commit", "-q", "--allow-empty", "-m", "initial");
    const linked = path.join(tempDir(), "linked");
    git(checkout, "worktree", "add", "-q", "-b", "topic", linked);

    const fromLinked = await refreshLogRoot(exec, linked);
    const fromMain = await refreshLogRoot(exec, checkout);
    expect(fromLinked).toBe(fromMain);
    expect(path.dirname(fromMain)).toBe(path.join(home, ".orca", "logs"));
    // A session in the linked worktree records, and the main checkout's
    // `git add -A`, which stages its own git directory, finds no log.
    openMainRecording(fromLinked, { cwd: linked, session }).close();
    expect(fs.existsSync(path.join(gitDir, "orca"))).toBe(false);
    git(checkout, "add", "-A");
    expect(git(checkout, "diff", "--cached", "--name-only")).not.toMatch(
      /orca|jsonl/,
    );
  });

  it("leaves the session without a log root when the only places left are inside a checkout", async () => {
    // The home directory is the checkout, its git directory beside its files.
    git(home, "init", "-q", "--separate-git-dir", path.join(home, "cfg"));
    const elsewhere = tempDir();
    await refreshLogRoot(exec, elsewhere);
    expect(logRoot()).toBeDefined();
    await expect(refreshLogRoot(exec, home)).rejects.toThrow(
      /No place to record outside a checkout/,
    );
    expect(logRoot()).toBeUndefined();
    expect(fs.existsSync(path.join(home, ".orca"))).toBe(false);
  });

  it("resolves on first use for a load graph without the session wiring, and only then", async () => {
    const repo = createConventionalRepo();
    cleanups.push(repo.cleanup);
    expect(logRoot()).toBeUndefined();
    const root = await ensureLogRoot(exec, repo.root);
    expect(root).toBe(path.join(repo.root, ".git", "orca", "logs"));
    expect(logRoot()).toBe(root);
    // Already filled: git is not asked again, wherever the caller stands.
    const silent = {
      exec: async () => {
        throw new Error("asked again");
      },
    };
    expect(await ensureLogRoot(silent, tempDir())).toBe(root);
  });

  it("uses the home directory outside git, keyed by the starting directory", async () => {
    const a = tempDir();
    const b = tempDir();
    const rootA = await refreshLogRoot(exec, a);
    expect(path.dirname(rootA)).toBe(path.join(home, ".orca", "logs"));
    expect(await refreshLogRoot(exec, b)).not.toBe(rootA);
    expect(await refreshLogRoot(exec, a)).toBe(rootA);
    // And when git cannot be asked at all.
    const broken = {
      exec: async () => {
        throw new Error("no git");
      },
    };
    expect(await refreshLogRoot(broken, a)).toBe(rootA);
  });

  it("follows the common directory `/worktree init` renames, and keeps the session's own recording", async () => {
    const repo = createConventionalRepo();
    cleanups.push(repo.cleanup);
    setMainRecording("ignored-before-a-root");
    expect(logs.get()).toBeUndefined();
    const before = await refreshLogRoot(exec, repo.root);
    const running = openMainRecording(before, { cwd: repo.root, session });
    setMainRecording(running.id);

    const inspection = await inspectCheckout(exec, repo.root);
    if (inspection.kind !== "checkout") throw new Error("not a checkout");
    await convertToBare(exec, inspection.report);

    // The session stays at the old root: the switch was never taken.
    const after = await refreshLogRoot(exec, repo.root);
    expect(after).toBe(path.join(repo.root, ".bare", "orca", "logs"));
    expect(logs.get()).toEqual({ root: after, recording: running.id });
    // The recording that was open moved with the directory and still ends.
    running.event({
      type: "message_end",
      message: { role: "user", content: "after the move" },
    });
    running.close();
    expect(readRecordings(after, [running.id])).toMatchObject([
      { id: running.id, status: "completed" },
    ]);
    // A new one is created at the new place, and the new worktree is clean.
    const next = openMainRecording(after, { cwd: repo.root, session });
    next.close();
    expect(path.dirname(next.file)).toBe(after);
    expect(fs.statSync(path.join(repo.root, ".git")).isFile()).toBe(true);
    expect(
      git(path.join(repo.root, "main"), "status", "--porcelain", "--ignored"),
    ).not.toMatch(/orca\/logs|jsonl/);
  });
});
