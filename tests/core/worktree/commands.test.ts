import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { worktrees } from "../../../core/worktree/api.ts";
import {
  runWorktreeCommand,
  WORKTREE_USAGE,
  worktreeArgumentCompletions,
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

describe("worktreeArgumentCompletions", () => {
  const entry = (p: string, branch: string | undefined) => ({
    path: p,
    name: p.slice(p.lastIndexOf("/") + 1),
    head: "aaa111",
    branch,
    locked: false,
    lockedReason: undefined,
  });

  beforeEach(() => {
    worktrees.set({
      root: "/r",
      commonDir: "/r/.bare",
      active: "/r/feature",
      default: "/r/main",
      entries: [
        entry("/r/main", "main"),
        entry("/r/feature", "feature/x"),
        entry("/r/topic-a", undefined),
      ],
    });
  });

  afterEach(() => {
    worktrees.set(undefined);
  });

  const values = async (prefix: string) =>
    (await worktreeArgumentCompletions(prefix)).map((item) => item.value);

  /** The whole line after pi's provider applies each suggestion. */
  async function completed(line: string): Promise<string[]> {
    const provider = new CombinedAutocompleteProvider(
      [
        {
          name: "worktree",
          getArgumentCompletions: worktreeArgumentCompletions,
        },
      ],
      process.cwd(),
    );
    const suggestions = await provider.getSuggestions([line], 0, line.length, {
      signal: new AbortController().signal,
    });
    if (suggestions === null) return [];
    return suggestions.items.map(
      (item) =>
        provider.applyCompletion(
          [line],
          0,
          line.length,
          item,
          suggestions.prefix,
        ).lines[0] ?? "",
    );
  }

  it("lists the usage with the picker as the bare form", () => {
    expect(WORKTREE_USAGE.split("\n")).toEqual([
      "/worktree switch <name>               switch to a worktree",
      "/worktree default [<name>]            show or set the default worktree",
      "/worktree add <branch> [from <ref>]   add a worktree for a branch",
      "/worktree remove [<name>]             remove a worktree",
      "/worktree merge <name> [into <name>]  merge a worktree's branch",
      "/worktree                             pick a worktree to switch to",
      "/worktree help                        this help",
    ]);
  });

  it("offers the verbs, then worktree names from the store", async () => {
    expect(await values("")).toEqual([
      "switch",
      "default",
      "add",
      "remove",
      "merge",
      "help",
    ]);
    expect(await values("switch ")).toEqual([
      "switch main",
      "switch feature",
      "switch topic-a",
    ]);
    expect(await worktreeArgumentCompletions("switch ma")).toEqual([
      { value: "switch main", label: "main", description: "main · default" },
    ]);
    expect(await worktreeArgumentCompletions("remove f")).toEqual([
      {
        value: "remove feature",
        label: "feature",
        description: "feature/x · active",
      },
    ]);
    expect(await values("default t")).toEqual(["default topic-a"]);
    expect(await values("switch main ")).toEqual([]);
  });

  it("offers the keyword and then a name for merge and add", async () => {
    expect(await values("merge feature ")).toEqual(["merge feature into"]);
    expect(await values("merge feature into ma")).toEqual([
      "merge feature into main",
    ]);
    expect(await values("merge feature onto ma")).toEqual([]);
    expect(await values("merge feature into main ")).toEqual([]);
    expect(await values("add topic/b ")).toEqual(["add topic/b from"]);
    expect(await values("add topic/b from ma")).toEqual([
      "add topic/b from main",
    ]);
  });

  it("offers nothing when the store is empty", async () => {
    worktrees.set(undefined);
    expect(await values("switch ")).toEqual([]);
  });

  it("completes the whole line through pi's own applyCompletion", async () => {
    expect(await completed("/worktree switch ma")).toEqual([
      "/worktree switch main",
    ]);
    expect(await completed("/worktree merge feature into ma")).toEqual([
      "/worktree merge feature into main",
    ]);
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
    expect(notify).toHaveBeenLastCalledWith(WORKTREE_USAGE, "info");
    expect(WORKTREE_USAGE).toContain("/worktree switch <name>");
    for (const [line, error] of [
      ["switch", "switch: takes exactly one worktree name"],
      ["switch a b", "switch: takes exactly one worktree name"],
      ["default a b", "default: takes at most one worktree name"],
      ["add", "add: needs a branch name"],
      ["add x to y", "add: usage: add <branch> [from <ref>]"],
      ["add x from", "add: usage: add <branch> [from <ref>]"],
      ["remove a b", "remove: takes at most one worktree name"],
      ["merge", "merge: needs a source worktree"],
      ["merge a onto b", "merge: usage: merge <name> [into <name>]"],
      ["bogus", 'unknown verb "bogus"'],
    ]) {
      await runWorktreeCommand(pi, ctx, line);
      expect(notify, line).toHaveBeenLastCalledWith(
        `${error}\n${WORKTREE_USAGE}`,
        "error",
      );
    }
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
