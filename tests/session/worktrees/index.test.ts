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
import type { CommandDefinition } from "../../../src/core/modal/api.ts";
import { registerCommand } from "../../../src/core/modal/api.ts";
import { targetOf } from "../../../src/core/modal/room.ts";
import worktreeExtension from "../../../src/session/worktrees/index.ts";
import { store as worktrees } from "../../../src/session/worktrees/store.ts";
import {
  type BareRepo,
  createBareRepo,
  exec,
  git,
  setSharedConfig,
} from "../../core/worktree/fixture.ts";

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
    registerEntryRenderer: (type: string) => {
      calls.push(["registerEntryRenderer", type]);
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
  it("registers the commands, the flag, :worktree, :wt, the notices, and the session_start hook", () => {
    const { calls, sendUserMessage } = fakePi();
    expect(calls).toEqual([
      ["registerCommand", "worktree"],
      ["registerCommand", "commit"],
      ["registerFlag", "worktree"],
      ["registerEntryRenderer", "worktree:notice"],
      ["on", "session_start"],
    ]);
    for (const name of ["worktree", "wt"]) {
      expect(() => registerCommand({ name, execute: () => {} })).toThrow(
        /already registered/,
      );
    }
    modalCommand("worktree").execute(
      "switch main",
      ctxAt("/x"),
      targetOf(undefined, () => {}),
    );
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "/worktree switch main",
      { expandPromptTemplates: true },
    );
  });
  it("hands :worktree and :wt the /worktree verb table, help included, with no leading argument", () => {
    const { sendUserMessage } = fakePi();
    for (const name of ["worktree", "wt"]) {
      const table = modalCommand(name).verbs?.();
      expect(table?.names).toEqual([
        "switch",
        "default",
        "add",
        "remove",
        "merge",
        "init",
        "help",
      ]);
      expect(table?.leadingArgument).toBeUndefined();
    }
    modalCommand("wt").execute(
      "switch main",
      ctxAt("/x"),
      targetOf(undefined, () => {}),
    );
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "/worktree switch main",
      { expandPromptTemplates: true },
    );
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
    setSharedConfig(repo.commonDir, "orca.defaultWorktree", "main");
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
    setSharedConfig(repo.commonDir, "orca.defaultWorktree", "feature");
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
    setSharedConfig(repo.commonDir, "orca.defaultWorktree", "main");
    setSharedConfig(repo.commonDir, "orca.worktree.autoSwitch", "false");
    const { handler, sendUserMessage } = fakePi();
    await handler(
      { type: "session_start", reason: "startup" },
      ctxAt(repo.root),
    );
    vi.runAllTimers();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("honors --worktree from anywhere in the layout, autoSwitch notwithstanding", async () => {
    setSharedConfig(repo.commonDir, "orca.worktree.autoSwitch", "false");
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
