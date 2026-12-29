import {
  defineTool,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { plainText } from "../../core/layout/api.ts";
import { Lines, type RowMark, rowParts } from "../../core/notice/api.ts";
import { type Call, callRenderers } from "../../core/shell/api.ts";
import { resolveScratch, resolveWorktree } from "../../core/worktree/api.ts";
import { userAsked, userBehind } from "../origin/api.ts";
import { removalOf, runWorktreeCommand } from "./commands.ts";
import { heardText, hearing } from "./heard.ts";
import { GIT } from "./notice.ts";
import { refreshWorktrees } from "./store.ts";

/** The tool by which the model adds or removes a worktree, or makes the layout, on the user's word. */
export const WORKTREE_TOOL = "git_worktree";

/** The mark of what a git tool says for the user. */
const MARKS: Record<string, RowMark> = {
  success: "done",
  warning: "look",
  error: "failed",
};

/**
 * How a call of the git tool `tool` draws: nothing while it runs or where the
 * command it ran said what came of it in the chat, else one row in git's voice
 * with what the user is to know. `label` names what it is about, and `failed`
 * begins the row of a call that threw. What the model is told is never the row.
 */
export function gitToolPresentation(
  tool: string,
  label: string,
  failed: string,
): Pick<ToolDefinition, "renderShell" | "renderCall" | "renderResult"> {
  const said = ({ state, result }: Call) => {
    const { user, level, told } = (result?.details ?? {}) as {
      user?: unknown;
      level?: unknown;
      told?: unknown;
    };
    const text =
      state === "failed"
        ? `${failed}: ${result?.text}`
        : told !== true && typeof user === "string"
          ? user
          : "";
    const [first = "", ...rest] = plainText(text).trim().split("\n");
    const mark = MARKS[state === "failed" ? "error" : String(level)];
    return { first, rest, mark: mark && { mark } };
  };
  return callRenderers({
    tool,
    source: GIT,
    hidden: (call) =>
      call.state === "runs" || (call.state === "came" && !said(call).first),
    one(call, opened) {
      if (call.state === "lost")
        return { text: label, details: ["check with /git"] };
      const { first, rest, mark } = said(call);
      return {
        ...rowParts(first),
        ...mark,
        ...(opened ? {} : { under: rest }),
      };
    },
    result: (_result, _options, theme, _context, call) =>
      new Lines(said(call).rest.map((line) => theme.fg("muted", line))),
  });
}

/** How a `git_worktree` call draws. */
export const worktreeToolPresentation = () =>
  gitToolPresentation(
    WORKTREE_TOOL,
    "Worktree",
    "Adding or removing the worktree failed",
  );

/** A refusal: what the model is told, and what the user's row says. */
function refusedText(model: string, user: string) {
  return {
    content: [{ type: "text" as const, text: model }],
    details: { user, level: "warning" },
  };
}

/** One word of a command line that is no option: a branch, a ref, a worktree's name. */
const WORD = "^[^\\s-]\\S*$";

/** What each action takes. */
const TAKES: Record<"add" | "remove" | "init", readonly string[]> = {
  add: ["name", "from"],
  remove: ["name", "discard", "discardCommits"],
  init: ["convert", "url", "path"],
};

const NOT_ASKED = refusedText(
  "Nothing done: a worktree is added or removed, and the repository converted, only when the user asks for it, and this turn did not come from them. Do not try again now. Say in a line what you would do, and wait: once they tell you to, do it without asking again.",
  "No worktree was added or removed: that is done only when you ask for it, and this did not come from a message of yours.",
);

/**
 * `git_worktree`: `/git worktree add`, `remove` and `init` for the model of a
 * hub, which registers it (`registerHub` of the workflow), since a worktree is
 * the repository's and no objective's, and of a session outside the layout,
 * where only `init` has something to do. It runs the verb's own code, with its
 * setup and its guards, only in a turn that came from the user, and asks
 * nothing again. The worktree the session is in is removed once the run is
 * over, since that replaces the session.
 */
export function worktreeTool(pi: ExtensionAPI): ToolDefinition {
  /** The removal of the worktree this session is in, as the user `asked` for it. */
  let leaving: { line: string; asked: number } | undefined;
  // What they send or stop before the run is over takes it back.
  pi.on("message_start", () => {
    if (leaving && userBehind() && userAsked() !== leaving.asked)
      leaving = undefined;
  });
  pi.on("agent_settled", ({ aborted }) => {
    const line = leaving?.line;
    leaving = undefined;
    // As a command they typed: only one of those may move the session.
    if (line !== undefined && !aborted)
      pi.sendUserMessage(line, { expandPromptTemplates: true });
  });
  return defineTool({
    name: WORKTREE_TOOL,
    label: "Worktree",
    ...worktreeToolPresentation(),
    executionMode: "sequential",
    description:
      "Adds or removes a worktree of this repository, as /git worktree add and /git worktree remove do, with Orca's setup and guards, and only when the user asks for it: it is refused in a turn that did not come from them, and is not asked about again. `add` takes the branch as `name`, and `from` for the ref a new branch starts at; it switches nowhere. `remove` takes the worktree's name, keeps its branch, and refuses one with uncommitted changes, saying what they are: `discard: true` removes it with them, only when the user said to discard them. Where a submodule there has commits or a stash that are nowhere else, it is refused with that too, and names it: `discardCommits: true` loses them as well, only when the user, told of them, said so. The worktree this session is in is removed once your reply is over, which moves the user to the default one. `init` is for a repository that has no worktree layout yet: alone it says what converting it does and changes nothing, `convert: true` converts it, and outside any repository `url` is cloned into one, at `path`. The default worktree is set with orca_config; going into another one is the user's own move (/git worktree switch). Listing and merging are git's own, in a shell.",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("add"),
          Type.Literal("remove"),
          Type.Literal("init"),
        ]),
        name: Type.Optional(Type.String({ pattern: WORD })),
        from: Type.Optional(Type.String({ pattern: WORD })),
        discard: Type.Optional(Type.Boolean()),
        discardCommits: Type.Optional(Type.Boolean()),
        convert: Type.Optional(Type.Boolean()),
        url: Type.Optional(Type.String({ pattern: WORD })),
        path: Type.Optional(Type.String({ pattern: WORD })),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const { action, name, from, discard, convert, url, path } = params;
      const { discardCommits } = params;
      if (!userBehind()) return NOT_ASKED;
      const missing =
        action === "init"
          ? path !== undefined && url === undefined && "`path` is for a `url`"
          : name === undefined &&
            "`name` is missing, the branch to add or the worktree to remove";
      const stray = Object.keys(params).filter(
        (key) => key !== "action" && !TAKES[action].includes(key),
      );
      if (missing || stray.length)
        return refusedText(
          `Nothing done: ${missing || `\`${action}\` takes no \`${stray.join("`, `")}\``}.`,
          "No worktree was added or removed: the agent's request was not one.",
        );
      const words = (
        action === "add"
          ? [name, from && `from ${from}`]
          : action === "remove"
            ? [
                name,
                discardCommits ? "--discard-commits" : discard && "--discard",
              ]
            : [convert && "--convert", url, path]
      ).filter(Boolean);
      if (action === "remove" && name !== undefined) {
        const snapshot = await refreshWorktrees(pi, ctx.cwd);
        // By whatever the command would know it: its name, branch or path.
        const entry =
          snapshot &&
          (resolveWorktree(snapshot, name) ?? resolveScratch(snapshot, name));
        if (entry !== undefined && entry.path === snapshot?.active) {
          signal?.throwIfAborted();
          if (!userBehind()) return NOT_ASKED;
          leaving = {
            line: `/git worktree remove ${words.join(" ")} ${removalOf(entry.path)}`,
            asked: userAsked(),
          };
          return {
            content: [
              {
                type: "text" as const,
                text: `${entry.name} is the worktree this session is in: it is removed once your reply is over, and the session moves to the default worktree. Nothing is removed yet, and the chat says why where something stands in the way, such as uncommitted changes. Say so in a line and end your turn. If the user writes before that, it is not removed; call this again only if they still want it.`,
              },
            ],
            details: {
              user: `${entry.name} is removed once this reply is over`,
              level: "info",
            },
          };
        }
      }
      // Stopped while it looked: nothing is begun.
      signal?.throwIfAborted();
      const heard = hearing(pi, ctx);
      await runWorktreeCommand(
        heard.pi,
        heard.ctx,
        [action, ...words].join(" "),
      );
      const text = heardText(heard.said);
      // A usage error is said, not thrown.
      if (heard.said.some((one) => one.level === "error"))
        throw new Error(text);
      const advice = / --discard-commits removes it /.test(text)
        ? "Say what would be lost, the commits or the stash by the name of their repository. Once the user, knowing of them, says to lose them too, call this again with `discardCommits: true`."
        : / --discard removes it /.test(text)
          ? "Say what would be lost. Once the user says to discard it, call this again with `discard: true`."
          : action === "init" && / --convert turns it /.test(text)
            ? "Nothing was changed. Say what it would do; once the user wants it, call this again with `convert: true`."
            : undefined;
      return {
        content: [
          {
            type: "text" as const,
            text: advice === undefined ? text : `${text}\n\n${advice}`,
          },
        ],
        // The command said it in the chat.
        details: { told: true },
      };
    },
  });
}
