import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  OLD_PR_TOOL,
  PR_ACT_TOOL,
  PR_TOOL,
  prActPresentation,
  registerPrTool,
} from "../../../src/session/github/tool.ts";
import { drawnCall } from "../../core/shell/drawn.ts";

/** Whether the turn came from the user, as `session/origin` says it. */
const origin = vi.hoisted(() => ({ behind: true }));
vi.mock("../../../src/session/origin/api.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  userBehind: () => origin.behind,
}));

/**
 * The command the tool runs, in the place of `/git pr`'s own code, which the
 * command's tests cover: what it was run with, and what it says and drafts.
 */
const command = vi.hoisted(() => ({
  lines: [] as string[],
  signals: [] as Array<AbortSignal | undefined>,
  run: undefined as
    | ((pi: ExtensionAPI, ctx: ExtensionCommandContext) => void)
    | undefined,
  draft: undefined as { id: string } | undefined,
}));
vi.mock("../../../src/session/github/commands.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runPrCommand: async (
    pi: ExtensionAPI,
    ctx: ExtensionCommandContext,
    args: string,
    signal?: AbortSignal,
  ) => {
    command.signals.push(signal);
    command.lines.push(args);
    command.run?.(pi, ctx);
  },
}));
vi.mock("../../../src/session/github/draft.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  waitingDraft: () => command.draft,
}));

/** The call's signal, which the command gets so that a stop ends its drafting. */
const SIGNAL = new AbortController().signal;

describe("git_pr", () => {
  const notify = vi.fn();
  const appendEntry = vi.fn();
  const tools = new Map<string, ToolDefinition>();
  const renderers: Array<
    (name: string, next: () => unknown) => unknown | undefined
  > = [];
  const pi = {
    appendEntry,
    registerTool: (tool: ToolDefinition) => void tools.set(tool.name, tool),
    registerToolRenderer: (renderer: (typeof renderers)[number]) =>
      void renderers.push(renderer),
  } as unknown as ExtensionAPI;
  registerPrTool(pi);

  beforeEach(() => {
    origin.behind = true;
    command.lines = [];
    command.signals = [];
    command.run = undefined;
    command.draft = undefined;
    notify.mockClear();
    appendEntry.mockClear();
  });

  async function call(params: object) {
    const result = await (tools.get(PR_ACT_TOOL) as ToolDefinition).execute(
      "call",
      params as never,
      SIGNAL,
      undefined,
      { cwd: "/r/main", ui: { notify } } as never,
    );
    const [part] = result.content;
    return {
      text: part?.type === "text" ? part.text : "",
      details: result.details as Record<string, unknown>,
    };
  }

  it("is registered beside the tool for a reply, whose rows of before still draw", () => {
    expect([...tools.keys()]).toEqual([PR_ACT_TOOL, PR_TOOL]);
    expect([PR_ACT_TOOL, PR_TOOL, OLD_PR_TOOL]).toEqual([
      "git_pr",
      "git_pr_answer",
      "pr_open",
    ]);
    const [renderer] = renderers;
    expect(renderer?.(OLD_PR_TOOL, () => undefined)).toMatchObject({
      renderShell: "self",
    });
    expect(renderer?.("bash", () => undefined)).toBeUndefined();
    // Whoever registered one before keeps it.
    expect(renderer?.(OLD_PR_TOOL, () => "theirs")).toBe("theirs");
  });

  it("says in its description that only the user's request calls it", () => {
    const { description } = tools.get(PR_ACT_TOOL) as ToolDefinition;
    expect(description).toContain(
      "Call the first two only when the user asks for a pull request, or for theirs to be marked ready, in the message this turn answers: they are refused in a turn that did not come from them.",
    );
    expect(description).toContain(
      "Never call them, and never offer them, because work is finished or a build ended",
    );
    expect(description).toContain("`create` publishes nothing");
  });

  it("does nothing in a turn that did not come from the user", async () => {
    origin.behind = false;
    for (const params of [{ action: "create" }, { action: "ready" }]) {
      const { text, details } = await call(params);
      expect(text).toBe(
        "Nothing done: a pull request is drafted or marked ready only when the user asks for it, and this turn did not come from them. Do not try again now, and do not offer one because work is finished. If they ask for one, call this then, without asking again.",
      );
      expect(details).toEqual({
        user: "Nothing was done about a pull request: one is drafted or marked ready only when you ask for it, and this did not come from a message of yours.",
        level: "warning",
      });
    }
    expect(command.lines).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    // To look at GitHub again changes nothing of anybody's.
    command.run = (_pi, ctx) => ctx.ui.notify("Refreshed #12", "info");
    expect((await call({ action: "refresh", number: 12 })).text).toBe(
      "Refreshed #12",
    );
    expect(command.lines).toEqual(["#12 refresh"]);
    expect((await call({ action: "refresh", base: "main" })).text).toContain(
      "`refresh` takes only `number`",
    );
  });

  it("runs the verb's own line, and only puts the draft in the chat", async () => {
    command.run = (_pi, ctx) => {
      ctx.ui.notify("Drafting the pull request…", "info");
      command.draft = { id: "draft-1" };
    };
    const drafted = await call({ action: "create" });
    expect(drafted.text).toBe(
      "The draft is in the chat before the user, as a question. Nothing was pushed and nothing was opened. It is theirs to answer: end your turn, and pass on only a reply of theirs, with git_pr_answer.",
    );
    // The row adds nothing to what the command put in the chat.
    expect(drafted.details).toEqual({ told: true });
    expect(notify).toHaveBeenCalledWith("Drafting the pull request…", "info");

    await call({ action: "create", ready: true, base: "release/2" });
    command.run = (pi, ctx) => {
      ctx.ui.notify("#12 is already ready for review", "info");
      pi.appendEntry("github:notice", { level: "info", text: "Told twice" });
    };
    const ready = await call({ action: "ready", number: 12 });
    expect(command.lines).toEqual([
      "create",
      "create --ready --base release/2",
      "#12 ready",
    ]);
    expect(command.signals).toEqual([SIGNAL, SIGNAL, SIGNAL]);
    // What the command said, a notice included, and no claim of a draft.
    expect(ready.text).toBe("#12 is already ready for review\n\nTold twice");
    expect(appendEntry).toHaveBeenCalledWith("github:notice", {
      level: "info",
      text: "Told twice",
    });

    // A draft that waited before is none this call made.
    command.run = (_pi, ctx) =>
      ctx.ui.notify("/git pr create refused: the build runs", "warning");
    expect((await call({ action: "create" })).text).toBe(
      "/git pr create refused: the build runs",
    );
  });

  it("takes no option through an argument, and fails with what the command refused", async () => {
    for (const [params, said] of [
      [
        { action: "create", number: 3 },
        "Nothing done: `create` drafts a new pull request, so it takes no `number`.",
      ],
      [
        { action: "ready", ready: true },
        "Nothing done: `ready` takes only `number`; `ready: true` and `base` are for `create`.",
      ],
      [
        { action: "create", base: "--ready" },
        "Nothing done: `base` is the name of one branch.",
      ],
      [
        { action: "create", base: "main --ready" },
        "Nothing done: `base` is the name of one branch.",
      ],
    ] as const) {
      const { text, details } = await call(params);
      expect(text, JSON.stringify(params)).toBe(said);
      expect(details.level).toBe("warning");
    }
    expect(command.lines).toEqual([]);
    command.run = () => {
      throw new Error("/git pr ready refused: final acceptance has not passed");
    };
    await expect(call({ action: "ready" })).rejects.toThrow(
      "/git pr ready refused: final acceptance has not passed",
    );
  });

  it("draws nothing where the command said it, and a failure in git's voice", () => {
    const row = (details: object, isError = false) =>
      drawnCall(prActPresentation(), { details, isError });
    expect(row({ told: true })).toEqual([]);
    expect(row({ user: "Nothing was done.", level: "warning" })).toEqual([
      "",
      " Git    ! Nothing was done.",
    ]);
    expect(row({}, true)).toEqual([
      "",
      " Git    ✕ Nothing was done about a pull request: For the model",
    ]);
  });
});
