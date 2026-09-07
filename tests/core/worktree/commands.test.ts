import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { worktrees } from "../../../core/worktree/api.ts";
import {
  parseWorktreeArgs,
  runWorktreeCommand,
} from "../../../core/worktree/commands.ts";
import { sessionDirFor } from "../../../core/worktree/session.ts";
import type { ReplacedSessionContext } from "../../../core/worktree/switch.ts";
import {
  type BareRepo,
  createAgentDir,
  createBareRepo,
  exec,
  git,
} from "./fixture.ts";

describe("parseWorktreeArgs", () => {
  it("parses every subcommand", () => {
    expect(parseWorktreeArgs("")).toEqual({ kind: "pick" });
    expect(parseWorktreeArgs("  ")).toEqual({ kind: "pick" });
    expect(parseWorktreeArgs("switch main")).toEqual({
      kind: "switch",
      target: "main",
    });
    expect(parseWorktreeArgs("default")).toEqual({
      kind: "default",
      target: undefined,
    });
    expect(parseWorktreeArgs("default main")).toEqual({
      kind: "default",
      target: "main",
    });
    expect(parseWorktreeArgs("add feat/x")).toEqual({
      kind: "add",
      branch: "feat/x",
      from: undefined,
    });
    expect(parseWorktreeArgs("add feat/x from main")).toEqual({
      kind: "add",
      branch: "feat/x",
      from: "main",
    });
    expect(parseWorktreeArgs("remove")).toEqual({
      kind: "remove",
      target: undefined,
    });
    expect(parseWorktreeArgs("remove feat")).toEqual({
      kind: "remove",
      target: "feat",
    });
    expect(parseWorktreeArgs("merge feat")).toEqual({
      kind: "merge",
      source: "feat",
      into: undefined,
    });
    expect(parseWorktreeArgs("merge feat into main")).toEqual({
      kind: "merge",
      source: "feat",
      into: "main",
    });
    expect(parseWorktreeArgs("help")).toEqual({
      kind: "help",
      error: undefined,
    });
  });

  it("reports malformed input as help with an error", () => {
    for (const line of [
      "switch",
      "switch a b",
      "default a b",
      "add",
      "add x to y",
      "add x from",
      "remove a b",
      "merge",
      "merge a onto b",
      "bogus",
    ]) {
      const parsed = parseWorktreeArgs(line);
      expect(parsed.kind, line).toBe("help");
      if (parsed.kind === "help") expect(parsed.error, line).toBeDefined();
    }
  });
});

describe("runWorktreeCommand", () => {
  let repo: BareRepo;
  let agent: ReturnType<typeof createAgentDir>;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

  beforeAll(() => {
    repo = createBareRepo();
    agent = createAgentDir();
    // Every session file this suite writes lands under the temporary agent dir.
    process.env.PI_CODING_AGENT_DIR = agent.dir;
  });

  afterAll(() => {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
    repo.cleanup();
    agent.cleanup();
  });

  afterEach(() => {
    worktrees.set(undefined);
  });

  const pi = exec as unknown as ExtensionAPI;

  /** A TUI command context over `cwd` whose dialogs answer from `answers`. */
  function fakeCtx(cwd: string, answers: boolean[] = []) {
    const notify = vi.fn();
    const confirm = vi.fn(async () => answers.shift() ?? false);
    const nextNotify = vi.fn();
    const nextSend = vi.fn(async () => {});
    const switchSession = vi.fn(
      async (
        _file: string,
        options?: {
          withSession?: (next: ReplacedSessionContext) => Promise<void>;
        },
      ) => {
        await options?.withSession?.({
          ui: { notify: nextNotify },
          sendUserMessage: nextSend,
        } as unknown as ReplacedSessionContext);
        return { cancelled: false };
      },
    );
    const ctx = {
      cwd,
      mode: "tui",
      ui: { notify, confirm },
      sessionManager: { getSessionFile: () => undefined },
      waitForIdle: async () => {},
      switchSession,
    } as unknown as ExtensionCommandContext;
    return { ctx, notify, confirm, switchSession, nextNotify, nextSend };
  }

  const headerCwd = (file: string): string =>
    JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0] ?? "").cwd;

  it("prints usage for help and for malformed input without touching git", async () => {
    const { ctx, notify } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "help");
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining("/worktree switch <name>"),
      "info",
    );
    await runWorktreeCommand(pi, ctx, "switch");
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining("exactly one"),
      "error",
    );
    expect(worktrees.get()).toBeUndefined();
  });

  it("reports the reason outside a bare layout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-nogit-"));
    try {
      const { ctx, notify } = fakeCtx(dir);
      await runWorktreeCommand(pi, ctx, "default");
      expect(notify).toHaveBeenCalledWith(
        "/worktree: not inside a git repository",
        "warning",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows and sets the default, refreshing the store", async () => {
    const { ctx, notify } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "default");
    expect(notify).toHaveBeenLastCalledWith("No default worktree set", "info");
    await runWorktreeCommand(pi, ctx, "default main");
    expect(notify).toHaveBeenLastCalledWith("Default worktree: main", "info");
    expect(
      git(
        repo.commonDir,
        "config",
        "--file",
        path.join(repo.commonDir, "config"),
        "orca.defaultWorktree",
      ),
    ).toBe("main");
    expect(worktrees.get()?.default).toBe(repo.main);
    await runWorktreeCommand(pi, ctx, "default");
    expect(notify).toHaveBeenLastCalledWith("Default worktree: main", "info");
  });

  it("switches into a session file whose header names the target worktree", async () => {
    const { ctx, switchSession, nextNotify } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "switch feature/x");
    expect(switchSession).toHaveBeenCalledOnce();
    const file = switchSession.mock.calls[0]?.[0] as string;
    expect(path.dirname(file)).toBe(sessionDirFor(repo.feature, agent.dir));
    expect(headerCwd(file)).toBe(repo.feature);
    expect(nextNotify).toHaveBeenCalledWith("Switched to feature", "info");
  });

  it("does not switch into the active worktree or an unknown one", async () => {
    const { ctx, notify, switchSession } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "switch main");
    expect(notify).toHaveBeenLastCalledWith("Already in main", "info");
    await expect(runWorktreeCommand(pi, ctx, "switch nope")).rejects.toThrow(
      /unknown worktree "nope"/,
    );
    expect(switchSession).not.toHaveBeenCalled();
  });

  it("adds a worktree and switches only when confirmed", async () => {
    const { ctx, confirm, switchSession } = fakeCtx(repo.main, [false]);
    await runWorktreeCommand(pi, ctx, "add topic/a from main");
    expect(confirm).toHaveBeenCalledWith(
      "Worktree added",
      expect.stringContaining("topic-a"),
    );
    expect(switchSession).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(repo.root, "topic-a", "README.md"))).toBe(
      true,
    );
    expect(worktrees.get()?.entries.map((e) => e.name)).toContain("topic-a");

    const again = fakeCtx(repo.main, [true]);
    await runWorktreeCommand(pi, again.ctx, "add topic/b");
    expect(again.switchSession).toHaveBeenCalledOnce();
    expect(headerCwd(again.switchSession.mock.calls[0]?.[0] as string)).toBe(
      path.join(repo.root, "topic-b"),
    );
  });

  it("merges a worktree's branch into the default", async () => {
    const { ctx, notify } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "merge feature");
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Merged feature into main/),
      "info",
    );
    expect(fs.existsSync(path.join(repo.main, "feature.txt"))).toBe(true);
    await runWorktreeCommand(pi, ctx, "merge feature into main");
    expect(notify).toHaveBeenLastCalledWith(
      "main already contains feature",
      "info",
    );
  });

  it("refuses to remove the default worktree", async () => {
    const { ctx } = fakeCtx(repo.feature);
    await expect(runWorktreeCommand(pi, ctx, "remove main")).rejects.toThrow(
      /default worktree/,
    );
    expect(fs.existsSync(repo.main)).toBe(true);
  });

  it("removes a worktree, its sessions, and on request its branch", async () => {
    const topicA = path.join(repo.root, "topic-a");
    const sessionDir = sessionDirFor(topicA, agent.dir);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "s.jsonl"), "{}\n");

    const { ctx, notify } = fakeCtx(repo.main, [true]);
    await runWorktreeCommand(pi, ctx, "remove topic-a");
    expect(fs.existsSync(topicA)).toBe(false);
    expect(fs.existsSync(sessionDir)).toBe(false);
    expect(git(repo.commonDir, "branch", "--list", "topic/a")).toBe("");
    expect(notify).toHaveBeenLastCalledWith(
      "Removed topic-a and branch topic/a",
      "info",
    );
    expect(worktrees.get()?.entries.map((e) => e.name)).not.toContain(
      "topic-a",
    );
  });

  it("keeps a dirty worktree unless the discard is confirmed", async () => {
    const topicB = path.join(repo.root, "topic-b");
    fs.writeFileSync(path.join(topicB, "wip.txt"), "wip\n");

    const kept = fakeCtx(repo.main, [false]);
    await runWorktreeCommand(pi, kept.ctx, "remove topic-b");
    expect(kept.confirm).toHaveBeenCalledWith(
      "Uncommitted changes",
      expect.stringContaining("topic-b"),
    );
    expect(kept.notify).toHaveBeenLastCalledWith("Kept topic-b", "info");
    expect(fs.existsSync(topicB)).toBe(true);

    // Discard yes, delete branch no.
    const removed = fakeCtx(repo.main, [true, false]);
    await runWorktreeCommand(pi, removed.ctx, "remove topic-b");
    expect(fs.existsSync(topicB)).toBe(false);
    expect(git(repo.commonDir, "branch", "--list", "topic/b")).toContain(
      "topic/b",
    );
    expect(removed.notify).toHaveBeenLastCalledWith("Removed topic-b", "info");
  });

  it("leaves the active worktree for the default and re-dispatches the removal", async () => {
    const { ctx, switchSession, nextSend } = fakeCtx(repo.feature);
    await runWorktreeCommand(pi, ctx, "remove");
    expect(switchSession).toHaveBeenCalledOnce();
    expect(headerCwd(switchSession.mock.calls[0]?.[0] as string)).toBe(
      repo.main,
    );
    expect(nextSend).toHaveBeenCalledWith("/worktree remove feature", {
      expandPromptTemplates: true,
    });
    expect(fs.existsSync(repo.feature)).toBe(true);
  });

  it("rejects the picker outside TUI mode", async () => {
    const { ctx } = fakeCtx(repo.main);
    (ctx as { mode: string }).mode = "print";
    await expect(runWorktreeCommand(pi, ctx, "")).rejects.toThrow(
      /requires TUI mode/,
    );
  });
});
