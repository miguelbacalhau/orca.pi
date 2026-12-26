import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  repositoryKey,
  setMainRecording,
  store,
} from "../../../src/session/agents/logs.ts";
import {
  createBareRepo,
  createConventionalRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";
import { logRootOf } from "../../log-root.ts";

const cleanups: Array<() => void> = [];
const previousHome = process.env.HOME;
let home: string;
/** Where the log roots are: the agent directory of this file. */
const roots = () =>
  path.join(process.env.PI_CODING_AGENT_DIR ?? "", "sessions", "orca");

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
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const session = { id: "pi-1", reason: "startup" };

describe("refreshLogRoot", () => {
  it("is undefined until resolved, then beside Pi's sessions under the name the repository remembers", async () => {
    expect(logRoot()).toBeUndefined();
    expect(repositoryKey()).toBeUndefined();
    const repo = createConventionalRepo();
    cleanups.push(repo.cleanup);
    const root = await refreshLogRoot(exec, repo.root);
    expect(root).toBe(logRootOf(path.join(repo.root, ".git")));
    expect(path.dirname(root)).toBe(roots());
    expect(logRoot()).toBe(root);
    // What names the repository is its own place, as before.
    expect(repositoryKey()).toBe(path.join(repo.root, ".git", "orca", "logs"));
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
    expect(fs.statSync(fromMain).mode & 0o777).toBe(0o700);
    expect(fs.statSync(recording.file).mode & 0o777).toBe(0o600);
  });

  it("gives the bare layout's worktrees and its root one log root", async () => {
    const repo = createBareRepo();
    cleanups.push(repo.cleanup);
    const expected = await refreshLogRoot(exec, repo.main);
    expect(expected).toBe(logRootOf(repo.commonDir));
    expect(await refreshLogRoot(exec, repo.feature)).toBe(expected);
    expect(await refreshLogRoot(exec, repo.root)).toBe(expected);
  });

  it("writes no name into a git directory that its checkout holds, nor into one apart from it", async () => {
    const checkout = tempDir();
    git(
      checkout,
      "init",
      "-q",
      "--separate-git-dir",
      path.join(checkout, "gitdir"),
    );
    const root = await refreshLogRoot(exec, checkout);
    expect(path.dirname(root)).toBe(roots());
    expect(path.basename(root)).toMatch(/^gitdir-[0-9a-f]{12}$/);
    expect(path.dirname(repositoryKey() ?? "")).toBe(
      path.join(home, ".orca", "logs"),
    );
    openMainRecording(root, { cwd: checkout, session }).close();
    expect(fs.existsSync(path.join(checkout, "gitdir", "orca"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".orca"))).toBe(false);
    // A git directory apart from its checkout does not say where that
    // checkout is, so a linked worktree could not rule it out: nothing of
    // ours is written there either, from wherever it is asked for.
    const apart = tempDir();
    const gitDir = path.join(tempDir(), "apart.git");
    git(apart, "init", "-q", "--separate-git-dir", gitDir);
    const apartRoot = await refreshLogRoot(exec, apart);
    expect(path.basename(apartRoot)).toMatch(/^apart-[0-9a-f]{12}$/);
    expect(fs.existsSync(path.join(gitDir, "orca"))).toBe(false);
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
    expect(path.dirname(fromMain)).toBe(roots());
    // A session in the linked worktree records, and the main checkout's
    // `git add -A`, which stages its own git directory, finds no log.
    openMainRecording(fromLinked, { cwd: linked, session }).close();
    expect(fs.existsSync(path.join(gitDir, "orca"))).toBe(false);
    git(checkout, "add", "-A");
    expect(git(checkout, "diff", "--cached", "--name-only")).not.toMatch(
      /orca|jsonl/,
    );
  });

  it("records in the repository's own place when the agent directory is inside a checkout, and nowhere when that is too", async () => {
    const repo = createConventionalRepo();
    cleanups.push(repo.cleanup);
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(repo.root, "agent"));
    const own = path.join(repo.root, ".git", "orca", "logs");
    expect(await refreshLogRoot(exec, repo.root)).toBe(own);
    expect(repositoryKey()).toBe(own);
    // The home directory is the checkout, its git directory beside its
    // files, and the agent directory is in it.
    git(home, "init", "-q", "--separate-git-dir", path.join(home, "cfg"));
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, ".pi", "agent"));
    await expect(refreshLogRoot(exec, home)).rejects.toThrow(
      /No place to record outside a checkout/,
    );
    expect(logRoot()).toBeUndefined();
    expect(repositoryKey()).toBeUndefined();
    expect(fs.existsSync(path.join(home, ".orca"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".pi"))).toBe(false);
  });

  it("resolves on first use for a load graph without the session wiring, and only then", async () => {
    const repo = createConventionalRepo();
    cleanups.push(repo.cleanup);
    expect(logRoot()).toBeUndefined();
    const root = await ensureLogRoot(exec, repo.root);
    expect(root).toBe(logRootOf(path.join(repo.root, ".git")));
    expect(logRoot()).toBe(root);
    // Already filled: git is not asked again, wherever the caller stands.
    const silent = {
      exec: async () => {
        throw new Error("asked again");
      },
    };
    expect(await ensureLogRoot(silent, tempDir())).toBe(root);
  });

  it("is named by the starting directory outside git", async () => {
    const a = tempDir();
    const b = tempDir();
    const rootA = await refreshLogRoot(exec, a);
    expect(path.dirname(rootA)).toBe(roots());
    expect(path.dirname(repositoryKey() ?? "")).toBe(
      path.join(home, ".orca", "logs"),
    );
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

  it("stays where it is when `/git worktree init` renames the common directory, and keeps the session's own recording", async () => {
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
    expect(after).toBe(before);
    expect(logs.get()).toEqual({
      root: after,
      place: path.join(repo.root, ".bare", "orca", "logs"),
      recording: running.id,
    });
    // The recording that was open is with the rest and still ends.
    running.event({
      type: "message_end",
      message: { role: "user", content: "after the move" },
    });
    running.close();
    expect(readRecordings(after, [running.id])).toMatchObject([
      { id: running.id, status: "completed" },
    ]);
    // A new one is created beside it, and the new worktree is clean.
    const next = openMainRecording(after, { cwd: repo.root, session });
    next.close();
    expect(path.dirname(next.file)).toBe(after);
    expect(fs.statSync(path.join(repo.root, ".git")).isFile()).toBe(true);
    expect(
      git(path.join(repo.root, "main"), "status", "--porcelain", "--ignored"),
    ).not.toMatch(/orca\/logs|jsonl/);
  });
});
