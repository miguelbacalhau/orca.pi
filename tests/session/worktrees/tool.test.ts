import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Container, type TUI } from "@earendil-works/pi-tui";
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
import { joinRows } from "../../../src/core/chat/api.ts";
import { runWorktreeCommand } from "../../../src/session/worktrees/commands.ts";
import { store as worktrees } from "../../../src/session/worktrees/store.ts";
import {
  WORKTREE_TOOL,
  worktreeTool,
  worktreeToolPresentation,
} from "../../../src/session/worktrees/tool.ts";
import { drawnCall, madeCall } from "../../core/shell/drawn.ts";
import {
  type BareRepo,
  createAgentDir,
  createBareRepo,
  createConventionalRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";

/** Whether the turn came from the user, as `session/origin` says it. */
const origin = vi.hoisted(() => ({ behind: true, asked: 1 }));
vi.mock("../../../src/session/origin/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  userBehind: () => origin.behind,
  userAsked: () => origin.asked,
}));

describe("git_worktree", () => {
  let repo: BareRepo;
  let agent: ReturnType<typeof createAgentDir>;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const appendEntry = vi.fn();
  const sendUserMessage = vi.fn();
  /** What the tool of the last call listens to. */
  const handlers = new Map<string, (event: object) => void>();
  const pi = {
    ...exec,
    appendEntry,
    sendUserMessage,
    on: (event: string, handler: (event: object) => void) =>
      handlers.set(event, handler),
  } as unknown as ExtensionAPI;
  const notify = vi.fn();
  const switchSession = vi.fn();

  beforeAll(() => {
    repo = createBareRepo();
    agent = createAgentDir();
    process.env.PI_CODING_AGENT_DIR = agent.dir;
  });
  afterAll(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    repo.cleanup();
    agent.cleanup();
  });
  beforeEach(() => {
    origin.behind = true;
    appendEntry.mockClear();
    notify.mockClear();
    switchSession.mockClear();
    sendUserMessage.mockClear();
    origin.asked = 1;
  });
  afterEach(() => {
    worktrees.set(undefined);
  });

  /** What the model gets for a call made in `cwd`, and what its row keeps. */
  async function call(params: object, cwd = repo.main) {
    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      ui: { notify, setWidget: () => {} },
      sessionManager: { getSessionFile: () => undefined },
      switchSession,
    } as unknown as ExtensionContext;
    const result = await worktreeTool(pi).execute(
      "call",
      params as never,
      undefined,
      undefined,
      ctx as never,
    );
    const [part] = result.content;
    return {
      text: part?.type === "text" ? part.text : "",
      details: result.details as Record<string, unknown>,
    };
  }
  const names = () =>
    git(repo.commonDir, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => path.basename(line.slice("worktree ".length)));

  it("adds and removes a worktree as the command does, and answers with what the command said", async () => {
    expect(worktreeTool(pi).name).toBe(WORKTREE_TOOL);
    const added = await call({
      action: "add",
      name: "topic/tool",
      from: "main",
    });
    expect(names()).toContain("topic-tool");
    expect(added.text).toContain("Added topic-tool on topic/tool");
    expect(added.text).toContain(
      "To work there: /git worktree switch topic-tool",
    );
    // The chat has it as after the user's own command, and the row adds nothing.
    expect(appendEntry).toHaveBeenCalledWith("worktree:notice", {
      level: "success",
      text: "Added topic-tool on topic/tool",
    });
    expect(notify).toHaveBeenCalledWith(
      "To work there: /git worktree switch topic-tool",
      "info",
    );
    expect(added.details).toEqual({ told: true });

    // One with uncommitted work stays until they say to discard it.
    const kept = path.join(repo.root, "topic-tool");
    fs.writeFileSync(path.join(kept, "wip.txt"), "wip\n");
    const refused = await call({ action: "remove", name: "topic-tool" });
    expect(names()).toContain("topic-tool");
    expect(refused.text).toMatch(
      /^Not removed: topic-tool has 1 uncommitted change.*\n\/git worktree remove topic-tool --discard removes it all the same.*\n\nSay what would be lost\. Once the user says to discard it, call this again with `discard: true`\.$/s,
    );
    const removed = await call({
      action: "remove",
      name: "topic-tool",
      discard: true,
    });
    expect(names()).not.toContain("topic-tool");
    expect(removed.text).toContain(
      "Removed topic-tool and Pi's saved sessions of it, and discarded its uncommitted changes",
    );
    expect(switchSession).not.toHaveBeenCalled();
  });

  it("does nothing in a turn that did not come from the user", async () => {
    origin.behind = false;
    const before = names();
    const wip = path.join(repo.feature, "unasked.txt");
    fs.writeFileSync(wip, "wip\n");
    for (const [params, cwd] of [
      [{ action: "add", name: "topic/unasked" }],
      [{ action: "remove", name: "feature" }],
      [{ action: "remove", name: "feature", discard: true }],
      [{ action: "remove", name: "feature" }, repo.feature],
      [{ action: "init", convert: true }],
    ] as [object, string?][]) {
      const { text, details } = await call(params, cwd);
      expect(text).toBe(
        "Nothing done: a worktree is added or removed, and the repository converted, only when the user asks for it, and this turn did not come from them. Do not try again now. Say in a line what you would do, and wait: once they tell you to, do it without asking again.",
      );
      expect(details).toEqual({
        user: "No worktree was added or removed: that is done only when you ask for it, and this did not come from a message of yours.",
        level: "warning",
      });
      handlers.get("agent_settled")?.({ aborted: false });
    }
    fs.rmSync(wip);
    expect(names()).toEqual(before);
    expect(appendEntry).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("removes the worktree the session is in once the run is over, unless the user writes or stops it before", async () => {
    // Named by its branch, it is the same worktree.
    const leave = (more = {}) =>
      call({ action: "remove", name: "feature/x", ...more }, repo.feature);
    const settle = (aborted = false) =>
      handlers.get("agent_settled")?.({ aborted });
    const { text, details } = await leave();
    expect(text).toMatch(
      /^feature is the worktree this session is in: it is removed once your reply is over, and the session moves to the default worktree\. Nothing is removed yet/,
    );
    expect(details).toEqual({
      user: "feature is removed once this reply is over",
      level: "info",
    });
    expect(sendUserMessage).not.toHaveBeenCalled();
    settle();
    expect(sendUserMessage.mock.calls).toEqual([
      [
        expect.stringMatching(/^\/git worktree remove feature\/x --is=\d+:\d+/),
        { expandPromptTemplates: true },
      ],
    ]);
    // Once: the next run that ends removes nothing.
    settle();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    await leave({ discard: true });
    settle();
    expect(sendUserMessage).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^\/git worktree remove feature\/x --discard --is=/,
      ),
      { expandPromptTemplates: true },
    );

    sendUserMessage.mockClear();
    await leave();
    settle(true);
    await leave();
    // What the model says next is no message of theirs.
    handlers.get("message_start")?.({});
    origin.asked = 2;
    handlers.get("message_start")?.({});
    settle();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(names()).toContain("feature");
  });

  it("removes no other worktree that took the place of the one it was asked for", async () => {
    await call({ action: "add", name: "topic/place", from: "main" });
    const place = path.join(repo.root, "topic-place");
    await call({ action: "remove", name: "topic-place", discard: true }, place);
    git(repo.commonDir, "worktree", "move", place, `${place}-moved`);
    git(repo.commonDir, "worktree", "add", "-q", "--detach", place);
    fs.writeFileSync(path.join(place, "theirs.txt"), "theirs\n");
    handlers.get("agent_settled")?.({ aborted: false });
    const [[line]] = sendUserMessage.mock.calls;
    const run = (args: string) =>
      runWorktreeCommand(
        pi,
        {
          cwd: repo.main,
          mode: "tui",
          hasUI: true,
          ui: { notify, setWidget: () => {} },
          sessionManager: { getSessionFile: () => undefined },
        } as unknown as ExtensionCommandContext,
        args,
      );
    await expect(
      run(String(line).replace("/git worktree ", "")),
    ).rejects.toThrow("Not removed: another worktree is at");
    expect(fs.existsSync(path.join(place, "theirs.txt"))).toBe(true);
    await run("remove topic-place --discard");
    await run("remove topic-place-moved");
    expect(names()).not.toContain("topic-place");
  });

  it("says what a conversion does, and converts on the user's word", async () => {
    const plain = createConventionalRepo();
    try {
      const looked = await call({ action: "init" }, plain.root);
      expect(looked.text).toContain("Nothing was changed.");
      expect(looked.text).toContain("call this again with `convert: true`.");
      expect(fs.existsSync(path.join(plain.root, ".bare"))).toBe(false);
      const { text } = await call(
        { action: "init", convert: true },
        plain.root,
      );
      expect(text).toContain("Converted: main is a clean worktree of main");
      expect(fs.existsSync(path.join(plain.root, ".bare"))).toBe(true);
    } finally {
      plain.cleanup();
    }
  });

  it("refuses a request that is none, and fails with what the command refuses", async () => {
    const before = names();
    for (const [params, says] of [
      [
        { action: "remove" },
        "Nothing done: `name` is missing, the branch to add or the worktree to remove.",
      ],
      [
        { action: "remove", name: "feature", from: "main" },
        "Nothing done: `remove` takes no `from`.",
      ],
      [
        { action: "add", name: "topic/x", discard: true },
        "Nothing done: `add` takes no `discard`.",
      ],
      [
        { action: "init", path: "there" },
        "Nothing done: `path` is for a `url`.",
      ],
    ] as const) {
      const { text, details } = await call(params);
      expect(text, JSON.stringify(params)).toBe(says);
      expect(details.level).toBe("warning");
    }
    await expect(call({ action: "remove", name: "nope" })).rejects.toThrow(
      'unknown worktree "nope"',
    );
    expect(names()).toEqual(before);
    // No option passes for a name.
    const { properties } = worktreeTool(pi).parameters as unknown as {
      properties: Record<string, { pattern: string }>;
    };
    for (const one of ["name", "from", "url", "path"])
      for (const word of ["--discard", "feature --discard", "--force"])
        expect(word).not.toMatch(new RegExp(properties[one].pattern));
  });

  it("draws nothing where the command said it, and a failure in git's voice", () => {
    const row = (
      result?: Parameters<typeof drawnCall>[1],
      options?: Parameters<typeof drawnCall>[2],
    ) => drawnCall(worktreeToolPresentation(), result, options);
    expect(row()).toEqual([]);
    expect(row({ details: { told: true } })).toEqual([]);
    // Its session ended first: it may well have done it.
    expect(row("lost")).toEqual([
      "",
      " Git    ! Worktree · without a result · check with /git",
    ]);
    // Such a row touches the ones about it.
    const chat = new Container();
    const document = new Container();
    for (const part of [new Container(), new Container(), chat])
      document.addChild(part);
    for (const _ of [1, 2])
      chat.addChild(madeCall(worktreeToolPresentation(), "lost"));
    expect(joinRows({ children: [document] } as unknown as TUI)).toBe(true);
    expect(chat.render(80)).toHaveLength(3);
    // Pi's refusal of a call repeats all that it was given.
    const text =
      'Validation failed for tool "git_worktree":\n  - action: missing\n\nReceived arguments:\n{\n  "name": "foo"\n}';
    for (const expanded of [false, true])
      expect(row({ text, isError: true }, { expanded })).toEqual([
        "",
        " Git    ✕ Adding or removing the worktree failed: The model got the call wrong",
        "            - action: missing",
      ]);
    expect(
      row({
        details: { user: "Not removed: you are in it.", level: "warning" },
      }),
    ).toEqual(["", " Git    ! Not removed: you are in it."]);
    expect(row({ isError: true })).toEqual([
      "",
      " Git    ✕ Adding or removing the worktree failed: For the model",
    ]);
  });
});
