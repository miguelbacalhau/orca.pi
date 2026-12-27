import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRecordings } from "../../../src/core/subagents/api.ts";
import gitExtension from "../../../src/session/git/index.ts";
import worktreeExtension from "../../../src/session/worktrees/index.ts";
import { createBareRepo, exec, git } from "../../core/worktree/fixture.ts";
import { logRootOf } from "../../log-root.ts";

/**
 * The drafter is a real child `pi` and no test may spawn one, so its process
 * alone is stood in for: the spawn, its parent and its recording are real.
 */
const spawns = vi.hoisted(() => ({
  parents: [] as unknown[],
  ids: [] as string[],
}));
vi.mock("../../../src/core/subagents/api.ts", async (importOriginal) => {
  const { spawnScripted } = await import(
    "../../core/subagents/fixtures/children.ts"
  );
  return {
    ...(await importOriginal<object>()),
    spawnAgent: (...args: Parameters<typeof spawnScripted>) => {
      spawns.parents.push(args[0]);
      const handle = spawnScripted(args[0], args[1], args[2], {
        value: {
          message: "chore: drafted by the demo\n\nWhy it was made.",
        },
      });
      spawns.ids.push(handle.id);
      return handle;
    },
  };
});

type CommandHandler = (
  args: string,
  ctx: ExtensionCommandContext,
) => Promise<void>;

const launcher = fs.readFileSync(
  path.join(import.meta.dirname, "../../../demo/worktree-demo/launch.ts"),
  "utf8",
);

describe("the worktree demo's load graph", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    for (const key of ["worktree", "wt"])
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for(`orca.pi/alias/${key}`)
      ];
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("orca.pi/modal-registry")
    ];
  });

  it("drafts a message-less /git commit without the agents wiring, which the launcher does not load", async () => {
    // What this test stands on: the walk-through loads the worktree module
    // and never `session/agents`, whose `session_start` resolves the log root.
    expect(launcher).toContain('extension("src/session/worktrees/index.ts")');
    expect(launcher).toContain('extension("src/session/git/index.ts")');
    expect(launcher).not.toContain("src/session/agents/index.ts");
    expect(launcher).toContain('"--no-extensions"');

    const repo = createBareRepo();
    cleanups.push(repo.cleanup);
    const commands = new Map<string, CommandHandler>();
    const appendEntry = vi.fn();
    const pi = {
      exec: exec.exec,
      appendEntry,
      registerCommand: (name: string, command: { handler: CommandHandler }) => {
        commands.set(name, command.handler);
      },
      registerFlag: () => {},
      registerEntryRenderer: () => {},
      getFlag: () => undefined,
      on: () => {},
    } as unknown as ExtensionAPI;
    // The modules on their own, as the launcher's `-e` lines load them: no
    // `session_start` of the agents module has run in this graph.
    worktreeExtension(pi);
    gitExtension(pi);

    const confirm = vi.fn(async () => false);
    const ctx = {
      cwd: repo.main,
      mode: "tui",
      hasUI: true,
      ui: { notify: () => {}, confirm, setWidget: () => {} },
      sessionManager: {
        getSessionId: () => "demo-1",
        getSessionFile: () => undefined,
      },
    } as unknown as ExtensionCommandContext;
    fs.writeFileSync(path.join(repo.main, "demo.txt"), "demo\n");
    await commands.get("git")?.("commit", ctx);

    // It asks nothing: it commits, shows the message, and says how to change it.
    expect(confirm).not.toHaveBeenCalled();
    expect(git(repo.main, "log", "-1", "--format=%s")).toBe(
      "chore: drafted by the demo",
    );
    const sha = git(repo.main, "rev-parse", "--short=7", "HEAD");
    const said = [
      `Committed ${sha} (every pending change): chore: drafted by the demo`,
      "",
      "Why it was made.",
      "To change the message: git commit --amend",
    ].join("\n");
    // All of it is there without opening the row.
    expect(appendEntry).toHaveBeenLastCalledWith("worktree:notice", {
      level: "success",
      text: said,
      closed: said,
    });
    // The drafter was recorded where a wired session would have put it,
    // and the commit holds the edit alone.
    const logRoot = logRootOf(repo.commonDir);
    expect(spawns.parents).toMatchObject([{ cwd: repo.main, logRoot }]);
    expect(readRecordings(logRoot, spawns.ids)).toMatchObject([
      { name: "commit-drafter", status: "completed" },
    ]);
    expect(
      git(repo.main, "show", "--name-only", "--format=", "HEAD").split("\n"),
    ).toEqual(["demo.txt"]);
  });
});
