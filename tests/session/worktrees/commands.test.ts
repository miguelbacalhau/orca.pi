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
import { openMainRecording } from "../../../src/core/subagents/api.ts";
import { scratchName } from "../../../src/core/worktree/api.ts";
import {
  refreshLogRoot,
  repositoryKey,
  spawnOptions,
} from "../../../src/session/agents/api.ts";
import {
  runCommitCommand,
  runWorktreeCommand,
  WORKTREE_USAGE,
  worktreeArgumentCompletions,
} from "../../../src/session/worktrees/commands.ts";
import { sessionDirFor } from "../../../src/session/worktrees/session.ts";
import {
  refreshWorktrees,
  store as worktrees,
} from "../../../src/session/worktrees/store.ts";
import type { ReplacedSessionContext } from "../../../src/session/worktrees/switch.ts";
import {
  type BareRepo,
  commitFile,
  createAgentDir,
  createBareRepo,
  createConventionalRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";
import { logRootOf } from "../../log-root.ts";

/**
 * `/commit` drafts through `core/subagents`, which spawns a real child `pi`.
 * No test may spawn one: the drafter answers at once, after `during`, which
 * stands for what happens in the checkout while it reads.
 */
const drafting = vi.hoisted(() => ({
  during: undefined as (() => unknown) | undefined,
}));
vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  spawnAgent: () => ({
    wait: async () => {
      drafting.during?.();
      return {
        status: "completed",
        value: { message: "feat: drafted\n\nwhy" },
      };
    },
  }),
}));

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
      scratch: [],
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

  it("offers the verbs, then worktree names from the store", async () => {
    expect(await values("")).toEqual([
      "switch",
      "default",
      "add",
      "remove",
      "merge",
      "init",
      "help",
    ]);
    expect(await values("init ")).toEqual([]);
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
    // With the store empty there are no names to offer.
    worktrees.set(undefined);
    expect(await values("switch ")).toEqual([]);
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
    appendEntry.mockClear();
  });

  const appendEntry = vi.fn();
  const pi = { ...exec, appendEntry } as unknown as ExtensionAPI;
  /** The transcript entry a git-voiced worktree notice appends. */
  const notice = (text: unknown, level = "info") => [
    "worktree:notice",
    { level, text },
  ];

  /** A TUI command context over `cwd` whose dialogs answer from `answers`. */
  function fakeCtx(cwd: string, answers: boolean[] = []) {
    const notify = vi.fn();
    const confirm = vi.fn(
      async (_title: string, _message: string) => answers.shift() ?? false,
    );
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
      ui: { notify, confirm, setWidget: () => {} },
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
      ["remove a b", "remove: takes at most one worktree name, and --discard"],
      [
        "remove a --force",
        "remove: takes at most one worktree name, and --discard",
      ],
      ["merge", "merge: needs a source worktree"],
      ["merge a onto b", "merge: usage: merge <name> [into <name>]"],
      ["init a b c", "init: usage: init [--convert | <url> [<path>]]"],
      ["init --convert url", "init: usage: init [--convert | <url> [<path>]]"],
    ]) {
      await runWorktreeCommand(pi, ctx, line);
      const row = WORKTREE_USAGE.split("\n").find((usage) =>
        usage.startsWith(`/worktree ${error.split(":")[0]} `),
      );
      expect(notify, line).toHaveBeenLastCalledWith(
        `${error}\n${row?.replace(/ {2,}/, "  ")}`,
        "error",
      );
    }
    await runWorktreeCommand(pi, ctx, "bogus");
    expect(notify).toHaveBeenLastCalledWith(
      'Unknown verb "bogus". Verbs: switch, default, add, remove, merge, init, help',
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
    expect(appendEntry).toHaveBeenLastCalledWith(
      ...notice("Default worktree: main"),
    );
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

  it("leaves Orca's temporary checkouts out of what it offers, and reaches one named exactly", async () => {
    const name = scratchName("spike-k-s1-0badc0de");
    const kept = path.join(repo.root, name);
    git(repo.main, "worktree", "add", "-q", "--detach", kept);
    try {
      const { ctx, switchSession } = fakeCtx(repo.main);
      await expect(runWorktreeCommand(pi, ctx, "switch nope")).rejects.toThrow(
        /registered: (feature, main|main, feature)$/,
      );
      const snapshot = await refreshWorktrees(exec, repo.main);
      expect(snapshot?.entries.map((e) => e.name).sort()).toEqual([
        "feature",
        "main",
      ]);
      expect(snapshot?.scratch.map((e) => e.name)).toEqual([name]);
      for (const verb of ["switch", "remove", "merge", "default"])
        expect(await worktreeArgumentCompletions(`${verb} orca`)).toEqual([]);
      // Neither a default nor a merge target.
      for (const line of [`default ${name}`, `merge feature into ${name}`])
        await expect(runWorktreeCommand(pi, ctx, line)).rejects.toThrow(
          `unknown worktree "${name}"`,
        );
      // One kept on purpose is still the user's to enter and to remove.
      await runWorktreeCommand(pi, ctx, `switch ${name}`);
      expect(headerCwd(switchSession.mock.calls[0]?.[0] as string)).toBe(kept);
      await runWorktreeCommand(pi, ctx, `remove ${name}`);
      expect(fs.existsSync(kept)).toBe(false);
    } finally {
      if (fs.existsSync(kept))
        git(repo.main, "worktree", "remove", "--force", kept);
    }
  });

  it("adds a worktree, stays where it is, and says how to go there", async () => {
    const { ctx, notify, confirm, switchSession } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "add topic/a from main");
    expect(confirm).not.toHaveBeenCalled();
    expect(switchSession).not.toHaveBeenCalled();
    expect(appendEntry).toHaveBeenLastCalledWith(
      ...notice("Added topic-a on topic/a", "success"),
    );
    expect(notify).toHaveBeenLastCalledWith(
      "To work there: /worktree switch topic-a",
      "info",
    );
    expect(fs.existsSync(path.join(repo.root, "topic-a", "README.md"))).toBe(
      true,
    );
    expect(worktrees.get()?.entries.map((e) => e.name)).toContain("topic-a");

    await runWorktreeCommand(pi, fakeCtx(repo.main).ctx, "add topic/b");
    expect(fs.existsSync(path.join(repo.root, "topic-b"))).toBe(true);
  });

  it("provisions an added worktree, and still adds it when the script fails", async () => {
    commitFile(repo.main, ".gitignore", ".env\n");
    fs.mkdirSync(path.join(repo.root, ".orca", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".orca", "secrets", ".env"), "T=1\n");
    const setup = path.join(repo.root, ".orca", "setup");
    fs.writeFileSync(
      setup,
      'cat .env > "$ORCA_REPO_ROOT/ran-$ORCA_ARRIVAL" || exit 1\n',
    );
    const { ctx, notify, confirm } = fakeCtx(repo.main, [false]);
    await runWorktreeCommand(pi, ctx, "add topic/p from main");
    const added = path.join(repo.root, "topic-p");
    expect(fs.readlinkSync(path.join(added, ".env"))).toBe(
      "../.orca/secrets/.env",
    );
    expect(fs.readFileSync(path.join(repo.root, "ran-created"), "utf8")).toBe(
      "T=1\n",
    );
    expect(notify).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Set up topic-p in \d+ s, with a setup script that was edited by hand: \/orca doctor says more$/,
      ),
      "info",
    );

    fs.writeFileSync(setup, "echo broken >&2; exit 3\n");
    await runWorktreeCommand(pi, ctx, "add topic/q from main");
    expect(notify).toHaveBeenCalledWith(
      [
        "The setup script failed in topic-q (exit code 3).",
        "Its last output:",
        "  broken",
        "The worktree exists but may lack dependencies. /orca doctor setup makes the script again.",
      ].join("\n"),
      "warning",
    );
    expect(fs.existsSync(path.join(repo.root, "topic-q", "README.md"))).toBe(
      true,
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it("merges a worktree's branch into the default", async () => {
    const { ctx } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "merge feature");
    expect(appendEntry).toHaveBeenLastCalledWith(
      ...notice(expect.stringMatching(/^Merged feature into main/), "success"),
    );
    expect(fs.existsSync(path.join(repo.main, "feature.txt"))).toBe(true);
    await runWorktreeCommand(pi, ctx, "merge feature into main");
    expect(appendEntry).toHaveBeenLastCalledWith(
      ...notice("main already contains feature"),
    );
  });

  /** The head the store holds for the checkout named `name`. */
  const storedHead = (name: string) =>
    worktrees.get()?.entries.find((entry) => entry.name === name)?.head;

  it("refreshes the store after a merge moves the target's head", async () => {
    commitFile(repo.feature, "merge-refresh.txt", "x\n");
    const { ctx } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "merge feature");
    expect(storedHead("main")).toBe(git(repo.main, "rev-parse", "HEAD"));
  });

  it("commits with a drafted message only what it was drafted from, and keeps the message when that changed", async () => {
    const file = path.join(repo.feature, "drafted.txt");
    fs.writeFileSync(file, "one\n");
    git(repo.feature, "add", "drafted.txt");
    const head = git(repo.feature, "rev-parse", "HEAD");
    // Staged again while the drafter reads.
    drafting.during = () => {
      fs.writeFileSync(file, "two\n");
      git(repo.feature, "add", "drafted.txt");
    };
    const { ctx } = fakeCtx(repo.feature);
    await expect(runCommitCommand(pi, ctx, "")).rejects.toThrow(
      "Not committed: what is staged changed while the message was drafted. Nothing was staged or committed. /commit drafts one for what is there now.\nThe drafted message, to keep or to use with git commit:\nfeat: drafted\n\nwhy",
    );
    expect(git(repo.feature, "rev-parse", "HEAD")).toBe(head);
    // The branch is another by then: nothing lands there.
    drafting.during = () => git(repo.feature, "checkout", "-q", "-b", "aside");
    await expect(runCommitCommand(pi, ctx, "")).rejects.toThrow(
      "Not committed: this checkout is on aside now, not on feature/x while",
    );
    expect(git(repo.feature, "rev-parse", "HEAD")).toBe(head);
    git(repo.feature, "checkout", "-q", "feature/x");
    git(repo.feature, "branch", "-q", "-D", "aside");
    // Left alone, it is committed with the draft.
    drafting.during = undefined;
    await runCommitCommand(pi, ctx, "");
    expect(git(repo.feature, "log", "-1", "--format=%s")).toBe("feat: drafted");
    expect(git(repo.feature, "show", "HEAD:drafted.txt")).toBe("two");
  });

  it("commits with the given message and refreshes the store", async () => {
    await runWorktreeCommand(pi, fakeCtx(repo.feature).ctx, "default");
    const before = storedHead("feature");
    fs.writeFileSync(path.join(repo.feature, "commit-refresh.txt"), "x\n");
    await runCommitCommand(pi, fakeCtx(repo.feature).ctx, "chore: refresh");
    const head = git(repo.feature, "rev-parse", "HEAD");
    expect(head).not.toBe(before);
    expect(storedHead("feature")).toBe(head);
    expect(appendEntry).toHaveBeenLastCalledWith(
      ...notice(
        `Committed ${head.slice(0, 7)} (every pending change): chore: refresh`,
        "success",
      ),
    );
  });

  describe("/commit beside the session's recordings", () => {
    const cleanups: Array<() => void> = [];
    const previousHome = process.env.HOME;

    afterEach(() => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      for (const cleanup of cleanups.splice(0)) cleanup();
    });

    function tempDir(): string {
      const dir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "orca-commit-")),
      );
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      return dir;
    }

    /** A checkout with one commit and no ignore rules of any kind. */
    function checkout(...init: string[]): string {
      const root = tempDir();
      git(root, "init", "-q", "-b", "main", ...init);
      commitFile(root, "README.md", "# plain\n", "initial");
      expect(fs.existsSync(path.join(root, ".gitignore"))).toBe(false);
      return root;
    }

    /** Records a session and a turn of it where this session's logs go. */
    async function record(root: string): Promise<string> {
      const ctx = fakeCtx(root).ctx;
      await refreshLogRoot(pi, root);
      const { logRoot } = spawnOptions(ctx);
      const recording = openMainRecording(logRoot, {
        cwd: root,
        session: { id: "pi-1", reason: "startup" },
      });
      recording.event({
        type: "message_end",
        message: { role: "user", content: "commit this" },
      });
      // Still open while the commit runs, as a session's own recording is.
      cleanups.push(() => recording.close());
      expect(fs.existsSync(recording.file)).toBe(true);
      return recording.file;
    }

    const committed = (root: string): string[] =>
      git(root, "show", "--name-only", "--format=", "HEAD").split("\n");

    it("commits no log with nothing staged in an ordinary clone", async () => {
      const root = checkout();
      const file = await record(root);
      expect(path.dirname(file)).toBe(logRootOf(path.join(root, ".git")));
      fs.writeFileSync(path.join(root, "edit.txt"), "x\n");
      await runCommitCommand(pi, fakeCtx(root).ctx, "chore: edit");
      expect(committed(root)).toEqual(["edit.txt"]);
      expect(git(root, "status", "--porcelain", "--ignored")).toBe("");
    });

    it("commits no log with nothing staged when the git directory is inside the checkout", async () => {
      process.env.HOME = tempDir();
      const root = tempDir();
      git(
        root,
        "init",
        "-q",
        "-b",
        "main",
        "--separate-git-dir",
        path.join(root, "gitdir"),
      );
      commitFile(root, "README.md", "# plain\n", "initial");
      const file = await record(root);
      // `git add -A` stages what it finds under the checkout, that git
      // directory included, so nothing of ours is in it at all.
      expect(file.startsWith(root)).toBe(false);
      expect(fs.existsSync(path.join(root, "gitdir", "orca"))).toBe(false);
      fs.writeFileSync(path.join(root, "edit.txt"), "x\n");
      await runCommitCommand(pi, fakeCtx(root).ctx, "chore: edit");
      const names = committed(root);
      expect(names).toContain("edit.txt");
      expect(names.filter((name) => /orca|\.jsonl$/.test(name))).toEqual([]);
      const everything = fs.readdirSync(root, { recursive: true });
      expect(
        everything.filter((name) => String(name).endsWith(".jsonl")),
      ).toEqual([]);
    });

    it("commits no log when that git directory's name starts with two dots", async () => {
      process.env.HOME = tempDir();
      const root = tempDir();
      const gitDir = path.join(root, "..metadata");
      git(root, "init", "-q", "-b", "main", "--separate-git-dir", gitDir);
      commitFile(root, "README.md", "# plain\n", "initial");
      const file = await record(root);
      expect(file.startsWith(root)).toBe(false);
      expect(fs.existsSync(path.join(gitDir, "orca"))).toBe(false);
      fs.writeFileSync(path.join(root, "edit.txt"), "x\n");
      await runCommitCommand(pi, fakeCtx(root).ctx, "chore: edit");
      const names = committed(root);
      expect(names).toContain("edit.txt");
      expect(names.filter((name) => /orca|\.jsonl$/.test(name))).toEqual([]);
    });

    it("commits no log from the main checkout when a linked worktree's session recorded", async () => {
      process.env.HOME = tempDir();
      const root = tempDir();
      const gitDir = path.join(root, "gitdir");
      git(root, "init", "-q", "-b", "main", "--separate-git-dir", gitDir);
      commitFile(root, "README.md", "# plain\n", "initial");
      const linked = path.join(tempDir(), "linked");
      git(root, "worktree", "add", "-q", "-b", "topic", linked);
      // Git names the main checkout by its git directory, so the linked
      // worktree cannot see that the checkout holds it.
      const file = await record(linked);
      expect(file.startsWith(root)).toBe(false);
      expect(await refreshLogRoot(pi, root)).toBe(path.dirname(file));
      fs.writeFileSync(path.join(root, "edit.txt"), "x\n");
      await runCommitCommand(pi, fakeCtx(root).ctx, "chore: edit");
      const names = committed(root);
      expect(names).toContain("edit.txt");
      expect(names.filter((name) => /orca|\.jsonl$/.test(name))).toEqual([]);
    });
  });

  it("refuses to remove the default worktree", async () => {
    const { ctx } = fakeCtx(repo.feature);
    await expect(runWorktreeCommand(pi, ctx, "remove main")).rejects.toThrow(
      /default worktree/,
    );
    expect(fs.existsSync(repo.main)).toBe(true);
  });

  it("removes a worktree and its sessions, keeps its branch, and says so", async () => {
    const topicA = path.join(repo.root, "topic-a");
    const sessionDir = sessionDirFor(topicA, agent.dir);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "s.jsonl"), "{}\n");

    const { ctx, confirm } = fakeCtx(repo.main);
    await runWorktreeCommand(pi, ctx, "remove topic-a");
    expect(confirm).not.toHaveBeenCalled();
    expect(fs.existsSync(topicA)).toBe(false);
    expect(fs.existsSync(sessionDir)).toBe(false);
    expect(git(repo.commonDir, "branch", "--list", "topic/a")).toContain(
      "topic/a",
    );
    expect(appendEntry).toHaveBeenLastCalledWith(
      ...notice(
        "Removed topic-a and Pi's saved sessions of it\nBranch topic/a is kept. To delete it: git branch -d topic/a",
        "success",
      ),
    );
    expect(worktrees.get()?.entries.map((e) => e.name)).not.toContain(
      "topic-a",
    );
    expect(WORKTREE_USAGE).toMatch(
      /\/worktree remove \[<name>\] \[--discard\] +remove a worktree and Pi's saved sessions of it/,
    );
  });

  it("says of a clean worktree that commits of a repository of its own go with it, and removes it only with --discard", async () => {
    await runWorktreeCommand(pi, fakeCtx(repo.main).ctx, "add topic/sub");
    const dir = path.join(repo.root, "topic-sub");
    const source = path.join(repo.root, "sub-source");
    fs.mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    commitFile(source, "lib.txt", "lib\n");
    git(
      dir,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "--quiet",
      "add",
      source,
      "lib",
    );
    git(dir, "commit", "-q", "-m", "add lib");
    // Committed in there, the gitlink committed here: nothing is uncommitted.
    commitFile(path.join(dir, "lib"), "lib.txt", "next\n");
    git(dir, "commit", "-q", "-am", "move lib");
    expect(git(dir, "status", "--porcelain")).toBe("");
    const kept = fakeCtx(repo.main);
    await runWorktreeCommand(pi, kept.ctx, "remove topic-sub");
    expect(kept.notify).toHaveBeenLastCalledWith(
      [
        "Not removed: topic-sub has commits or a stash in a repository of its own that no remote of it has, which go with it (lib).",
        "/worktree remove topic-sub --discard removes it all the same, with Pi's saved sessions of this worktree and those commits.",
      ].join("\n"),
      "warning",
    );
    expect(fs.existsSync(dir)).toBe(true);
    await runWorktreeCommand(
      pi,
      fakeCtx(repo.main).ctx,
      "remove topic-sub --discard",
    );
    expect(fs.existsSync(dir)).toBe(false);
    expect(appendEntry).toHaveBeenLastCalledWith(
      ...notice(
        "Removed topic-sub and Pi's saved sessions of it and the commits that only its own repository had (lib)\nBranch topic/sub is kept. To delete it: git branch -d topic/sub",
        "success",
      ),
    );
  });

  it("keeps a worktree with uncommitted changes, names them, and removes it only with --discard", async () => {
    const topicB = path.join(repo.root, "topic-b");
    fs.writeFileSync(path.join(topicB, "wip.txt"), "wip\n");
    const sessionDir = sessionDirFor(topicB, agent.dir);
    fs.mkdirSync(sessionDir, { recursive: true });

    const kept = fakeCtx(repo.main);
    await runWorktreeCommand(pi, kept.ctx, "remove topic-b");
    expect(kept.confirm).not.toHaveBeenCalled();
    expect(kept.notify).toHaveBeenLastCalledWith(
      [
        "Not removed: topic-b has 1 uncommitted change, which removing it would discard (wip.txt).",
        "/worktree remove topic-b --discard removes it all the same, with Pi's saved sessions of this worktree.",
      ].join("\n"),
      "warning",
    );
    expect(fs.existsSync(topicB)).toBe(true);
    expect(fs.existsSync(sessionDir)).toBe(true);
    expect(appendEntry).not.toHaveBeenCalled();

    const removed = fakeCtx(repo.main);
    await runWorktreeCommand(pi, removed.ctx, "remove --discard topic-b");
    expect(fs.existsSync(topicB)).toBe(false);
    expect(git(repo.commonDir, "branch", "--list", "topic/b")).toContain(
      "topic/b",
    );
    expect(appendEntry).toHaveBeenLastCalledWith(
      ...notice(
        "Removed topic-b and Pi's saved sessions of it, and discarded its uncommitted changes\nBranch topic/b is kept. To delete it: git branch -d topic/b",
        "success",
      ),
    );
  });

  it("discards nothing that was written after the look unless --discard says so, and keeps the sessions then", async () => {
    const topicP = path.join(repo.root, "topic-p");
    const sessionDir = sessionDirFor(topicP, agent.dir);
    fs.mkdirSync(sessionDir, { recursive: true });
    // An editor saves a file between the look and git's removal.
    const racing = {
      ...pi,
      exec: (command: string, args: string[], options?: object) => {
        if (args.includes("worktree") && args.includes("remove")) {
          expect(args).not.toContain("--force");
          fs.writeFileSync(path.join(topicP, "late.txt"), "late\n");
        }
        return pi.exec(command, args, options);
      },
    } as unknown as ExtensionAPI;
    const { ctx } = fakeCtx(repo.main);
    await expect(
      runWorktreeCommand(racing, ctx, "remove topic-p"),
    ).rejects.toThrow(
      /^Not removed: git refused to remove topic-p, which changed while it was looked at \(.*\)\. Nothing was deleted\.\n\/worktree remove topic-p --discard removes it with whatever is uncommitted there, and Pi's saved sessions of it\.$/s,
    );
    expect(fs.readFileSync(path.join(topicP, "late.txt"), "utf8")).toBe(
      "late\n",
    );
    expect(fs.existsSync(sessionDir)).toBe(true);
    expect(appendEntry).not.toHaveBeenCalled();
    // A locked one is said to be locked, with or without the flag, which
    // git would not heed either.
    git(repo.commonDir, "worktree", "lock", topicP);
    for (const line of ["remove topic-p", "remove topic-p --discard"])
      await expect(runWorktreeCommand(pi, ctx, line)).rejects.toThrow(
        `Not removed: topic-p is locked, and git removes no locked worktree. Nothing was deleted.\ngit worktree unlock ${fs.realpathSync(topicP)} unlocks it.`,
      );
    expect(fs.existsSync(path.join(topicP, "late.txt"))).toBe(true);
    git(repo.commonDir, "worktree", "unlock", topicP);
  });

  it("stays in an active worktree with uncommitted changes, and carries --discard to the removal after it left", async () => {
    fs.writeFileSync(path.join(repo.feature, "wip.txt"), "wip\n");
    const kept = fakeCtx(repo.feature);
    await runWorktreeCommand(pi, kept.ctx, "remove");
    // Asked before it is left: the session stays with the changes.
    expect(kept.switchSession).not.toHaveBeenCalled();
    expect(kept.notify).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^Not removed: feature has 1 uncommitted change[\s\S]*\n\/worktree remove feature --discard removes it all the same/,
      ),
      "warning",
    );

    const { ctx, switchSession, nextSend } = fakeCtx(repo.feature);
    await runWorktreeCommand(pi, ctx, "remove --discard");
    expect(switchSession).toHaveBeenCalledOnce();
    expect(nextSend).toHaveBeenCalledWith(
      "/worktree remove feature --discard",
      {
        expandPromptTemplates: true,
      },
    );
    expect(fs.existsSync(repo.feature)).toBe(true);
    fs.rmSync(path.join(repo.feature, "wip.txt"));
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

  it("rejects the picker and init outside TUI mode", async () => {
    const { ctx } = fakeCtx(repo.main);
    (ctx as { mode: string }).mode = "print";
    await expect(runWorktreeCommand(pi, ctx, "")).rejects.toThrow(
      /requires TUI mode/,
    );
    await expect(runWorktreeCommand(pi, ctx, "init")).rejects.toThrow(
      /\/worktree init .*requires TUI mode/,
    );
  });

  describe("init", () => {
    const cleanups: Array<() => void> = [];
    afterEach(() => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    });

    function plain() {
      const plainRepo = createConventionalRepo();
      cleanups.push(plainRepo.cleanup);
      return plainRepo;
    }

    function tempDir(): string {
      const dir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "orca-init-")),
      );
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      return dir;
    }

    it("says so inside the layout already", async () => {
      const { ctx, notify, confirm } = fakeCtx(repo.main);
      await runWorktreeCommand(pi, ctx, "init");
      expect(notify).toHaveBeenLastCalledWith(
        `/worktree init: ${repo.root} is already a bare-repository worktree layout`,
        "info",
      );
      expect(confirm).not.toHaveBeenCalled();
    });

    it("relays an inspection refusal and rejects a url inside a repository", async () => {
      const plainRepo = plain();
      const { ctx, notify, confirm } = fakeCtx(plainRepo.root);
      await runWorktreeCommand(pi, ctx, "init https://example.com/x.git");
      expect(notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/^init: inside a repository: init converts it/),
        "error",
      );
      git(plainRepo.root, "checkout", "-q", "--detach");
      await runWorktreeCommand(pi, ctx, "init");
      expect(notify).toHaveBeenLastCalledWith(
        "/worktree init: HEAD is detached; check out a branch",
        "warning",
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(plainRepo.root, ".git", "HEAD"))).toBe(
        true,
      );
    });

    it("says what a conversion does and changes nothing without --convert", async () => {
      const plainRepo = plain();
      const before = fs.readdirSync(plainRepo.root).sort();
      const { ctx, notify, confirm, switchSession } = fakeCtx(plainRepo.root);
      await runWorktreeCommand(pi, ctx, "init");
      expect(confirm).not.toHaveBeenCalled();
      expect(notify.mock.calls).toEqual([
        [
          [
            `${plainRepo.root} is an ordinary repository on main with 3 untracked files. Nothing was changed.`,
            "/worktree init --convert turns it into a layout with a folder per branch:",
            `  ${plainRepo.root}/.bare   the repository (today's .git)`,
            `  ${plainRepo.root}/.git    a file that points to .bare`,
            `  ${plainRepo.root}/main   the worktree of main, with the 3 untracked files moved in`,
            "The files of today stay where they are; once it is done it says how to delete them.",
          ].join("\n"),
          "info",
        ],
      ]);
      expect(fs.readdirSync(plainRepo.root).sort()).toEqual(before);
      expect(fs.statSync(path.join(plainRepo.root, ".git")).isDirectory()).toBe(
        true,
      );
      expect(switchSession).not.toHaveBeenCalled();
      expect(worktrees.get()).toBeUndefined();
    });

    it("converts with --convert, deletes nothing, and prints the command that deletes the old files", async () => {
      const plainRepo = plain();
      // A name a shell would split.
      fs.writeFileSync(path.join(plainRepo.root, "it's here.txt"), "x\n");
      git(plainRepo.root, "add", "it's here.txt");
      git(plainRepo.root, "commit", "-q", "-m", "odd name");
      const { ctx, notify, confirm, switchSession } = fakeCtx(plainRepo.root);
      await runWorktreeCommand(pi, ctx, "init --convert");
      expect(confirm).not.toHaveBeenCalled();
      expect(appendEntry.mock.calls).toEqual([
        notice(
          "Converted: main is a clean worktree of main with 3 untracked files moved in",
          "success",
        ),
      ]);
      const at = (name: string) => path.join(plainRepo.root, name);
      expect(notify.mock.calls).toEqual([
        [
          [
            `The old files are still at ${plainRepo.root}. Everything in them is in main too. To delete them:`,
            `  rm -rf -- ${at(".gitignore")} ${at("README.md")} '${plainRepo.root}/it'\\''s here.txt' ${at("scratch")} ${at("src")}`,
          ].join("\n"),
          "info",
        ],
        [
          "New worktrees get no setup yet: /orca init works out a setup script",
          "info",
        ],
        ["To work there: /worktree switch main", "info"],
      ]);
      expect(fs.readdirSync(plainRepo.root).sort()).toEqual([
        ".bare",
        ".git",
        ".gitignore",
        "README.md",
        "it's here.txt",
        "main",
        "scratch",
        "src",
      ]);
      expect(switchSession).not.toHaveBeenCalled();
      expect(worktrees.get()?.default).toBe(path.join(plainRepo.root, "main"));
      expect(
        fs.existsSync(path.join(plainRepo.root, "main", "scratch", "my notes")),
      ).toBe(true);
    });

    it("keeps the session's log root over the conversion, and follows the repository's own place", async () => {
      // The children that record across it run in the entry's suite, where
      // the agents module is wired beside this one.
      const plainRepo = plain();
      const { ctx } = fakeCtx(plainRepo.root);
      const before = await refreshLogRoot(pi, plainRepo.root);
      expect(before).toBe(logRootOf(path.join(plainRepo.root, ".git")));
      expect(repositoryKey()).toBe(
        path.join(plainRepo.root, ".git", "orca", "logs"),
      );
      await runWorktreeCommand(pi, ctx, "init --convert");
      expect(spawnOptions(ctx).logRoot).toBe(before);
      expect(repositoryKey()).toBe(
        path.join(plainRepo.root, ".bare", "orca", "logs"),
      );
      // The pointer file took `.git`'s place: nothing was recreated there.
      expect(fs.statSync(path.join(plainRepo.root, ".git")).isFile()).toBe(
        true,
      );
    });

    it("prints no command to delete with when something is there that neither git nor the conversion knows", async () => {
      const plainRepo = plain();
      // It appears after the checkout was looked at: the setup script leaves it.
      fs.mkdirSync(path.join(plainRepo.root, ".orca"));
      fs.writeFileSync(
        path.join(plainRepo.root, ".orca", "setup"),
        'touch "$ORCA_REPO_ROOT/stray.txt"\n',
      );
      const { ctx, notify } = fakeCtx(plainRepo.root);
      await runWorktreeCommand(pi, ctx, "init --convert");
      const said = notify.mock.calls.map((call) => String(call[0]));
      expect(said).toContain(
        [
          `The old files are still at ${plainRepo.root}, and nothing was deleted. Check before you delete any of them:`,
          "  stray.txt is neither a file git tracked nor one that was moved",
        ].join("\n"),
      );
      expect(said.join("\n")).not.toContain("rm -rf");
      expect(said.join("\n")).not.toContain("Everything in them is in");
      expect(fs.existsSync(path.join(plainRepo.root, "README.md"))).toBe(true);
    });

    it("prints no command to delete with when a file was written into a tracked folder meanwhile", async () => {
      const plainRepo = plain();
      fs.mkdirSync(path.join(plainRepo.root, "docs"));
      fs.writeFileSync(path.join(plainRepo.root, "docs", "a.md"), "a\n");
      git(plainRepo.root, "add", "docs");
      git(plainRepo.root, "commit", "-q", "-m", "docs");
      // Written while the worktree is provisioned, under a name git tracks.
      fs.mkdirSync(path.join(plainRepo.root, ".orca"));
      fs.writeFileSync(
        path.join(plainRepo.root, ".orca", "setup"),
        // And a tracked file made runnable there, its bytes as they were.
        'echo new > "$ORCA_REPO_ROOT/docs/new.md"\nchmod +x "$ORCA_REPO_ROOT/docs/a.md"\n',
      );
      const { ctx, notify } = fakeCtx(plainRepo.root);
      await runWorktreeCommand(pi, ctx, "init --convert");
      const said = notify.mock.calls.map((call) => String(call[0]));
      expect(said).toContain(
        [
          `The old files are still at ${plainRepo.root}, and nothing was deleted. Check before you delete any of them:`,
          "  docs/a.md is not in main as it is here",
          "  docs/new.md is not in main as it is here",
        ].join("\n"),
      );
      expect(said.join("\n")).not.toContain("rm -rf");
    });

    it("needs a url outside a repository, and clones one that is given", async () => {
      const dir = tempDir();
      const none = fakeCtx(dir);
      await runWorktreeCommand(pi, none.ctx, "init");
      expect(none.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(
          /^init: not inside a repository: init needs a url/,
        ),
        "error",
      );
      expect(fs.readdirSync(dir)).toEqual([]);

      const accepted = fakeCtx(dir);
      await runWorktreeCommand(
        pi,
        accepted.ctx,
        `init ${repo.commonDir} cloned`,
      );
      const root = path.join(dir, "cloned");
      expect(accepted.confirm).not.toHaveBeenCalled();
      expect(appendEntry).toHaveBeenCalledWith(
        ...notice(
          `Cloned into ${root}: main checks out main, the default`,
          "success",
        ),
      );
      // The session is beside the layout, where /worktree switch finds nothing.
      expect(accepted.notify).toHaveBeenLastCalledWith(
        `To work there, start Pi in ${path.join(root, "main")}`,
        "info",
      );
      expect(fs.existsSync(path.join(root, "main", "README.md"))).toBe(true);
      expect(worktrees.get()?.root).toBe(root);
      expect(accepted.switchSession).not.toHaveBeenCalled();
    });
  });
});
