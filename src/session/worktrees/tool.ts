import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { plainText } from "../../core/layout/api.ts";
import { Lines, type RowMark, rowParts } from "../../core/notice/api.ts";
import { type Call, callRenderers } from "../../core/shell/api.ts";
import { resolveScratch, resolveWorktree } from "../../core/worktree/api.ts";
import { userBehind } from "../origin/api.ts";
import { runWorktreeCommand } from "./commands.ts";
import { heardText, hearing } from "./heard.ts";
import { GIT } from "./notice.ts";
import { refreshWorktrees } from "./store.ts";

/** The tool by which the hub's model adds or removes a worktree, on the user's word. */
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
const refused = (model: string, user: string) => ({
  content: [{ type: "text" as const, text: model }],
  details: { user, level: "warning" },
});

/** One word of a command line that is no option: a branch, a ref, a worktree's name. */
const isName = (word: string) => /^[^\s-]\S*$/.test(word);

/**
 * `git_worktree`: `/git worktree add` and `remove` for the model of a hub,
 * which registers it (`registerHub` of the workflow), since a worktree is the
 * repository's and no objective's. It runs the verb's own code, with its
 * setup and its guards, only in a turn that came from the user, and asks
 * nothing again. What is the user's alone it refuses, naming the line to
 * type: discarding uncommitted work, the worktree the session is in, whose
 * removal moves them, and everything else of `/git worktree`.
 */
export function worktreeTool(pi: ExtensionAPI): ToolDefinition {
  return {
    name: WORKTREE_TOOL,
    label: "Worktree",
    ...worktreeToolPresentation(),
    executionMode: "sequential",
    description:
      "Adds or removes a worktree of this repository, as /git worktree add and /git worktree remove do, with Orca's setup and guards, and only when the user asks for it: it is refused in a turn that did not come from them, and is not asked about again. `add` takes the branch as `name`, and `from` for the ref a new branch starts at; it switches nowhere. `remove` takes the worktree's name, keeps its branch, and refuses one with uncommitted changes: discarding them is the user's, who types /git worktree remove <name> --discard. So are a switch, the default, and /git worktree init. Listing and merging are git's own, in a shell.",
    parameters: Type.Object(
      {
        // Any word, so that one it does not do is answered with the line to type.
        action: Type.String({ description: "`add` or `remove`" }),
        name: Type.Optional(Type.String({ minLength: 1 })),
        from: Type.Optional(Type.String({ minLength: 1 })),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const { action, name, from } = params as {
        action: string;
        name?: string;
        from?: string;
      };
      /** The line that is the user's to type, with the name where it is one. */
      const typed = (verb: string, more = "") =>
        `/git worktree ${verb}${name !== undefined && isName(name) ? ` ${name}` : ""}${more}`;
      if (action !== "add" && action !== "remove")
        return refused(
          `Nothing done: this tool adds and removes a worktree, and nothing else. ${/^(switch|default|init)$/.test(action) ? typed(action) : "The rest of /git worktree"} is the user's to type: tell them the line.`,
          "No worktree was added or removed: the agent asked for something only you do, by typing the /git worktree line yourself.",
        );
      if (!userBehind())
        return refused(
          "Nothing done: a worktree is added or removed only when the user asks for it, and this turn did not come from them. Do not try again now. Say in a line what you would do, and wait: once they tell you to, do it without asking again.",
          "No worktree was added or removed: that is done only when you ask for it, and this did not come from a message of yours.",
        );
      if (name === undefined)
        return refused(
          "Nothing done: `name` is missing, the branch to add or the worktree to remove.",
          "No worktree was added or removed: the agent's request named none.",
        );
      // The flag in either place, as the command takes it.
      const given = name.split(/\s+/).filter(Boolean);
      const [first, ...rest] = given.filter((word) => word !== "--discard");
      if (
        action === "remove" &&
        given.includes("--discard") &&
        first !== undefined &&
        isName(first) &&
        rest.length === 0
      )
        return refused(
          `Nothing done: discarding uncommitted changes is the user's alone. Tell them to type /git worktree remove ${first} --discard.`,
          `Not removed: discarding what is uncommitted in ${first} is yours to do, by typing /git worktree remove ${first} --discard.`,
        );
      if (!isName(name) || (from !== undefined && !isName(from)))
        return refused(
          "Nothing done: `name` and `from` are one name each, and no option. Discarding uncommitted changes (--discard) and /git worktree init are the user's alone: tell them the line to type.",
          "No worktree was added or removed: the agent asked for something only you do, by typing the /git worktree line yourself.",
        );
      if (from !== undefined && action === "remove")
        return refused(
          "Nothing done: `from` is for `add` alone.",
          "No worktree was removed: the agent's request was not one.",
        );
      if (action === "remove") {
        const snapshot = await refreshWorktrees(pi, ctx.cwd);
        // By whatever the command would know it: its name, branch or path.
        const entry =
          snapshot &&
          (resolveWorktree(snapshot, name) ?? resolveScratch(snapshot, name));
        if (entry !== undefined && entry.path === snapshot?.active)
          return refused(
            `Nothing removed: ${entry.name} is the worktree this session is in, and removing it moves the user to another. That is theirs to do, with /git worktree remove ${entry.name}, which says what stands in its way: tell them.`,
            `Not removed: ${entry.name} is the worktree you are in. /git worktree remove ${entry.name} is yours to type.`,
          );
      }
      // Stopped while it looked: nothing is begun.
      signal?.throwIfAborted();
      const heard = hearing(pi, ctx);
      await runWorktreeCommand(
        heard.pi,
        heard.ctx,
        action === "add"
          ? `add ${name}${from === undefined ? "" : ` from ${from}`}`
          : `remove ${name}`,
      );
      const text = heardText(heard.said);
      // A usage error is said, not thrown.
      if (heard.said.some((one) => one.level === "error"))
        throw new Error(text);
      return {
        content: [
          {
            type: "text" as const,
            text: / --discard removes it /.test(text)
              ? `${text}\n\nOnly the user discards work: tell them that line, which they type themselves.`
              : text,
          },
        ],
        // The command said it in the chat.
        details: { told: true },
      };
    },
  };
}
