import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, SlashCommand } from "@earendil-works/pi-tui";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandDefinition } from "../../../src/core/modal/api.ts";
import {
  attachRoomHost,
  detachRoomHost,
  targetOf,
} from "../../../src/core/modal/room.ts";
import gitExtension from "../../../src/session/git/index.ts";

const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");

type Handler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

/** A recording `pi`, so the wiring's registrations can be read back. */
function fakePi() {
  const calls: Array<[string, string]> = [];
  const sendUserMessage = vi.fn();
  let handler: Handler | undefined;
  let complete:
    | ((prefix: string) => Promise<AutocompleteItem[] | null>)
    | undefined;
  const pi = {
    registerCommand: (
      name: string,
      command: {
        handler: Handler;
        getArgumentCompletions: typeof complete;
      },
    ) => {
      calls.push(["registerCommand", name]);
      handler = command.handler;
      complete = command.getArgumentCompletions;
    },
    on: (event: string) => {
      calls.push(["on", event]);
    },
    sendUserMessage,
  } as unknown as ExtensionAPI;
  gitExtension(pi);
  if (!handler || !complete) throw new Error("/git was not registered");
  return { calls, sendUserMessage, run: handler, complete };
}

function fakeCtx(mode: "tui" | "rpc" | "print" = "tui", hasUI = true) {
  const notify = vi.fn();
  const ctx = {
    cwd: "/nowhere",
    mode,
    hasUI,
    ui: { notify },
  } as unknown as ExtensionCommandContext;
  return { ctx, notify };
}

function modalCommand(name: string): CommandDefinition {
  const registry = (
    globalThis as Record<
      symbol,
      { commands: Map<string, CommandDefinition> } | undefined
    >
  )[REGISTRY_KEY];
  const command = registry?.commands.get(name);
  if (command === undefined) throw new Error(`/${name} is not registered`);
  return command;
}

type RoomHost = Parameters<typeof attachRoomHost>[0];
let host: RoomHost | undefined;
function withHost(open: (name: string) => boolean): void {
  host = { open } as unknown as RoomHost;
  attachRoomHost(host);
}

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[REGISTRY_KEY];
  delete holder[Symbol.for("orca.pi/alias/git")];
});

afterEach(() => {
  if (host) detachRoomHost(host);
  host = undefined;
});

describe("/git", () => {
  it("is one command with Pi and on the command line, and no session_start handler", () => {
    const { calls, sendUserMessage } = fakePi();
    expect(calls).toEqual([["registerCommand", "git"]]);
    modalCommand("git").execute(
      "pr #123 show",
      {} as ExtensionContext,
      targetOf(undefined, () => {}),
    );
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      "/git pr #123 show",
      { expandPromptTemplates: true },
    );
  });

  it("hands the command line its commands, and under each that one's verbs", () => {
    fakePi();
    const table = modalCommand("git").verbs?.();
    expect(table?.names).toEqual(["worktree", "pr", "commit", "help"]);
    expect(table?.leadingArgument).toBeUndefined();
    expect(table?.under?.worktree?.names).toEqual([
      "switch",
      "default",
      "add",
      "remove",
      "init",
      "help",
    ]);
    expect(table?.under?.worktree?.leadingArgument).toBeUndefined();
    const pr = table?.under?.pr;
    expect(pr?.names).toEqual([
      "show",
      "comments",
      "checks",
      "web",
      "refresh",
      "create",
      "ready",
      "help",
    ]);
    expect(pr?.leadingArgument?.("#123")).toBe(true);
    expect(pr?.leadingArgument?.("123")).toBe(true);
    expect(pr?.leadingArgument?.("show")).toBe(false);
    expect(table?.under?.commit).toBeUndefined();
  });

  it("opens the git view when typed alone, and says when it cannot", async () => {
    const { run } = fakePi();
    const open = vi.fn((_name: string) => true);
    withHost(open);
    const tui = fakeCtx();
    await run("  ", tui.ctx);
    expect(open).toHaveBeenCalledExactlyOnceWith("git");
    expect(tui.notify).not.toHaveBeenCalled();

    open.mockReturnValue(false);
    await run("", tui.ctx);
    expect(tui.notify).toHaveBeenCalledExactlyOnceWith(
      "The git view cannot open over what is on screen now",
      "warning",
    );

    // Without a terminal no view opens: a client is told, and nobody is not.
    open.mockClear();
    const rpc = fakeCtx("rpc");
    await run("", rpc.ctx);
    expect(rpc.notify).toHaveBeenCalledExactlyOnceWith(
      "/git opens the git view, which needs a terminal",
      "info",
    );
    await expect(run("", fakeCtx("print", false).ctx)).rejects.toThrow(
      '/git opens the git view, which needs a terminal (requires TUI mode, but the current mode is "print")',
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("prints the usage of all of it for help, and one line for a word it does not know", async () => {
    const { run } = fakePi();
    const { ctx, notify } = fakeCtx();
    await run("help", ctx);
    const [usage, level] = notify.mock.calls[0] ?? [];
    expect(level).toBe("info");
    const lines = (usage as string).split("\n");
    for (const line of [
      "/git worktree switch <name>",
      "/git worktree help",
      "/git pr create",
      "/git pr #123 <verb>",
      "/git commit [message]",
      "/git help",
    ])
      expect(
        lines.some((row) => row.startsWith(line)),
        line,
      ).toBe(true);
    expect(lines.at(-2)).toMatch(/^\/git +open the git view, as g does$/);
    // No name of before is a line of it, and nothing merges.
    expect(usage).not.toMatch(/(^|\s)\/(worktree|pr|commit|wt)\b|merge/m);

    // The names of before are no words of it either.
    for (const word of ["merge", "wt", "switch"]) {
      await run(`${word} main`, ctx);
      const error = `Unknown command "${word}". /git has: worktree, pr, commit, help`;
      expect(notify).toHaveBeenLastCalledWith(error, "error");
    }
  });

  it("hands a command under it its own words: a usage error names the whole line", async () => {
    const { run } = fakePi();
    const { ctx, notify } = fakeCtx();
    await run("worktree switch", ctx);
    expect(notify).toHaveBeenLastCalledWith(
      "switch: takes exactly one worktree name\n/git worktree switch <name>  switch to a worktree",
      "error",
    );
    await run("worktree merge feature", ctx);
    expect(notify).toHaveBeenLastCalledWith(
      'Unknown verb "merge". Verbs: switch, default, add, remove, init, help',
      "error",
    );
    await run("pr bogus", ctx);
    expect(notify).toHaveBeenLastCalledWith(
      'Unknown verb "bogus". Verbs: show, comments, checks, web, refresh, create, ready, help',
      "error",
    );
  });

  describe("completion", () => {
    /** The whole line after pi's provider applies each suggestion. */
    async function completed(line: string): Promise<string[]> {
      const { complete } = fakePi();
      const provider = new CombinedAutocompleteProvider(
        [{ name: "git", getArgumentCompletions: complete } as SlashCommand],
        process.cwd(),
      );
      const suggestions = await provider.getSuggestions(
        [line],
        0,
        line.length,
        { signal: new AbortController().signal },
      );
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

    it("offers the commands, then a command's verbs, then its arguments, the whole line kept", async () => {
      const { complete } = fakePi();
      const values = async (prefix: string) =>
        ((await complete(prefix)) ?? []).map((item) => item.value);
      expect(await values("")).toEqual(["worktree", "pr", "commit", "help"]);
      expect(await values("w")).toEqual(["worktree"]);
      expect(await values("worktree s")).toEqual(["worktree switch"]);
      expect(await values("pr #12 ch")).toEqual(["pr #12 checks"]);
      expect(await values("commit ")).toEqual([]);
      expect(await completed("/git wo")).toEqual(["/git worktree"]);
      expect(await completed("/git worktree sw")).toEqual([
        "/git worktree switch",
      ]);
      expect(await completed("/git pr #12 re")).toEqual([
        "/git pr #12 refresh",
        "/git pr #12 ready",
      ]);
    });
  });
});
