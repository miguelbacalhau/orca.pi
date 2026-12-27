import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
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
  exec,
  git,
} from "../../core/worktree/fixture.ts";

/** Whether the turn came from the user, as `session/origin` says it. */
const origin = vi.hoisted(() => ({ behind: true }));
vi.mock("../../../src/session/origin/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  userBehind: () => origin.behind,
}));

describe("git_worktree", () => {
  let repo: BareRepo;
  let agent: ReturnType<typeof createAgentDir>;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const appendEntry = vi.fn();
  const pi = { ...exec, appendEntry } as unknown as ExtensionAPI;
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

    // One with uncommitted work stays: discarding it is the user's line.
    const kept = path.join(repo.root, "topic-tool");
    fs.writeFileSync(path.join(kept, "wip.txt"), "wip\n");
    const refused = await call({ action: "remove", name: "topic-tool" });
    expect(names()).toContain("topic-tool");
    expect(refused.text).toMatch(
      /^Not removed: topic-tool has 1 uncommitted change.*\n\/git worktree remove topic-tool --discard removes it all the same.*\n\nOnly the user discards work: tell them that line, which they type themselves\.$/s,
    );
    fs.rmSync(path.join(kept, "wip.txt"));
    const removed = await call({ action: "remove", name: "topic-tool" });
    expect(names()).not.toContain("topic-tool");
    expect(removed.text).toContain(
      "Removed topic-tool and Pi's saved sessions of it",
    );
    expect(switchSession).not.toHaveBeenCalled();
  });

  it("does nothing in a turn that did not come from the user", async () => {
    origin.behind = false;
    const before = names();
    for (const params of [
      { action: "add", name: "topic/unasked" },
      { action: "remove", name: "feature" },
    ]) {
      const { text, details } = await call(params);
      expect(text).toBe(
        "Nothing done: a worktree is added or removed only when the user asks for it, and this turn did not come from them. Do not try again now. Say in a line what you would do, and wait: once they tell you to, do it without asking again.",
      );
      expect(details).toEqual({
        user: "No worktree was added or removed: that is done only when you ask for it, and this did not come from a message of yours.",
        level: "warning",
      });
    }
    expect(names()).toEqual(before);
    expect(appendEntry).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("refuses what is the user's alone, and names the line to type", async () => {
    const before = names();
    for (const params of [
      { action: "remove", name: "--discard" },
      { action: "add", name: "topic/x", from: "--force" },
      { action: "add", name: "init --convert" },
    ]) {
      const { text, details } = await call(params);
      expect(text, JSON.stringify(params)).toBe(
        "Nothing done: `name` and `from` are one name each, and no option. Discarding uncommitted changes (--discard) and /git worktree init are the user's alone: tell them the line to type.",
      );
      expect(details.level).toBe("warning");
    }
    // The worktree the session is in: removing it would move the user.
    const inside = await call(
      { action: "remove", name: "feature" },
      repo.feature,
    );
    expect(inside.text).toBe(
      "Nothing removed: feature is the worktree this session is in, and removing it moves the user to another. That is theirs to do, with /git worktree remove feature, which says what stands in its way: tell them.",
    );
    expect(inside.details.user).toBe(
      "Not removed: feature is the worktree you are in. /git worktree remove feature is yours to type.",
    );
    // Named by its branch, it is the same worktree.
    expect(
      (await call({ action: "remove", name: "feature/x" }, repo.feature)).text,
    ).toBe(inside.text);
    // Whatever else the command does is theirs to type.
    expect((await call({ action: "switch", name: "main" })).text).toBe(
      "Nothing done: this tool adds and removes a worktree, and nothing else. /git worktree switch main is the user's to type: tell them the line.",
    );
    expect((await call({ action: "init" })).text).toBe(
      "Nothing done: this tool adds and removes a worktree, and nothing else. /git worktree init is the user's to type: tell them the line.",
    );
    expect((await call({ action: "remove" })).text).toBe(
      "Nothing done: `name` is missing, the branch to add or the worktree to remove.",
    );
    // The flag that loses work is theirs, with the whole line.
    const discard = await call({ action: "remove", name: "feature --discard" });
    expect(discard.text).toBe(
      "Nothing done: discarding uncommitted changes is the user's alone. Tell them to type /git worktree remove feature --discard.",
    );
    expect(
      (await call({ action: "remove", name: "--discard feature" })).text,
    ).toBe(discard.text);
    expect(discard.details.user).toBe(
      "Not removed: discarding what is uncommitted in feature is yours to do, by typing /git worktree remove feature --discard.",
    );
    expect((await call({ action: "prune", name: "main" })).text).toBe(
      "Nothing done: this tool adds and removes a worktree, and nothing else. The rest of /git worktree is the user's to type: tell them the line.",
    );
    expect(names()).toEqual(before);
    expect(switchSession).not.toHaveBeenCalled();
    // What the command refuses, the tool fails with.
    await expect(call({ action: "remove", name: "nope" })).rejects.toThrow(
      'unknown worktree "nope"',
    );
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
