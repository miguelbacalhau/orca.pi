import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatch,
  registerSlashAlias,
  registerViewCommand,
} from "../../../src/core/modal/alias.ts";
import type { VerbTable } from "../../../src/core/modal/api.ts";
import {
  commandByName,
  registerCommand,
} from "../../../src/core/modal/registry.ts";
import {
  attachRoomHost,
  detachRoomHost,
  inRoom,
  keyPressed,
  type Target,
  targetOf,
  typedSince,
  whenGiven,
} from "../../../src/core/modal/room.ts";

const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");
const anchor = (name: string) => Symbol.for(`orca.pi/alias/${name}`);

/** A `pi` that records what the alias sends into the session. */
function fakePi() {
  const sendUserMessage = vi.fn();
  return {
    pi: { sendUserMessage } as unknown as ExtensionAPI,
    sendUserMessage,
  };
}

const ctx = {} as ExtensionContext;
/** The line was typed in the hub. */
const hub = targetOf(undefined, () => {
  throw new Error("The alias has its own way there");
});

const holder = globalThis as Record<symbol, unknown>;
const WT_VERBS: VerbTable = { names: ["switch", "merge", "plain", "help"] };

/** The `/name` command as the registry holds it, or a throw. */
function alias(name: string) {
  const command = commandByName(name);
  if (command === undefined) throw new Error(`/${name} is not registered`);
  return command;
}

beforeEach(() => {
  delete holder[REGISTRY_KEY];
  delete holder[anchor("pr")];
  delete holder[anchor("wt")];
});

describe("registerSlashAlias", () => {
  it("calls a `run` in the hub while the key that gave the line is known, and hands a room the line", async () => {
    const { pi, sendUserMessage } = fakePi();
    const ran: unknown[] = [];
    registerSlashAlias(pi, {
      name: "wt",
      target: "worktree",
      description: "Worktrees",
      run: (args) => ran.push([args, typedSince(whenGiven())]),
    });
    inRoom(() => {
      // The next key came in the same batch.
      keyPressed();
      void alias("wt").execute(" open  a ", ctx, hub);
      dispatch("wt", "/worktree", hub);
    });
    expect(ran).toEqual([
      ["open  a", true],
      ["", true],
    ]);
    const deliver = vi.fn(async () => true);
    dispatch("wt", "/worktree open a", { deliver });
    expect(deliver).toHaveBeenCalledWith(
      "/worktree open a",
      "prompt",
      expect.anything(),
    );
    expect(ran).toHaveLength(2);
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("registers the command once, under the given description", () => {
    const { pi } = fakePi();
    registerSlashAlias(pi, { name: "pr", description: "Pull requests" });
    expect(alias("pr").description).toBe("Pull requests");
    expect(() => registerCommand({ name: "pr", execute: () => {} })).toThrow(
      /already registered/,
    );
  });

  it("dispatches bare and with arguments to /name or an explicit target", () => {
    const pr = fakePi();
    const wt = fakePi();
    registerSlashAlias(pr.pi, { name: "pr", description: "Pull requests" });
    registerSlashAlias(wt.pi, {
      name: "wt",
      target: "worktree",
      description: "Worktrees",
    });
    for (const name of ["pr", "wt"]) {
      alias(name).execute("", ctx, hub);
      alias(name).execute("  comments --all ", ctx, hub);
    }
    expect(pr.sendUserMessage.mock.calls).toEqual([
      ["/pr", { expandPromptTemplates: true }],
      ["/pr comments --all", { expandPromptTemplates: true }],
    ]);
    expect(wt.sendUserMessage.mock.calls).toEqual([
      ["/worktree", { expandPromptTemplates: true }],
      ["/worktree comments --all", { expandPromptTemplates: true }],
    ]);
  });

  it("survives a second registration in the same process and dispatches through the newest pi", () => {
    const first = fakePi();
    registerSlashAlias(first.pi, { name: "pr", description: "Pull requests" });
    const second = fakePi();
    expect(() =>
      registerSlashAlias(second.pi, {
        name: "pr",
        description: "Pull requests",
      }),
    ).not.toThrow();
    const third = fakePi();
    registerSlashAlias(third.pi, { name: "pr", description: "As it says now" });
    // What an earlier build said of it is not what the menu shows.
    expect(alias("pr").description).toBe("As it says now");
    // Another extension's command of that name keeps what it says.
    registerCommand({ name: "theirs", description: "Theirs", execute() {} });
    registerSlashAlias(third.pi, { name: "theirs", description: "Ours" });
    registerSlashAlias(third.pi, { name: "theirs", description: "Ours" });
    expect(alias("theirs").description).toBe("Theirs");
    alias("pr").execute("web", ctx, hub);
    expect(third.sendUserMessage).toHaveBeenCalledExactlyOnceWith("/pr web", {
      expandPromptTemplates: true,
    });
    expect(first.sendUserMessage).not.toHaveBeenCalled();
    expect(second.sendUserMessage).not.toHaveBeenCalled();
  });

  it("guesses no conversation for a definition of an earlier build, which names none", () => {
    const { pi, sendUserMessage } = fakePi();
    registerSlashAlias(pi, { name: "pr", description: "Pull requests" });
    const send = holder[anchor("pr")] as (line: string) => void;
    expect(() => send("/pr")).toThrow("restart Pi");
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("fails loudly when the alias runs with no dispatcher installed", () => {
    const { pi } = fakePi();
    registerSlashAlias(pi, {
      name: "pr",
      description: "Pull requests",
      verbs: WT_VERBS,
    });
    delete holder[anchor("pr")];
    expect(() => alias("pr").execute("", ctx, hub)).toThrow(
      'alias "/pr" has no dispatcher',
    );
    expect(alias("pr").verbs?.()).toBeUndefined();
  });

  it("reports no dispatcher and no verbs for a targeted alias whose anchor is gone", () => {
    registerSlashAlias(fakePi().pi, {
      name: "wt",
      target: "worktree",
      description: "Worktrees",
      verbs: WT_VERBS,
    });
    delete holder[anchor("wt")];
    expect(() => alias("wt").execute("switch main", ctx, hub)).toThrow(
      'alias "/wt" has no dispatcher',
    );
    expect(alias("wt").verbs?.()).toBeUndefined();
  });

  it("exposes the verb table through verbs() and reads the newest registration's table", () => {
    registerSlashAlias(fakePi().pi, {
      name: "wt",
      target: "worktree",
      description: "Worktrees",
      verbs: WT_VERBS,
    });
    const def = alias("wt");
    expect(def.verbs?.()).toBe(WT_VERBS);
    const other: VerbTable = {
      names: ["switch", "help"],
      leadingArgument: (word) => /^#?\d+$/.test(word),
    };
    registerSlashAlias(fakePi().pi, {
      name: "wt",
      target: "worktree",
      description: "Worktrees",
      verbs: other,
    });
    expect(commandByName("wt")).toBe(def);
    expect(def.verbs?.()).toBe(other);
    expect(def.verbs?.()?.leadingArgument?.("#123")).toBe(true);
  });

  it("returns no verb table for an alias registered without one", () => {
    const { pi } = fakePi();
    registerSlashAlias(pi, { name: "pr", description: "Pull requests" });
    expect(alias("pr").verbs?.()).toBeUndefined();
  });

  it("keeps the anchor callable, sending through the newest pi", () => {
    const first = fakePi();
    const second = fakePi();
    for (const { pi } of [first, second]) {
      registerSlashAlias(pi, {
        name: "wt",
        target: "worktree",
        description: "Worktrees",
        verbs: WT_VERBS,
      });
    }
    expect(typeof holder[anchor("wt")]).toBe("function");
    const send = holder[anchor("wt")] as (line: string, target: Target) => void;
    send("/worktree web", hub);
    expect(second.sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "/worktree web",
      { expandPromptTemplates: true },
    );
    expect(first.sendUserMessage).not.toHaveBeenCalled();
  });

  it("dispatches through a bare-function anchor from an earlier build and reports no verbs", () => {
    registerSlashAlias(fakePi().pi, {
      name: "wt",
      target: "worktree",
      description: "Worktrees",
      verbs: WT_VERBS,
    });
    const bare = vi.fn();
    holder[anchor("wt")] = bare;
    alias("wt").execute("switch main", ctx, hub);
    expect(bare).toHaveBeenCalledExactlyOnceWith("/worktree switch main", hub);
    expect(alias("wt").verbs?.()).toBeUndefined();
  });
});

describe("registerViewCommand", () => {
  const editor = {
    insert() {},
    requestRender() {},
    atRest: () => true,
    covered: () => false,
    busy: () => undefined,
    reload() {},
    quit() {},
    open: vi.fn((_name: string) => true),
  };
  function view() {
    const { pi, sendUserMessage } = fakePi();
    const registerCommand = vi.fn();
    Object.assign(pi, { registerCommand });
    registerViewCommand(pi, { name: "agents", description: "The agents" });
    const [name, { handler }] = registerCommand.mock.calls[0] as [
      string,
      { handler(args: string, ctx: ExtensionContext): Promise<void> },
    ];
    const notify = vi.fn();
    const run = (args: string, mode = "tui", hasUI = true) =>
      handler(args, { mode, hasUI, ui: { notify } } as never);
    return { name, run, notify, sendUserMessage };
  }
  beforeEach(() => {
    delete holder[anchor("agents")];
    editor.open.mockReset().mockReturnValue(true);
    attachRoomHost(editor);
    return () => detachRoomHost(editor);
  });

  it("opens the view of its name when typed bare, and nothing with an argument", async () => {
    const v = view();
    expect(v.name).toBe("agents");
    await v.run("  ");
    expect(editor.open.mock.calls).toEqual([["agents"]]);
    expect(v.notify).not.toHaveBeenCalled();
    await v.run("stop");
    // Every command has help: this one's is its one line.
    await v.run("help");
    expect(editor.open).toHaveBeenCalledOnce();
    expect(v.notify.mock.calls).toEqual([
      [
        "/agents takes no arguments: typed alone, it opens the agents view",
        "error",
      ],
      [
        "/agents takes no arguments: typed alone, it opens the agents view",
        "info",
      ],
    ]);
  });

  it("says so in a line when no view opens: over what is on screen, and without a terminal", async () => {
    const v = view();
    editor.open.mockReturnValue(false);
    await v.run("");
    await v.run("", "rpc");
    expect(editor.open).toHaveBeenCalledOnce();
    expect(v.notify.mock.calls).toEqual([
      ["The agents view cannot open over what is on screen now", "warning"],
      ["/agents opens the agents view, which needs a terminal", "info"],
    ]);
    await expect(v.run("", "print", false)).rejects.toThrow(
      "/agents opens the agents view, which needs a terminal",
    );
  });

  it("is on the command line too, where the hub's line goes to Pi and a room's to the room", async () => {
    const v = view();
    alias("agents").execute("", ctx, hub);
    expect(v.sendUserMessage.mock.calls).toEqual([
      ["/agents", { expandPromptTemplates: true }],
    ]);
    expect(alias("agents").inRoom).toBe(true);
  });
});
