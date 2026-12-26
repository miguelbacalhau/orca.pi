import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { plainText } from "../../core/layout/api.ts";
import { type NoticeLevel, renderNotice } from "../../core/notice/api.ts";
import { userBehind, userSaw } from "../origin/api.ts";
import { GIT } from "../worktrees/api.ts";
import { answerDraft, DRAFT_REPLIES, type DraftOutcome } from "./commands.ts";

/** The tool that passes the user's reply to a pull request draft on, as the model calls it. */
export const PR_TOOL = "pr_open";

/** A row that draws nothing, and so takes no space. */
const NOTHING: Component = { render: () => [], invalidate() {} };

/**
 * How a `pr_open` call draws: nothing while it runs or where a notice in the
 * chat says what came of it, else one row in git's voice with what the user
 * is to know. What the model is told is never the row.
 */
export function prPresentation(): Pick<
  ToolDefinition,
  "renderShell" | "renderCall" | "renderResult"
> {
  return {
    renderShell: "self",
    renderCall: () => NOTHING,
    renderResult: (output, { isPartial }, theme, context) => {
      if (isPartial) return NOTHING;
      const details = output.details as
        | { user?: unknown; level?: unknown; told?: unknown }
        | undefined;
      if (context?.isError)
        return renderNotice(theme, GIT, {
          level: "error",
          text: `The pull request was not opened: ${plainText(
            output.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n"),
          ).trim()}`,
        });
      if (details?.told === true || typeof details?.user !== "string")
        return NOTHING;
      return renderNotice(theme, GIT, {
        level: (details.level as NoticeLevel | undefined) ?? "info",
        text: plainText(details.user),
      });
    },
  };
}

/**
 * Registers `pr_open`, by which the model passes on what the user replied to
 * the draft `/git pr create` put in the chat. Its word opens nothing: the reply
 * counts only while the user is behind the run and only when their message
 * was sent with that very draft before them (`answerDraft`).
 */
export function registerPrTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: PR_TOOL,
    label: "Pull request",
    ...prPresentation(),
    executionMode: "sequential",
    description:
      "Passes on the user's reply to the pull request draft that /git pr create put in the chat. Call it only when their message clearly answers that draft: `open` when they say to open it, `change` with the whole new `title` and/or `body` when they say what to change (the changed draft is shown again and nothing is opened), `decline` when they clearly do not want it. It is refused unless that message was sent with the draft in the chat before them, and `open` pushes the branch and opens exactly what the draft showed. Never call it for a question about the draft or a yes with a condition.",
    parameters: Type.Object(
      {
        reply: Type.Union(DRAFT_REPLIES.map((one) => Type.Literal(one))),
        title: Type.Optional(Type.String()),
        body: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const outcome: DraftOutcome = await answerDraft(
        pi,
        ctx,
        params.reply,
        {
          ...(params.title === undefined ? {} : { title: params.title }),
          ...(params.body === undefined ? {} : { body: params.body }),
        },
        userBehind(),
        userSaw(),
        signal,
      );
      return {
        content: [{ type: "text", text: outcome.model }],
        details: {
          user: outcome.user,
          level: outcome.level,
          ...(outcome.told ? { told: true } : {}),
        },
      };
    },
  });
}
