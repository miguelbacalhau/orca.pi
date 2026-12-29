import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { userBehind, userSaw } from "../origin/api.ts";
import { gitToolPresentation, heardText, hearing } from "../worktrees/api.ts";
import {
  answerDraft,
  DRAFT_REPLIES,
  type DraftOutcome,
  runPrCommand,
} from "./commands.ts";
import { waitingDraft } from "./draft.ts";

/** The tool that passes the user's reply to a pull request draft on, as the model calls it. */
export const PR_TOOL = "git_pr_answer";

/** The name it had before, under which a chat from then still draws its rows. */
export const OLD_PR_TOOL = "pr_open";

/** The tool that drafts a pull request or marks one ready, on the user's word. */
export const PR_ACT_TOOL = "git_pr";

/** How a `git_pr_answer` call draws, and one under its old name in a chat from before. */
export const prPresentation = (name = PR_TOOL) =>
  gitToolPresentation(name, "Pull request", "The pull request was not opened");

/** How a `git_pr` call draws. */
export const prActPresentation = () =>
  gitToolPresentation(
    PR_ACT_TOOL,
    "Pull request",
    "Nothing was done about a pull request",
  );

/** One word of a command line that is no option: a ref. */
const isName = (word: string) => /^[^\s-]\S*$/.test(word);

/**
 * Registers `git_pr_answer`, by which the model passes on what the user replied to
 * the draft `/git pr create` put in the chat. Its word opens nothing: the reply
 * counts only while the user is behind the run and only when their message
 * was sent with that very draft before them (`answerDraft`). And `git_pr`,
 * the model's way to `/git pr create`, `ready` and `refresh`: but for the
 * last, which only reads, it runs the verb's own code only in a turn that came from the user, so a draft is never made
 * because work is finished, and `create` only puts the draft in the chat,
 * whose answer stays the user's. The rows under the first one's old name
 * (`OLD_PR_TOOL`) keep their renderer, so a chat from then still draws.
 */
export function registerPrTool(pi: ExtensionAPI): void {
  pi.registerToolRenderer(
    (name, next) =>
      next() ?? (name === OLD_PR_TOOL ? prPresentation(name) : undefined),
  );
  pi.registerTool({
    name: PR_ACT_TOOL,
    label: "Pull request",
    ...prActPresentation(),
    executionMode: "sequential",
    description:
      "Drafts a pull request for the branch (`create`), takes its pull request out of draft (`ready`), or has Orca look at GitHub again for what it shows of them (`refresh`, at any time), as /git pr create, ready and refresh do. Call the first two only when the user asks for a pull request, or for theirs to be marked ready, in the message this turn answers: they are refused in a turn that did not come from them. Never call them, and never offer them, because work is finished or a build ended: how work lands is the project's own way and the user's word. `create` publishes nothing: it puts the draft in the chat before the user, whose reply decides (git_pr_answer), so end your turn after it. With `ready: true` the draft is for a pull request that is ready for review at once; `base` names the branch it merges into, when it is not the default. `ready` asks nothing and takes `number` where the branch has several pull requests. Reading a pull request, its comments and its checks is gh's own, in a shell.",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("create"),
          Type.Literal("ready"),
          Type.Literal("refresh"),
        ]),
        ready: Type.Optional(Type.Boolean()),
        base: Type.Optional(Type.String({ minLength: 1 })),
        number: Type.Optional(Type.Integer({ minimum: 1 })),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const refused = (model: string, user: string) => ({
        content: [{ type: "text" as const, text: model }],
        details: { user, level: "warning" },
      });
      // It only reads again.
      if (params.action !== "refresh" && !userBehind())
        return refused(
          "Nothing done: a pull request is drafted or marked ready only when the user asks for it, and this turn did not come from them. Do not try again now, and do not offer one because work is finished. If they ask for one, call this then, without asking again.",
          "Nothing was done about a pull request: one is drafted or marked ready only when you ask for it, and this did not come from a message of yours.",
        );
      const create = params.action === "create";
      if (
        create
          ? params.number !== undefined
          : params.ready !== undefined || params.base !== undefined
      )
        return refused(
          create
            ? "Nothing done: `create` drafts a new pull request, so it takes no `number`."
            : `Nothing done: \`${params.action}\` takes only \`number\`; \`ready: true\` and \`base\` are for \`create\`.`,
          "Nothing was done about a pull request: the agent's request was not one.",
        );
      if (params.base !== undefined && !isName(params.base))
        return refused(
          "Nothing done: `base` is the name of one branch.",
          "Nothing was done about a pull request: the agent's request was not one.",
        );
      const before = waitingDraft()?.id;
      const heard = hearing(pi, ctx);
      await runPrCommand(
        heard.pi,
        heard.ctx,
        create
          ? `create${params.ready ? " --ready" : ""}${params.base === undefined ? "" : ` --base ${params.base}`}`
          : `${params.number === undefined ? "" : `#${params.number} `}${params.action}`,
        signal,
      );
      const said = heard.said.filter(
        (one) => !/^Drafting the pull request/.test(one.text),
      );
      // A usage error is said, not thrown.
      if (said.some((one) => one.level === "error"))
        throw new Error(heardText(said));
      const drafted = waitingDraft();
      const asks = create && drafted !== undefined && drafted.id !== before;
      return {
        content: [
          {
            type: "text" as const,
            text: asks
              ? "The draft is in the chat before the user, as a question. Nothing was pushed and nothing was opened. It is theirs to answer: end your turn, and pass on only a reply of theirs, with git_pr_answer."
              : heardText(said),
          },
        ],
        // The command said it in the chat.
        details: { told: true },
      };
    },
  });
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
