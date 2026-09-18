import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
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
import { registerCommand } from "../../../src/core/modal/api.ts";
import type { CommandDefinition } from "../../../src/core/modal/types.ts";
import { worktrees } from "../../../src/core/worktree/api.ts";
import { setSharedConfig } from "../../../src/core/worktree/git.ts";
import worktreeExtension from "../../../src/core/worktree/index.ts";
import { type BareRepo, createBareRepo, exec, git } from "./fixture.ts";

const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");
const DISPATCH_KEY = Symbol.for("orca.pi/alias/wt");

type SessionStartHandler = (
  event: SessionStartEvent,
  ctx: ExtensionContext,
) => Promise<void>;

/** A recording `pi` over the fixture's real git, with the flag value given. */
function fakePi(flag?: string) {
  const calls: Array<[string, string]> = [];
  let handler: SessionStartHandler | undefined;
  const sendUserMessage = vi.fn();
  const pi = {
    exec: exec.exec,
    registerCommand: (name: string) => {
      calls.push(["registerCommand", name]);
    },
    registerFlag: (name: string) => {
      calls.push(["registerFlag", name]);
    },
    getFlag: () => flag,
    on: (event: string, registered: unknown) => {
      calls.push(["on", event]);
      if (event === "session_start") {
        handler = registered as SessionStartHandler;
      }
    },
    sendUserMessage,
  } as unknown as ExtensionAPI;
  worktreeExtension(pi);
  if (handler === undefined) {
    throw new Error("no session_start handler registered");
  }
  return { pi, calls, handler, sendUserMessage };
}

const ctxAt = (cwd: string): ExtensionContext =>
  ({ cwd, mode: "tui" }) as unknown as ExtensionContext;

/** The `:name` command as the modal registry holds it. */
function modalCommand(name: string): CommandDefinition {
  const registry = (
    globalThis as Record<
      symbol,
      { commands: Map<string, CommandDefinition> } | undefined
    >
  )[REGISTRY_KEY];
  const command = registry?.commands.get(name);
  if (command === undefined) throw new Error(`:${name} is not registered`);
  return command;
}
const wtCommand = () => modalCommand("wt");

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[REGISTRY_KEY];
  delete holder[DISPATCH_KEY];
  delete holder[Symbol.for("orca.pi/alias/worktree")];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  worktrees.set(undefined);
});

describe("worktree wiring", () => {
  it("registers the commands, the flag, the session_start hook, :worktree, and :wt", () => {
    const { calls, sendUserMessage } = fakePi();
    expect(calls).toEqual([
      ["registerCommand", "worktree"],
      ["registerCommand", "commit"],
      ["registerFlag", "worktree"],
      ["on", "session_start"],
    ]);
    for (const name of ["worktree", "wt"]) {
      expect(() => registerCommand({ name, execute: () => {} })).toThrow(
        /already registered/,
      );
    }
    modalCommand("worktree").execute("switch main", ctxAt("/x"));
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "/worktree switch main",
      { expandPromptTemplates: true },
    );
  });

  it("survives a second wiring in the same process and dispatches through the live pi", () => {
    const first = fakePi();
    const second = fakePi();
    // The registry kept the first definition; both wirings must be able to
    // run, and the command reads whichever dispatcher was installed last.
    expect(() => fakePi()).not.toThrow();
    const third = fakePi();
    wtCommand().execute("", ctxAt("/x"));
    wtCommand().execute(" default main ", ctxAt("/x"));
    expect(third.sendUserMessage.mock.calls).toEqual([
      ["/worktree", { expandPromptTemplates: true }],
      ["/worktree default main", { expandPromptTemplates: true }],
    ]);
    expect(first.sendUserMessage).not.toHaveBeenCalled();
    expect(second.sendUserMessage).not.toHaveBeenCalled();
  });

  it("fails loudly when :wt runs with no dispatcher installed", () => {
    fakePi();
    delete (globalThis as Record<symbol, unknown>)[DISPATCH_KEY];
    expect(() => wtCommand().execute("", ctxAt("/x"))).toThrow(/no dispatcher/);
  });
});

describe("session_start", () => {
  let repo: BareRepo;

  beforeAll(() => {
    repo = createBareRepo();
  });

  afterAll(() => {
    repo.cleanup();
  });

  const unsetConfig = (key: string): void => {
    try {
      git(
        repo.commonDir,
        "config",
        "--file",
        `${repo.commonDir}/config`,
        "--unset",
        key,
      );
    } catch {
      // already unset
    }
  };

  afterEach(() => {
    unsetConfig("orca.defaultWorktree");
    unsetConfig("orca.worktree.autoSwitch");
  });

  it("fills the store from git on every reason and switches nothing inside a worktree", async () => {
    const { handler, sendUserMessage } = fakePi();
    for (const reason of [
      "startup",
      "reload",
      "new",
      "resume",
      "fork",
    ] as const) {
      worktrees.set(undefined);
      await handler({ type: "session_start", reason }, ctxAt(repo.main));
      expect(worktrees.get()?.active).toBe(repo.main);
    }
    vi.runAllTimers();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("never dispatches outside TUI mode", async () => {
    await setSharedConfig(exec, repo.commonDir, "orca.defaultWorktree", "main");
    const { handler, sendUserMessage } = fakePi();
    const ctx = {
      cwd: repo.root,
      mode: "print",
    } as unknown as ExtensionContext;
    await handler({ type: "session_start", reason: "startup" }, ctx);
    vi.runAllTimers();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(worktrees.get()?.default).toBe(repo.main);
  });

  it("swallows a dispatch against a runtime that is already gone", async () => {
    const { handler, sendUserMessage } = fakePi();
    sendUserMessage.mockImplementation(() => {
      throw new Error("This extension ctx is stale");
    });
    await handler(
      { type: "session_start", reason: "startup" },
      ctxAt(repo.root),
    );
    expect(() => vi.runAllTimers()).not.toThrow();
    expect(sendUserMessage).toHaveBeenCalledOnce();
  });

  it("leaves the store empty outside a bare layout", async () => {
    const { handler, sendUserMessage } = fakePi();
    await handler({ type: "session_start", reason: "startup" }, ctxAt("/"));
    vi.runAllTimers();
    expect(worktrees.get()).toBeUndefined();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("opens the picker at the bare root when no default is set", async () => {
    const { handler, sendUserMessage } = fakePi();
    await handler(
      { type: "session_start", reason: "startup" },
      ctxAt(repo.root),
    );
    expect(sendUserMessage).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(sendUserMessage).toHaveBeenCalledWith("/worktree", {
      expandPromptTemplates: true,
    });
  });

  it("switches to the default at the bare root, on startup only", async () => {
    await setSharedConfig(
      exec,
      repo.commonDir,
      "orca.defaultWorktree",
      "feature",
    );
    const { handler, sendUserMessage } = fakePi();
    await handler(
      { type: "session_start", reason: "reload" },
      ctxAt(repo.root),
    );
    vi.runAllTimers();
    expect(sendUserMessage).not.toHaveBeenCalled();
    await handler(
      { type: "session_start", reason: "startup" },
      ctxAt(repo.root),
    );
    vi.runAllTimers();
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "/worktree switch feature",
      { expandPromptTemplates: true },
    );
  });

  it("stays put when orca.worktree.autoSwitch is off", async () => {
    await setSharedConfig(exec, repo.commonDir, "orca.defaultWorktree", "main");
    await setSharedConfig(
      exec,
      repo.commonDir,
      "orca.worktree.autoSwitch",
      "false",
    );
    const { handler, sendUserMessage } = fakePi();
    await handler(
      { type: "session_start", reason: "startup" },
      ctxAt(repo.root),
    );
    vi.runAllTimers();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("honors --worktree from anywhere in the layout, autoSwitch notwithstanding", async () => {
    await setSharedConfig(
      exec,
      repo.commonDir,
      "orca.worktree.autoSwitch",
      "false",
    );
    const { handler, sendUserMessage } = fakePi("feature");
    await handler(
      { type: "session_start", reason: "startup" },
      ctxAt(repo.main),
    );
    vi.runAllTimers();
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "/worktree switch feature",
      { expandPromptTemplates: true },
    );
  });
});
